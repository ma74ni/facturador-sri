import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger, InternalServerErrorException } from '@nestjs/common';
import { PrismaService } from '../../../../shared/database/prisma.service';
import { CreateInvoiceDto } from '../dto/create-invoice.dto';
import { AccessKeyService } from '../../domain/services/access-key.service';
import { XmlGeneratorService } from '../../infrastructure/xml/xml-generator.service';
import { XmlStorageService } from '../../infrastructure/xml/xml-storage.service';
import { DigitalSignatureService } from '../../infrastructure/xml/digital-signature.service';
import { SriWebServiceService } from '../../infrastructure/sri/sri-web-service.service';
import { classifyAuthorizationState, SRI_HAS_NO_RECORD } from '../../infrastructure/sri/sri-authorization-state';
import { RideGeneratorService } from '../../infrastructure/pdf/ride-generator.service';
import {
  documentNumber,
  ElectronicDocumentMailer,
} from '../../../../shared/email/electronic-document-mailer';
import { R2StorageService } from '../../../../shared/storage/r2-storage.service';
import { TaxCalculatorService } from '../../../tax-codes/domain/services/tax-calculator.service';
import { availableForCreditNote } from '../../../credit-notes/domain/credit-note-limit';
import { SignatureStatus, signatureWarning, unusableCertificateReason } from '../../domain/signing-status';
import { DEFAULT_PAYMENT_METHOD } from '../../domain/payment-methods';
import { saleIvaCode } from '../../../companies/domain/tax-profile';
import {
  LineIvaResolverService,
  toBadRequest,
} from '../../../tax-codes/application/services/line-iva-resolver.service';
import { errorMessage } from '../../../../shared/errors/error-message';
import { Prisma } from '@prisma/client';
import { maskEmail } from '../../../../shared/observability/redact';
import { DocumentEventsService } from '../../../document-events/application/document-events.service';
import {
  NewDocumentEvent,
  signingEvent,
  sriResultEvent,
} from '../../../document-events/domain/document-event';
import { PlanUsageService } from '../../../plans/application/plan-usage.service';

/** Lo que necesita el envío por email: cliente y la configuración de email de la empresa. */
const INVOICE_EMAIL_INCLUDE = {
  customer: true,
  company: {
    select: {
      id: true,
      businessName: true,
      tradeName: true,
      email: true,
      replyToEmail: true,
      emailProvider: true,
      mailjetApiKey: true,
      mailjetSecretKey: true,
      mailjetFromEmail: true,
      mailjetFromName: true,
    },
  },
} as const;

/** Más que el límite de la firma (90 s): pasado esto, un borrador sin firmar ya no está en proceso. */
const SIGNING_WINDOW_MS = 3 * 60 * 1000;

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  /** Envíos al SRI en curso, por empresa y factura (ver sendToSri). */
  private readonly sendsInFlight = new Map<string, ReturnType<InvoicesService['performSendToSri']>>();

  constructor(
    private prisma: PrismaService,
    private accessKeyService: AccessKeyService,
    private xmlGenerator: XmlGeneratorService,
    private xmlStorage: XmlStorageService,
    private digitalSignature: DigitalSignatureService,
    private rideGenerator: RideGeneratorService,
    private documentMailer: ElectronicDocumentMailer,
    private sriService: SriWebServiceService,
    private r2Storage: R2StorageService,
    private taxCalculator: TaxCalculatorService,
    private lineIvaResolver: LineIvaResolverService,
    private documentEvents?: DocumentEventsService,
    private planUsage?: PlanUsageService,
  ) {}

  /** Anota un paso en el historial de la factura (nunca rompe el flujo). */
  private async recordEvent(companyId: string, invoiceId: string, event: NewDocumentEvent) {
    await this.documentEvents?.record(companyId, 'INVOICE', invoiceId, event);
  }

  /**
   * Con `idempotencyKey`, repetir el pedido devuelve la factura ya creada en vez
   * de emitir otra: quien integra puede reintentar si se cortó la respuesta.
   */
  async create(dto: CreateInvoiceDto, companyId: string, userId: string, idempotencyKey?: string) {
    // 1. Validar cliente
    const customer = await this.prisma.customer.findFirst({
      where: { id: dto.customerId, companyId },
    });
    if (!customer) {
      throw new NotFoundException('Cliente no encontrado');
    }

    // 2. Validar establecimiento y punto de emisión
    const establishment = await this.prisma.establishment.findFirst({
      where: { id: dto.establishmentId, companyId },
    });
    if (!establishment) {
      throw new NotFoundException('Establecimiento no encontrado');
    }

    const emissionPoint = await this.prisma.emissionPoint.findFirst({
      where: { id: dto.emissionPointId, establishmentId: establishment.id },
    });
    if (!emissionPoint) {
      throw new NotFoundException('Punto de emisión no encontrado');
    }

    // 3. Obtener compañía (para RUC, ambiente y certificado)
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
    });
    if (!company) {
      throw new NotFoundException('Compañía no encontrada');
    }
    const certificateProblem = unusableCertificateReason(company);
    if (certificateProblem) {
      throw new BadRequestException(certificateProblem);
    }
    // 4. IVA por línea (tarifa de la línea o de su producto) y totales. Un negocio popular
    //    vende con 0%: no cobra IVA.
    const ivaCodes = (await this.lineIvaResolver.resolve(companyId, dto.items)).map((code) =>
      saleIvaCode(company.taxRegime, code),
    );
    const taxes = toBadRequest(() =>
      this.taxCalculator.calculate(
        dto.items.map((item, index) => ({
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          discount: item.discount,
          ivaCode: ivaCodes[index],
        })),
      ),
    );

    const issueDate = new Date(dto.issueDate);

    // 5. Reservar el secuencial y crear la factura en DRAFT en una sola transacción.
    // El increment bloquea la fila del punto de emisión: dos facturas simultáneas
    // reciben números distintos, y si la creación falla el número se libera.
    let alreadyCreated = false;
    const invoice = await this.prisma.$transaction(async (prisma) => {
      // Plan agotado (pasado el margen): no se emite. Con el bloqueo por empresa, el conteo y la
      // creación de esta factura no se cruzan con otra emisión simultánea de la misma empresa.
      if (this.planUsage) {
        await this.planUsage.lockCompany(prisma, companyId);
      }
      // Bajo el mismo bloqueo: dos pedidos simultáneos con la misma clave no crean dos facturas.
      if (idempotencyKey) {
        const existing = await prisma.invoice.findFirst({
          where: {
            companyId,
            // Una cancelada no cuenta: se vuelve a crear con los datos corregidos.
            sriStatus: { not: 'CANCELLED' },
            metadata: { path: ['idempotencyKey'], equals: idempotencyKey },
          },
          include: { items: true, customer: true, establishment: true, emissionPoint: true },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          alreadyCreated = true;
          return existing;
        }
      }
      if (this.planUsage) {
        await this.planUsage.assertCanIssueInvoice(companyId, prisma);
      }
      const reserved = await prisma.emissionPoint.update({
        where: { id: emissionPoint.id },
        data: { invoiceSequence: { increment: 1 } },
        select: { invoiceSequence: true },
      });
      const sequential = (reserved.invoiceSequence - 1).toString().padStart(9, '0');

      const accessKey = this.accessKeyService.generateAccessKey(
        issueDate,
        '01',
        company.ruc,
        company.environment,
        establishment.code,
        emissionPoint.code,
        sequential,
      );

      const newInvoice = await prisma.invoice.create({
        data: {
          documentType: '01',
          accessKey,
          establishmentCode: establishment.code,
          emissionPointCode: emissionPoint.code,
          sequential,
          issueDate,
          customerId: customer.id,
          establishmentId: establishment.id,
          emissionPointId: emissionPoint.id,
          // subtotal = total sin impuestos (ya neto de descuentos).
          subtotal: taxes.totalWithoutTaxes,
          totalDiscount: taxes.totalDiscount,
          ivaValue: taxes.ivaTotal,
          total: taxes.total,
          paymentMethod: dto.paymentMethod ?? DEFAULT_PAYMENT_METHOD,
          companyId,
          createdById: userId,
          sriStatus: 'DRAFT', // 👈 Estado DRAFT hasta que se firme exitosamente
          ...(idempotencyKey ? { metadata: { idempotencyKey } } : {}),
          items: {
            create: dto.items.map((item, index) => {
              const line = taxes.lines[index];
              return {
                productId: item.productId,
                mainCode: item.mainCode,
                description: item.description,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                discount: item.discount || 0,
                subtotal: line.taxBase,
                ivaCode: line.ivaCode,
                ivaRate: line.ivaRate,
                ivaValue: line.ivaValue,
              };
            }),
          },
        },
        include: {
          items: true,
          customer: true,
          establishment: true,
          emissionPoint: true,
        },
      });

      this.logger.log(`✅ Factura ${sequential} creada en estado DRAFT (ID: ${newInvoice.id})`);
      return newInvoice;
    });
    const { accessKey, sequential } = invoice;
    if (alreadyCreated) return this.alreadyCreatedResponse(invoice);

    // ==================== GENERAR Y FIRMAR XML ====================
    let xmlPath: string | undefined;
    let xmlSignedPath: string | undefined;
    let signatureStatus: SignatureStatus = 'sin_certificado';
    let signatureDetail: string | undefined;

    try {
      // 8. Generar XML
      this.logger.log(`📋 Cliente con identificación tipo ${invoice.customer.identificationType}`);
      const xml = this.xmlGenerator.generateInvoiceXml(invoice, company);
      xmlPath = await this.xmlStorage.saveXml(accessKey, xml, companyId);

      // 9. Intentar firmar el XML con certificado de la empresa
      if (company.hasCertificate) {
        try {
          const signedXml = await this.digitalSignature.signXml(xml, company);

          // Guardar XML firmado
          xmlSignedPath = await this.xmlStorage.saveSignedXml(accessKey, signedXml, companyId);
          signatureStatus = 'firmado';

        } catch (signError: unknown) {
          signatureStatus = 'error_firma';
          signatureDetail = errorMessage(signError);
          this.logger.error(`❌ No se pudo firmar la factura ${sequential}: ${errorMessage(signError)}`);
        }
      }

      // 10. Guardar archivos; PENDING solo si quedó firmada. El motivo de un
      // borrador queda en sriErrors para poder diagnosticarlo después.
      await this.prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          xmlPath,
          xmlSignedPath,
          sriStatus: xmlSignedPath ? 'PENDING' : 'DRAFT',
          ...(signatureDetail ? { sriErrors: { errors: [`Firma: ${signatureDetail}`] } } : {}),
        },
      });

      this.logger.log(`✅ Factura actualizada a estado: ${xmlSignedPath ? 'PENDING' : 'DRAFT'}`);
    } catch (error) {
      this.logger.error(`❌ Error en generación/firma: ${error.message}`);
      signatureStatus = 'error_generacion';
      signatureDetail = error.message;

      // Conserva su número: la siguiente factura usa otro. Se puede cancelar.
      this.logger.warn(`⚠️ Factura ${invoice.id} quedó en estado DRAFT con el secuencial ${sequential}.`);
    }

    await this.recordEvent(companyId, invoice.id, {
      type: 'CREATED',
      outcome: 'OK',
      message: `Factura ${establishment.code}-${emissionPoint.code}-${sequential} creada`,
    });
    await this.recordEvent(companyId, invoice.id, signingEvent(signatureStatus, signatureDetail));

    const warning = signatureWarning('La factura', signatureStatus, signatureDetail);
    return {
      message: 'Factura creada exitosamente',
      signatureStatus,
      warnings: warning ? [warning] : [],
      invoice: {
        ...invoice,
        formattedNumber: `${establishment.code}-${emissionPoint.code}-${sequential}`,
        xmlPath,
        xmlSignedPath,
      },
    };
  }

  /** Respuesta de `create` cuando la clave de idempotencia ya tenía una factura. */
  private alreadyCreatedResponse<
    T extends {
      createdAt: Date;
      sriStatus: string;
      xmlSignedPath: string | null;
      establishmentCode: string;
      emissionPointCode: string;
      sequential: string;
    },
  >(invoice: T) {
    const signed = Boolean(invoice.xmlSignedPath);
    const age = Date.now() - invoice.createdAt.getTime();
    if (!signed && invoice.sriStatus === 'DRAFT' && age < SIGNING_WINDOW_MS) {
      throw new ConflictException('La factura todavía se está creando. Intenta de nuevo en unos minutos.');
    }
    const signatureStatus: SignatureStatus = signed ? 'firmado' : 'error_firma';
    const warning = signatureWarning('La factura', signatureStatus);
    return {
      message: 'La factura ya estaba creada',
      signatureStatus,
      warnings: warning ? [warning] : [],
      invoice: {
        ...invoice,
        formattedNumber: `${invoice.establishmentCode}-${invoice.emissionPointCode}-${invoice.sequential}`,
      },
    };
  }

  async findAll(companyId: string, includeCancelled: boolean = false) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        companyId,
        // Por defecto, excluir facturas canceladas
        ...(includeCancelled ? {} : { sriStatus: { not: 'CANCELLED' } }),
      },
      include: {
        customer: {
          select: {
            identification: true,
            firstName: true,
            lastName: true,
            businessName: true,
          },
        },
        items: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      message: 'Facturas obtenidas exitosamente',
      count: invoices.length,
      invoices: invoices.map((inv) => ({
        ...inv,
        formattedNumber: `${inv.establishmentCode}-${inv.emissionPointCode}-${inv.sequential}`,
      })),
    };
  }

  async findOne(id: string, companyId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: {
        items: true,
        customer: true,
        establishment: true,
        emissionPoint: true,
        createdBy: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        creditNotes: {
          select: {
            id: true,
            establishmentCode: true,
            emissionPointCode: true,
            sequential: true,
            issueDate: true,
            reason: true,
            total: true,
            sriStatus: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Factura no encontrada');
    }

    return {
      message: 'Factura encontrada',
      invoice: {
        ...invoice,
        formattedNumber: `${invoice.establishmentCode}-${invoice.emissionPointCode}-${invoice.sequential}`,
        // Lo que aún se puede acreditar con una nota de crédito (ver credit-note-limit).
        creditNoteAvailable: availableForCreditNote(Number(invoice.total), invoice.creditNotes),
      },
    };
  }

  async findByAccessKey(accessKey: string, companyId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { accessKey, companyId },
      include: {
        items: true,
        customer: true,
      },
    });

    if (!invoice) {
      throw new NotFoundException('Factura no encontrada');
    }

    return {
      message: 'Factura encontrada',
      invoice,
    };
  }

  async getStats(companyId: string) {
    // Filtro base: excluir facturas canceladas/eliminadas
    const baseWhere = { companyId, cancelledAt: null };

    const [total, pending, authorized, rejected] = await Promise.all([
      this.prisma.invoice.count({ where: baseWhere }),
      this.prisma.invoice.count({ where: { ...baseWhere, sriStatus: 'PENDING' } }),
      this.prisma.invoice.count({ where: { ...baseWhere, sriStatus: 'AUTHORIZED' } }),
      this.prisma.invoice.count({ where: { ...baseWhere, sriStatus: 'REJECTED' } }),
    ]);

    // Sumar solo facturas activas (no canceladas)
    const totalAmount = await this.prisma.invoice.aggregate({
      where: baseWhere,
      _sum: { total: true },
    });

    return {
      message: 'Estadísticas obtenidas',
      stats: {
        total,
        pending,
        authorized,
        rejected,
        totalAmount: totalAmount._sum.total || 0,
      },
    };
  }

  // ==================== ENVÍO AL SRI ====================

  /**
   * Un solo envío a la vez por factura: quien repite el pedido mientras el SRI
   * demora recibe el resultado del que ya está en curso. Dos envíos paralelos
   * terminaban en desorden y el error del más lento borraba la autorización.
   */
  async sendToSri(invoiceId: string, companyId: string) {
    const key = this.sendKey(invoiceId, companyId);
    const inFlight = this.sendsInFlight.get(key);
    if (inFlight) return inFlight;

    const send = this.performSendToSri(invoiceId, companyId).finally(() =>
      this.sendsInFlight.delete(key),
    );
    this.sendsInFlight.set(key, send);
    return send;
  }

  private sendKey(invoiceId: string, companyId: string): string {
    return `${companyId}:${invoiceId}`;
  }

  /** Respuesta de un envío cuando la factura ya estaba autorizada: no se reenvía ni se repite el correo. */
  private alreadyAuthorized(invoice: { authorizationNumber: string | null; authorizationDate: Date | null }) {
    return {
      message: 'La factura ya estaba autorizada por el SRI',
      status: 'AUTHORIZED',
      authorizationNumber: invoice.authorizationNumber ?? undefined,
      authorizationDate: invoice.authorizationDate ?? undefined,
      emailSent: false,
    };
  }

  private async performSendToSri(invoiceId: string, companyId: string) {
  this.logger.log(`🚀 [sendToSri] Iniciando proceso para factura ID: ${invoiceId}`);

  // 1. Obtener la factura
  this.logger.log(`📋 [sendToSri] Buscando factura en BD...`);
  const invoice = await this.prisma.invoice.findFirst({
    where: { id: invoiceId, companyId },
    include: {
      company: true,
      customer: {
        select: {
          email: true,
          firstName: true,
          lastName: true,
          businessName: true,
        },
      },
    },
  });

  if (!invoice) {
    this.logger.error(`❌ [sendToSri] Factura no encontrada: ${invoiceId}`);
    throw new NotFoundException('Factura no encontrada');
  }

  this.logger.log(`✅ [sendToSri] Factura encontrada. Access Key: ${invoice.accessKey}`);

  if (invoice.sriStatus === 'AUTHORIZED') return this.alreadyAuthorized(invoice);
  if (invoice.sriStatus === 'CANCELLED') {
    throw new BadRequestException('La factura está cancelada; no se puede enviar al SRI');
  }

  // 2. Verificar que tenga XML firmado
  if (!invoice.xmlSignedPath) {
    this.logger.error(`❌ [sendToSri] La factura no tiene XML firmado`);
    throw new BadRequestException(
      'La factura debe estar firmada digitalmente antes de enviarla al SRI',
    );
  }

  this.logger.log(`✅ [sendToSri] XML firmado encontrado en R2: ${invoice.xmlSignedPath}`);

  // 3. Actualizar estado a "enviando"
  this.logger.log(`📝 [sendToSri] Actualizando estado a SENT...`);
  const { count: claimed } = await this.prisma.invoice.updateMany({
    where: { id: invoiceId, sriStatus: invoice.sriStatus },
    data: { sriStatus: 'SENT' },
  });
  if (claimed === 0) {
    throw new ConflictException('La factura cambió de estado. Actualiza la lista y revisa antes de enviarla.');
  }

  // 4. Enviar al SRI
  this.logger.log(`📤 [sendToSri] Enviando factura al SRI (ambiente: ${invoice.company.environment})...`);
  await this.recordEvent(companyId, invoiceId, {
    type: 'SRI_SENT',
    outcome: 'OK',
    message: `Enviada al SRI (${invoice.company.environment === 'PRODUCTION' ? 'producción' : 'pruebas'})`,
  });
  const result = await this.sriService.sendAndAuthorize(
    invoice.xmlSignedPath,
    invoice.company.environment,
  );
  await this.recordEvent(companyId, invoiceId, sriResultEvent(result));

  // 5. Actualizar estado según resultado
  if (result.authorized) {
    await this.prisma.invoice.update({
      where: { id: invoiceId },
      data: {
        sriStatus: 'AUTHORIZED',
        authorizationNumber: result.authorizationNumber,
        authorizationDate: result.authorizationDate,
        // La respuesta del SRI manda sobre lo que haya quedado de un intento anterior.
        sriErrors: Prisma.DbNull,
        cancelledAt: null,
        cancelReason: null,
      },
    });

    this.logger.log('✅ Factura autorizada por el SRI');

    // ==================== ENVÍO AUTOMÁTICO DE EMAIL ====================
    let emailSent = false;
    let emailError: string | null = null;

    try {
      // Generar RIDE automáticamente
      this.logger.log('📄 Generando RIDE automáticamente...');
      try {
        await this.generateRide(invoiceId, companyId);
      } catch (rideError: unknown) {
        await this.recordEvent(companyId, invoiceId, {
          type: 'RIDE_FAILED',
          outcome: 'ERROR',
          message: 'No se pudo generar el RIDE (PDF); el correo no se envió',
          details: { error: errorMessage(rideError) },
        });
        throw rideError;
      }
      this.logger.log('✅ RIDE generado correctamente');

      // Enviar email automáticamente si el cliente tiene email
      if (invoice.customer?.email) {
        this.logger.log(`📧 Enviando factura automáticamente a: ${maskEmail(invoice.customer.email)}`);
        
        await this.sendInvoiceByEmail(invoiceId, companyId);
        
        emailSent = true;
        this.logger.log('✅ Email enviado automáticamente al cliente');
      } else {
        this.logger.warn('⚠️ Cliente sin email configurado, no se envió automáticamente');
        await this.recordEvent(companyId, invoiceId, {
          type: 'EMAIL_SKIPPED',
          outcome: 'WARNING',
          message: 'El cliente no tiene email: el comprobante no se envió por correo',
        });
        emailError = 'Cliente sin email configurado';
      }
    } catch (error: unknown) {
      this.logger.error('⚠️ Error en proceso post-autorización:', errorMessage(error));
      emailError = errorMessage(error);
      // No fallar la autorización si el email o RIDE fallan
    }

    return {
      message: 'Factura autorizada por el SRI',
      status: 'AUTHORIZED',
      authorizationNumber: result.authorizationNumber,
      authorizationDate: result.authorizationDate,
      emailSent,
      emailRecipient: invoice.customer?.email || null,
      emailError,
    };
  } else {
    // Sin veredicto queda SENT: no se puede cancelar y "Enviar al SRI" vuelve a consultar.
    const status = result.pending ? 'SENT' : result.sent ? 'REJECTED' : 'ERROR';
    // Solo si sigue en SENT: nunca pisa una autorización ni una cancelación.
    await this.prisma.invoice.updateMany({
      where: { id: invoiceId, sriStatus: 'SENT' },
      data: {
        sriStatus: status,
        sriErrors: { errors: result.errors },
      },
    });

    this.logger.error(`❌ Factura no autorizada (${status})`);
    this.logger.error('📋 Errores del SRI:', JSON.stringify(result.errors, null, 2));

    return {
      message: result.pending
        ? 'El SRI aún no responde; la factura quedó enviada'
        : 'La factura no fue autorizada',
      status,
      errors: result.errors,
      emailSent: false,
    };
  }
}

  // ==================== DESCARGA DE XML ====================

  /**
   * XML de la factura: el firmado (el comprobante válido, el que se envió al
   * SRI) y, si la firma falló, el generado sin firmar.
   */
  async getXml(invoiceId: string, companyId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, companyId },
    });

    if (!invoice) {
      throw new NotFoundException('Factura no encontrada');
    }

    const xmlPath = invoice.xmlSignedPath || invoice.xmlPath;

    if (!xmlPath) {
      throw new NotFoundException('XML no generado para esta factura');
    }

    return {
      content: await this.r2Storage.downloadXml(xmlPath),
      filename: `${invoice.accessKey}.xml`,
      contentType: 'application/xml',
    };
  }

   // ==================== GENERACIÓN DE RIDE (PDF) ====================

  async generateRide(invoiceId: string, companyId: string) {
    // 1. Obtener la factura con todos sus datos
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, companyId },
      include: {
        items: true,
        customer: true,
        establishment: true,
        emissionPoint: true,
        company: true,
      },
    });

    if (!invoice) {
      throw new NotFoundException('Factura no encontrada');
    }

    // 2. Verificar que esté autorizada
    if (invoice.sriStatus !== 'AUTHORIZED') {
      throw new BadRequestException(
        'La factura debe estar autorizada por el SRI para generar el RIDE',
      );
    }

    // 3. Generar el PDF
    this.logger.log('📄 Generando RIDE (PDF)...');
    const ridePath = await this.rideGenerator.generateRide(invoice, invoice.company);

    // 4. Actualizar factura con la ruta del PDF
    await this.prisma.invoice.update({
      where: { id: invoiceId },
      data: { ridePdfPath: ridePath },
    });

    this.logger.log(`✅ RIDE generado: ${ridePath}`);

    return {
      message: 'RIDE generado exitosamente',
      ridePath,
    };
  }
  // ==================== ENVÍO DE EMAIL ====================

async sendInvoiceByEmail(invoiceId: string, companyId: string, recipientEmail?: string) {
    let invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, companyId },
      include: INVOICE_EMAIL_INCLUDE,
    });

    if (!invoice) {
      throw new NotFoundException('Factura no encontrada');
    }

    if (invoice.sriStatus !== 'AUTHORIZED') {
      throw new BadRequestException('Solo se pueden enviar facturas autorizadas por el SRI');
    }

    if (!invoice.ridePdfPath) {
      await this.generateRide(invoiceId, companyId);
      invoice = await this.prisma.invoice.findUnique({
        where: { id: invoiceId },
        include: INVOICE_EMAIL_INCLUDE,
      });
      if (!invoice) {
        throw new NotFoundException('Error recargando factura');
      }
    }

    if (!invoice.xmlSignedPath) {
      throw new NotFoundException('XML firmado no encontrado');
    }

    if (!invoice.ridePdfPath) {
      throw new NotFoundException('RIDE (PDF) no encontrado');
    }

    const emailTo = recipientEmail || invoice.customer.email;

    if (!emailTo) {
      throw new BadRequestException(
        'El cliente no tiene email registrado. Proporciona un email manualmente.',
      );
    }

    const invoiceNumber = documentNumber(invoice);
    this.logger.log(`📧 Enviando factura ${invoiceNumber} a ${maskEmail(emailTo)}...`);

    const result = await this.documentMailer.send({
      template: 'invoice',
      title: 'Factura Electrónica',
      filePrefix: 'Factura',
      recipient: emailTo,
      company: invoice.company,
      customer: invoice.customer,
      number: invoiceNumber,
      issueDate: invoice.issueDate,
      authorizationDate: invoice.authorizationDate,
      authorizationNumber: invoice.authorizationNumber,
      accessKey: invoice.accessKey,
      total: invoice.total,
      authorized: invoice.sriStatus === 'AUTHORIZED',
      ridePdfPath: invoice.ridePdfPath,
      xmlSignedPath: invoice.xmlSignedPath,
      context: { invoiceNumber },
    });

    await this.prisma.emailLog.create({
      data: {
        invoiceId: invoice.id,
        recipient: emailTo,
        subject: result.logSubject,
        status: result.success ? 'SENT' : 'FAILED',
        sentAt: result.success ? new Date() : null,
        error: result.error || null,
      },
    });
    await this.recordEvent(
      companyId,
      invoice.id,
      result.success
        ? { type: 'EMAIL_SENT', outcome: 'OK', message: `Enviada por correo a ${maskEmail(emailTo)}` }
        : {
            type: 'EMAIL_FAILED',
            outcome: 'ERROR',
            message: `No se pudo enviar el correo a ${maskEmail(emailTo)}`,
            ...(result.error ? { details: { error: result.error } } : {}),
          },
    );

    if (!result.success) {
      this.logger.error(`❌ Error enviando email: ${result.error}`);
      throw new InternalServerErrorException(`Error al enviar el correo: ${result.error}`);
    }

    this.logger.log(`✅ Factura enviada exitosamente a ${maskEmail(emailTo)}`);

    return {
      message: 'Factura enviada exitosamente por correo electrónico',
      recipient: emailTo,
      messageId: result.messageId,
    };
  }

  async getemailLogs(invoiceId: string, companyId: string) {
  const invoice = await this.prisma.invoice.findFirst({
    where: { id: invoiceId, companyId },
  });

  if (!invoice) {
    throw new NotFoundException('Factura no encontrada');
  }

  const logs = await this.prisma.emailLog.findMany({
    where: { invoiceId },
    orderBy: { createdAt: 'desc' },
  });

  return {
    message: 'Historial de envíos de email',
    count: logs.length,
    logs,
  };
}

  // ==================== PROCESAMIENTO MASIVO ====================
  async processBatchInvoices(
    companyId: string,
    dateFrom?: string,
    dateTo?: string,
    limit: number = 100,
    concurrency: number = 5,
  ) {
    this.logger.log('📦 Iniciando procesamiento masivo de facturas...');

    // 1. Construir filtro de fechas
    const dateFilter: Prisma.DateTimeFilter = {};
    if (dateFrom) {
      dateFilter.gte = new Date(dateFrom);
    }
    if (dateTo) {
      const endDate = new Date(dateTo);
      endDate.setHours(23, 59, 59, 999); // Incluir todo el día
      dateFilter.lte = endDate;
    }

    // 2. Obtener facturas pendientes
    const invoices = await this.prisma.invoice.findMany({
      where: {
        companyId,
        sriStatus: 'PENDING',
        ...(Object.keys(dateFilter).length > 0 && { issueDate: dateFilter }),
      },
      take: limit,
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        accessKey: true,
        establishmentCode: true,
        emissionPointCode: true,
        sequential: true,
        issueDate: true,
      },
    });

    if (invoices.length === 0) {
      return {
        message: 'No hay facturas pendientes para procesar',
        total: 0,
        successful: 0,
        failed: 0,
        results: [],
      };
    }

    this.logger.log(`📋 Se encontraron ${invoices.length} facturas pendientes`);

    // 3. Procesar en lotes con concurrencia controlada
    const results = [];
    let successful = 0;
    let failed = 0;

    // Procesar en grupos de tamaño 'concurrency'
    for (let i = 0; i < invoices.length; i += concurrency) {
      const batch = invoices.slice(i, i + concurrency);

      this.logger.log(`⚙️ Procesando lote ${Math.floor(i / concurrency) + 1} (${batch.length} facturas)...`);

      const batchResults = await Promise.allSettled(
        batch.map(async (invoice) => {
          try {
            const result = await this.sendToSri(invoice.id, companyId);
            return {
              invoiceId: invoice.id,
              invoiceNumber: `${invoice.establishmentCode}-${invoice.emissionPointCode}-${invoice.sequential}`,
              status: result.status,
              authorizationNumber: result.authorizationNumber,
              emailSent: result.emailSent || false,
              success: true,
            };
          } catch (error: unknown) {
            throw {
              invoiceId: invoice.id,
              invoiceNumber: `${invoice.establishmentCode}-${invoice.emissionPointCode}-${invoice.sequential}`,
              error: errorMessage(error),
            };
          }
        }),
      );

      // Procesar resultados del lote
      for (const result of batchResults) {
        if (result.status === 'fulfilled') {
          results.push(result.value);
          successful++;
          this.logger.log(`✅ Factura ${result.value.invoiceNumber}: ${result.value.status}`);
        } else {
          results.push({
            ...result.reason,
            success: false,
          });
          failed++;
          this.logger.error(`❌ Factura ${result.reason.invoiceNumber}: ${result.reason.error}`);
        }
      }

      // Pequeña pausa entre lotes para no saturar el SRI
      if (i + concurrency < invoices.length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    this.logger.log(`🎉 Procesamiento completado: ${successful} exitosas, ${failed} fallidas`);

    return {
      message: 'Procesamiento masivo completado',
      total: invoices.length,
      successful,
      failed,
      results,
    };
  }

  // ==================== ELIMINAR FACTURA ====================

  /**
   * Consulta al SRI antes de cancelar. Si ya la autorizó, lo registra y no deja
   * cancelarla: es un comprobante válido. Sin respuesta del SRI tampoco se cancela.
   */
  private async assertSriDoesNotHaveIt(
    invoice: { id: string; accessKey: string; company: { environment: 'TEST' | 'PRODUCTION' } },
    companyId: string,
  ): Promise<void> {
    let authorization: Awaited<ReturnType<SriWebServiceService['checkAuthorization']>>;
    try {
      authorization = await this.sriService.checkAuthorization(
        invoice.accessKey,
        invoice.company.environment,
      );
    } catch (error: unknown) {
      this.logger.warn(`⚠️ [cancelInvoice] El SRI no respondió: ${errorMessage(error)}`);
      throw new ConflictException(
        'No se pudo confirmar con el SRI si la factura fue autorizada. Intenta cancelarla de nuevo en unos minutos.',
      );
    }

    const verdict = classifyAuthorizationState(authorization.estado);
    if (verdict === 'AUTHORIZED') {
      await this.prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          sriStatus: 'AUTHORIZED',
          authorizationNumber: authorization.numeroAutorizacion,
          authorizationDate: authorization.fechaAutorizacion,
          sriErrors: Prisma.DbNull,
        },
      });
      await this.recordEvent(
        companyId,
        invoice.id,
        sriResultEvent({
          sent: true,
          authorized: true,
          authorizationNumber: authorization.numeroAutorizacion,
        }),
      );
      throw new ConflictException(
        'El SRI ya autorizó esta factura, así que no se puede cancelar. Para anularla emite una nota de crédito.',
      );
    }
    if (verdict === 'PENDING' && authorization.estado !== SRI_HAS_NO_RECORD) {
      throw new ConflictException(
        'El SRI todavía está procesando esta factura. Espera el resultado antes de cancelarla.',
      );
    }
  }

  /**
   * Cancela una factura (soft delete)
   * Solo se pueden cancelar facturas en estado DRAFT, PENDING, ERROR o REJECTED
   * Las facturas AUTORIZADAS requieren una Nota de Crédito
   */
  async cancelInvoice(
    invoiceId: string,
    companyId: string,
    reason?: string
  ) {
    this.logger.log(`❌ [cancelInvoice] Iniciando cancelación de factura ID: ${invoiceId}`);

    // 1. Verificar que la factura existe y pertenece a la empresa
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, companyId },
      include: {
        company: { select: { environment: true } },
      },
    });

    if (!invoice) {
      this.logger.error(`❌ [cancelInvoice] Factura no encontrada: ${invoiceId}`);
      throw new NotFoundException('Factura no encontrada');
    }

    // 2. REGLA DE NEGOCIO: No permitir cancelar facturas autorizadas
    if (invoice.sriStatus === 'AUTHORIZED') {
      this.logger.error(`❌ [cancelInvoice] Intento de cancelar factura autorizada: ${invoiceId}`);
      throw new BadRequestException(
        'No se puede cancelar una factura autorizada por el SRI. Para anular una factura autorizada debe emitir una Nota de Crédito.',
      );
    }

    // 3. REGLA DE NEGOCIO: No permitir cancelar facturas ya canceladas
    if (invoice.sriStatus === 'CANCELLED') {
      this.logger.warn(`⚠️ [cancelInvoice] Factura ya está cancelada: ${invoiceId}`);
      throw new BadRequestException('La factura ya está cancelada');
    }

    // 4. REGLA DE NEGOCIO: Solo se pueden cancelar DRAFT, PENDING, ERROR, REJECTED
    const allowedStatuses = ['DRAFT', 'PENDING', 'ERROR', 'REJECTED'];
    if (!allowedStatuses.includes(invoice.sriStatus)) {
      throw new BadRequestException(
        `No se puede cancelar una factura en estado ${invoice.sriStatus}`,
      );
    }

    if (this.sendsInFlight.has(this.sendKey(invoiceId, companyId))) {
      throw new ConflictException('La factura se está enviando al SRI. Espera el resultado antes de cancelarla.');
    }

    // 5. Un envío con error pudo llegar al SRI igual (se cortó la respuesta, no el envío).
    if (invoice.sriStatus === 'ERROR') {
      await this.assertSriDoesNotHaveIt(invoice, companyId);
    }

    this.logger.log(`📋 [cancelInvoice] Factura encontrada. Estado actual: ${invoice.sriStatus}`);

    // 6. Actualizar a CANCELLED (soft delete), solo si nadie la cambió mientras tanto
    const cancellation = {
      cancelledAt: new Date(),
      cancelReason: reason || 'Cancelada por usuario',
    };
    let cancelled: number;
    try {
      ({ count: cancelled } = await this.prisma.invoice.updateMany({
        where: { id: invoiceId, sriStatus: invoice.sriStatus },
        data: { sriStatus: 'CANCELLED', ...cancellation },
      }));
    } catch (error) {
      this.logger.error(`❌ [cancelInvoice] Error cancelando factura: ${invoiceId}`, error);
      throw new InternalServerErrorException('Error al cancelar la factura');
    }
    if (cancelled === 0) {
      throw new ConflictException('La factura cambió de estado. Actualiza la lista y revisa antes de cancelarla.');
    }

    this.logger.log(`✅ [cancelInvoice] Factura cancelada exitosamente: ${invoiceId}`);
    await this.recordEvent(companyId, invoiceId, {
      type: 'CANCELLED',
      outcome: 'OK',
      message: `Cancelada: ${cancellation.cancelReason}`,
    });

    return {
      message: 'Factura cancelada exitosamente',
      invoice: {
        id: invoice.id,
        sequential: invoice.sequential,
        formattedNumber: `${invoice.establishmentCode}-${invoice.emissionPointCode}-${invoice.sequential}`,
        ...cancellation,
      },
    };
  }

  /**
   * @deprecated Use cancelInvoice instead. This method will be removed in future versions.
   * Hard delete - Solo para desarrollo/testing
   */
  async deleteInvoice(invoiceId: string, companyId: string) {
    this.logger.warn(`⚠️ [deleteInvoice] DEPRECATED: Usando hard delete para factura ${invoiceId}`);

    // Redirigir a cancelInvoice para operación normal
    return this.cancelInvoice(invoiceId, companyId, 'Eliminada (método deprecado)');
  }
}