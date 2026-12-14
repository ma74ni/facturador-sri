import { ConflictException } from '@nestjs/common';
import { InvoicesService } from './invoices.service';

/**
 * Envío y cancelación con un SRI inestable. Cubre el incidente del 2026-12-14:
 * envíos repetidos en paralelo, autorizaciones borradas por un error tardío y
 * una factura cancelada que el SRI autorizó después.
 */
describe('InvoicesService · envío al SRI', () => {
  const companyId = 'company_1';
  const id = 'inv_1';

  function setup(sriStatus: string) {
    const row: Record<string, any> = {
      id,
      companyId,
      accessKey: '1'.repeat(49),
      xmlSignedPath: 'xml/signed',
      sriStatus,
      authorizationNumber: null,
      authorizationDate: null,
      company: { environment: 'PRODUCTION' },
      customer: { email: null },
    };
    // Fila en memoria que respeta el filtro por estado, como Postgres.
    const write = ({ where, data }: any) => {
      if (where.sriStatus && where.sriStatus !== row.sriStatus) return false;
      Object.assign(row, data);
      return true;
    };
    const prisma: any = {
      invoice: {
        findFirst: jest.fn(async () => ({ ...row })),
        update: jest.fn(async (args: any) => {
          if (!write(args)) throw new Error('P2025');
          return { ...row };
        }),
        updateMany: jest.fn(async (args: any) => ({ count: write(args) ? 1 : 0 })),
      },
    };
    const sri = { sendAndAuthorize: jest.fn(), checkAuthorization: jest.fn() };
    const unused = {} as any;
    const service = new InvoicesService(
      prisma, unused, unused, unused, unused, unused, unused, sri as any, unused, unused, unused,
    );
    jest.spyOn(service, 'generateRide').mockResolvedValue(undefined as any);
    return { service, row, sri };
  }

  const authorized = { sent: true, authorized: true, authorizationNumber: 'AUT-1' };
  const failed = { sent: false, authorized: false, errors: ['connect ETIMEDOUT'] };

  it('dos pedidos a la vez comparten un solo envío', async () => {
    const { service, sri, row } = setup('PENDING');
    let finish!: (value: unknown) => void;
    sri.sendAndAuthorize.mockReturnValue(new Promise((resolve) => (finish = resolve)));

    const both = Promise.all([service.sendToSri(id, companyId), service.sendToSri(id, companyId)]);
    await new Promise(setImmediate);
    finish(authorized);

    const [first, second] = await both;
    expect(sri.sendAndAuthorize).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(row.sriStatus).toBe('AUTHORIZED');
  });

  it('al terminar un envío fallido se puede volver a enviar', async () => {
    const { service, sri, row } = setup('PENDING');
    sri.sendAndAuthorize.mockResolvedValueOnce(failed).mockResolvedValueOnce(authorized);

    await service.sendToSri(id, companyId);
    expect(row.sriStatus).toBe('ERROR');
    await service.sendToSri(id, companyId);

    expect(row.sriStatus).toBe('AUTHORIZED');
  });

  it('un error tardío no borra la autorización', async () => {
    const { service, sri, row } = setup('PENDING');
    sri.sendAndAuthorize.mockImplementation(async () => {
      row.sriStatus = 'AUTHORIZED'; // otro proceso la autorizó mientras tanto
      return failed;
    });

    await service.sendToSri(id, companyId);

    expect(row.sriStatus).toBe('AUTHORIZED');
  });

  it('no reenvía una factura ya autorizada', async () => {
    const { service, sri } = setup('AUTHORIZED');

    await expect(service.sendToSri(id, companyId)).resolves.toMatchObject({ status: 'AUTHORIZED' });
    expect(sri.sendAndAuthorize).not.toHaveBeenCalled();
  });

  it('no envía una factura cancelada', async () => {
    const { service, sri } = setup('CANCELLED');

    await expect(service.sendToSri(id, companyId)).rejects.toThrow('cancelada');
    expect(sri.sendAndAuthorize).not.toHaveBeenCalled();
  });

  describe('cancelar', () => {
    it('no cancela una factura con error que el SRI sí autorizó: la marca autorizada', async () => {
      const { service, sri, row } = setup('ERROR');
      sri.checkAuthorization.mockResolvedValue({ estado: 'AUTORIZADO', numeroAutorizacion: 'AUT-1' });

      await expect(service.cancelInvoice(id, companyId)).rejects.toThrow('ya autorizó');
      expect(row).toMatchObject({ sriStatus: 'AUTHORIZED', authorizationNumber: 'AUT-1' });
    });

    it.each([
      ['el SRI no responde', () => Promise.reject(new Error('ETIMEDOUT'))],
      ['el SRI la está procesando', () => Promise.resolve({ estado: 'EN PROCESO' })],
    ])('no cancela si %s', async (_case, answer) => {
      const { service, sri, row } = setup('ERROR');
      sri.checkAuthorization.mockImplementation(answer);

      await expect(service.cancelInvoice(id, companyId)).rejects.toBeInstanceOf(ConflictException);
      expect(row.sriStatus).toBe('ERROR');
    });

    it('cancela si el SRI no la tiene', async () => {
      const { service, sri, row } = setup('ERROR');
      sri.checkAuthorization.mockResolvedValue({ estado: 'NO_AUTORIZADA' });

      await service.cancelInvoice(id, companyId);

      expect(row.sriStatus).toBe('CANCELLED');
    });

    it('avisa si la factura cambió de estado mientras se consultaba al SRI', async () => {
      const { service, sri, row } = setup('ERROR');
      sri.checkAuthorization.mockImplementation(async () => {
        row.sriStatus = 'SENT';
        return { estado: 'NO_AUTORIZADA' };
      });

      await expect(service.cancelInvoice(id, companyId)).rejects.toBeInstanceOf(ConflictException);
      expect(row.sriStatus).toBe('SENT');
    });

    it('una factura que nunca se envió se cancela sin consultar al SRI', async () => {
      const { service, sri, row } = setup('PENDING');

      await service.cancelInvoice(id, companyId);

      expect(row.sriStatus).toBe('CANCELLED');
      expect(sri.checkAuthorization).not.toHaveBeenCalled();
    });

    it('no cancela mientras se está enviando', async () => {
      const { service, sri, row } = setup('PENDING');
      let finish!: (value: unknown) => void;
      sri.sendAndAuthorize.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      const sending = service.sendToSri(id, companyId);
      await new Promise(setImmediate);
      row.sriStatus = 'ERROR';

      await expect(service.cancelInvoice(id, companyId)).rejects.toThrow('se está enviando');

      finish(failed);
      await sending;
    });
  });
});
