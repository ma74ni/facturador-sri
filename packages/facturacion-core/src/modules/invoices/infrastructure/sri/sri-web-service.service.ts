import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import * as soap from 'soap';
import { DOMParser } from '@xmldom/xmldom';
import { R2StorageService } from '../../../../shared/storage/r2-storage.service';
import { classifyAuthorizationState, isAlreadyReceived, SRI_HAS_NO_RECORD } from './sri-authorization-state';

/**
 * Sin límite, una caída del SRI dejaba cada envío colgado varios minutos: quien
 * llama se cansaba antes y volvía a enviar mientras el primero seguía en curso.
 */
const SRI_TIMEOUT_MS = 20_000;
const SOAP_CLIENT_OPTIONS = { disableCache: true, wsdl_options: { timeout: SRI_TIMEOUT_MS } };

/** Un mensaje del SRI (recepción o autorización): motivo de un rechazo o una advertencia. */
export interface SriMessage {
  identificador?: string;
  mensaje?: string;
  informacionAdicional?: string;
  tipo?: string;
}

@Injectable()
export class SriWebServiceService {
  private readonly logger = new Logger(SriWebServiceService.name);
  private readonly receptionUrlTest = process.env.SRI_RECEPTION_URL_TEST;
  private readonly authorizationUrlTest = process.env.SRI_AUTHORIZATION_URL_TEST;
  private readonly receptionUrlProd = process.env.SRI_RECEPTION_URL_PROD;
  private readonly authorizationUrlProd = process.env.SRI_AUTHORIZATION_URL_PROD;

  constructor(private r2Storage: R2StorageService) {}

  /**
   * Extrae la clave de acceso del XML
   */
  private extractAccessKeyFromXml(xmlContent: string): string {
    try {
      const parser = new DOMParser();
      const xmlDoc = parser.parseFromString(xmlContent, 'text/xml');
      const claveAccessoNodes = xmlDoc.getElementsByTagName('claveAcceso');
      
      if (claveAccessoNodes && claveAccessoNodes.length > 0) {
        const claveAcceso = claveAccessoNodes[0].textContent || '';
        return claveAcceso;
      }

      throw new Error('No se encontró la clave de acceso en el XML');
    } catch (error) {
      throw error;
    }
  }

  /**
   * Envía un comprobante electrónico al SRI con reintentos
   */
  async sendInvoice(
    xmlContent: string,
    environment: 'TEST' | 'PRODUCTION',
  ): Promise<{
    success: boolean;
    claveAcceso: string;
    estado: string;
    mensaje?: string;
    comprobantes?: unknown[];
  }> {
    const maxRetries = 3;
    const retryDelay = 2000; // 2 segundos entre reintentos

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const url = environment === 'PRODUCTION'
          ? this.receptionUrlProd
          : this.receptionUrlTest;

        if (!url) {
          throw new InternalServerErrorException(
            `URL del SRI no configurada para ambiente ${environment}`,
          );
        }

        // Extraer clave de acceso del XML antes de enviar
        const claveAcceso = this.extractAccessKeyFromXml(xmlContent);

        this.logger.log(`📤 Intento ${attempt}/${maxRetries} - Enviando comprobante al SRI (clave: ${claveAcceso})`);

        // Crear cliente SOAP
        const client = await soap.createClientAsync(url, SOAP_CLIENT_OPTIONS);

        // Preparar el XML en Base64
        const xmlBase64 = Buffer.from(xmlContent, 'utf-8').toString('base64');

        // Preparar request según especificación SRI
        const args = {
          xml: xmlBase64,
        };

        // Llamar al método validarComprobante
        const [result] = await client.validarComprobanteAsync(args, { timeout: SRI_TIMEOUT_MS });

        // Procesar respuesta
        const respuesta = result.RespuestaRecepcionComprobante;

        this.logger.log(`✅ Comprobante enviado exitosamente en intento ${attempt}`);

        return {
          success: respuesta.estado === 'RECIBIDA',
          claveAcceso: respuesta.claveAccesoComprobante || claveAcceso,
          estado: respuesta.estado,
          mensaje: this.describeMessages(respuesta.comprobantes?.comprobante?.mensajes?.mensaje),
          comprobantes: respuesta.comprobantes,
        };

      } catch (error) {
        const isLastAttempt = attempt === maxRetries;
        const isNetworkError = error.message?.includes('ECONNRESET') ||
                               error.message?.includes('ETIMEDOUT') ||
                               error.message?.includes('ENOTFOUND');

        if (isNetworkError && !isLastAttempt) {
          this.logger.warn(`⚠️  Intento ${attempt} falló (${error.message}). Reintentando en ${retryDelay}ms...`);
          await this.sleep(retryDelay);
          continue; // Reintentar
        }

        // Si no es error de red o es el último intento, lanzar error
        this.logger.error(`❌ Error en intento ${attempt}/${maxRetries}: ${error.message}`);
        throw new InternalServerErrorException(
          `Error al enviar al SRI después de ${attempt} intentos: ${error.message}`,
        );
      }
    }

    // Este código nunca debería ejecutarse, pero TypeScript lo requiere
    throw new InternalServerErrorException('Error inesperado al enviar al SRI');
  }

  /**
   * Une los mensajes del SRI (uno o varios, de recepción o de autorización) con
   * su `informacionAdicional`, que es donde el SRI indica qué etiqueta o valor
   * incumple — sin ese detalle "ARCHIVO NO CUMPLE ESTRUCTURA XML" o
   * "FIRMA INVALIDA" no dicen nada.
   */
  private describeMessages(mensajes: unknown): string | undefined {
    const list = (Array.isArray(mensajes) ? mensajes : mensajes ? [mensajes] : []) as Array<{
      mensaje?: string;
      informacionAdicional?: string;
    }>;
    const parts = list
      .map(({ mensaje, informacionAdicional }) =>
        [mensaje, informacionAdicional].filter(Boolean).join(': '),
      )
      .filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : undefined;
  }

  /**
   * Helper para esperar entre reintentos
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Consulta la autorización de un comprobante en el SRI con reintentos
   */
  async checkAuthorization(
    accessKey: string,
    environment: 'TEST' | 'PRODUCTION',
  ): Promise<{
    estado: string;
    numeroAutorizacion?: string;
    fechaAutorizacion?: Date;
    ambiente: string;
    mensajes?: SriMessage[];
    /** XML del comprobante tal como lo autorizó el SRI */
    comprobante?: string;
  }> {
    const maxRetries = 3;
    const retryDelay = 2000;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const url = environment === 'PRODUCTION'
          ? this.authorizationUrlProd
          : this.authorizationUrlTest;

        if (!url) {
          throw new InternalServerErrorException(
            `URL de autorización del SRI no configurada para ambiente ${environment}`,
          );
        }

        if (!accessKey || accessKey.length !== 49) {
          throw new InternalServerErrorException(
            `Clave de acceso inválida: '${accessKey}' (longitud: ${accessKey?.length || 0})`,
          );
        }

        this.logger.log(`🔍 Intento ${attempt}/${maxRetries} - Consultando autorización (clave: ${accessKey})`);

        // Crear cliente SOAP
        const client = await soap.createClientAsync(url, SOAP_CLIENT_OPTIONS);

        // Preparar request
        const args = {
          claveAccesoComprobante: accessKey,
        };

        // Llamar al método autorizacionComprobante
        const [result] = await client.autorizacionComprobanteAsync(args, { timeout: SRI_TIMEOUT_MS });

        // Procesar respuesta
        const autorizaciones = result.RespuestaAutorizacionComprobante?.autorizaciones?.autorizacion;

        if (!autorizaciones || autorizaciones.length === 0) {
          return {
            estado: SRI_HAS_NO_RECORD,
            ambiente: environment,
            mensajes: [],
          };
        }

        const autorizacion = Array.isArray(autorizaciones)
          ? autorizaciones[0]
          : autorizaciones;

        this.logger.log(`✅ Autorización consultada exitosamente en intento ${attempt}`);

        return {
          estado: autorizacion.estado,
          numeroAutorizacion: autorizacion.numeroAutorizacion,
          fechaAutorizacion: autorizacion.fechaAutorizacion
            ? new Date(autorizacion.fechaAutorizacion)
            : undefined,
          ambiente: autorizacion.ambiente,
          // El SRI manda un objeto cuando hay un solo mensaje
          mensajes: ([] as SriMessage[]).concat(autorizacion.mensajes?.mensaje ?? []),
          comprobante: autorizacion.comprobante ? String(autorizacion.comprobante) : undefined,
        };

      } catch (error) {
        const isLastAttempt = attempt === maxRetries;
        const isNetworkError = error.message?.includes('ECONNRESET') ||
                               error.message?.includes('ETIMEDOUT') ||
                               error.message?.includes('ENOTFOUND');

        if (isNetworkError && !isLastAttempt) {
          this.logger.warn(`⚠️  Intento ${attempt} falló (${error.message}). Reintentando en ${retryDelay}ms...`);
          await this.sleep(retryDelay);
          continue;
        }

        this.logger.error(`❌ Error en intento ${attempt}/${maxRetries}: ${error.message}`);
        throw new InternalServerErrorException(
          `Error al consultar autorización después de ${attempt} intentos: ${error.message}`,
        );
      }
    }

    // Este código nunca debería ejecutarse, pero TypeScript lo requiere
    throw new InternalServerErrorException('Error inesperado al consultar autorización');
  }

  /**
   * Proceso completo: Enviar y autorizar
   */
  async sendAndAuthorize(
    xmlPath: string,
    environment: 'TEST' | 'PRODUCTION',
    // ~28s de sondeo de autorización (antes 15s): celcer (ambiente PRUEBAS)
    // suele tardar más. Se mantiene por debajo de ~50s totales para no chocar
    // con el timeout del cliente que llama a /send-to-sri.
    maxRetries: number = 7,
    retryDelay: number = 4000,
  ): Promise<{
    sent: boolean;
    authorized: boolean;
    /** Recibido pero sin veredicto todavía: se vuelve a consultar, no se rechaza. */
    pending?: boolean;
    authorizationNumber?: string;
    authorizationDate?: Date;
    errors?: string[];
  }> {
    const errors: string[] = [];
    // Desde que el SRI lo recibe, un fallo al consultar ya no es un error de envío.
    let received = false;

    try {
      // 1. Descargar XML desde R2
      const xmlContent = await this.r2Storage.downloadXml(xmlPath);

      // 2. Extraer clave de acceso
      const claveAcceso = this.extractAccessKeyFromXml(xmlContent);

      // 3. Enviar al SRI
      this.logger.log(`📤 Enviando comprobante al SRI (clave: ${claveAcceso})`);
      const sendResult = await this.sendInvoice(xmlContent, environment);

      this.logger.log(`📋 Respuesta de recepción SRI: ${JSON.stringify({
        success: sendResult.success,
        estado: sendResult.estado,
        mensaje: sendResult.mensaje
      })}`);

      if (!sendResult.success && isAlreadyReceived(sendResult.mensaje)) {
        this.logger.log(`ℹ️ El SRI ya tenía este comprobante; se consulta su autorización`);
      } else if (!sendResult.success) {
        this.logger.error(`❌ Error en recepción SRI: ${sendResult.mensaje || 'Desconocido'}`);
        errors.push(`Error en recepción: ${sendResult.mensaje || 'Desconocido'}`);
        return {
          sent: false,
          authorized: false,
          errors,
        };
      }

      received = true;

      // 4. Esperar y consultar autorización (con reintentos)
      this.logger.log(`⏳ Consultando autorización (máximo ${maxRetries} intentos)...`);
      for (let i = 0; i < maxRetries; i++) {

        await this.sleep(retryDelay);

        this.logger.log(`🔄 Intento ${i + 1}/${maxRetries} de consulta de autorización...`);
        const authResult = await this.checkAuthorization(
          claveAcceso, // Usar la clave extraída del XML
          environment,
        );

        this.logger.log(`📋 Estado de autorización: ${authResult.estado}`);
        const verdict = classifyAuthorizationState(authResult.estado);

        if (verdict === 'AUTHORIZED') {
          this.logger.log(`✅ Comprobante AUTORIZADO: ${authResult.numeroAutorizacion}`);
          return {
            sent: true,
            authorized: true,
            authorizationNumber: authResult.numeroAutorizacion,
            authorizationDate: authResult.fechaAutorizacion,
          };
        }

        if (verdict === 'REJECTED') {
          const mensajes = this.describeMessages(authResult.mensajes) ?? authResult.estado;
          this.logger.error(`❌ Comprobante RECHAZADO: ${mensajes}`);
          this.logger.error(`📋 Mensajes completos del SRI:`, JSON.stringify(authResult.mensajes, null, 2));
          errors.push(`Comprobante rechazado: ${mensajes}`);

          return {
            sent: true,
            authorized: false,
            errors,
          };
        }
      }

      // Recibido pero sin veredicto: el SRI de pruebas a veces tarda minutos.
      // No es un rechazo; el SRI puede autorizarlo después.
      this.logger.warn(`⏳ Sin respuesta de autorización tras ${maxRetries} intentos (clave: ${claveAcceso})`);
      errors.push('El SRI recibió el comprobante pero aún no lo autoriza. Vuelve a consultar en unos minutos.');
      return {
        sent: true,
        authorized: false,
        pending: true,
        errors,
      };

    } catch (error) {
      errors.push(error.message);
      return {
        sent: received,
        authorized: false,
        ...(received ? { pending: true } : {}),
        errors,
      };
    }
  }
}