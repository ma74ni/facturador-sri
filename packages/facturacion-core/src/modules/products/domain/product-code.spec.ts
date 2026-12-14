import { BadRequestException, Type, ValidationPipe } from '@nestjs/common';
import { CreateProductDto } from '../application/dto/create-product.dto';
import { UpdateProductDto } from '../application/dto/update-product.dto';
import { CreditNoteItemDto } from '../../credit-notes/application/dto/credit-note-item.dto';
import { InvoiceItemDto } from '../../invoices/application/dto/invoice-item.dto';

// El mismo pipe que main.ts
const pipe = new ValidationPipe({ whitelist: true, transform: true });
const send = (metatype: Type<unknown>, body: object) =>
  pipe.transform(body, { type: 'body', metatype });

const TOO_LONG = 'VASO-CON-QUESO-TRES-SABORES';
const line = { description: 'Vaso', quantity: 1, unitPrice: 1 };
const product = { name: 'Vaso', unitPrice: 1, taxCode: '2', taxPercentageCode: '4' };

describe('Largo del código de producto', () => {
  it.each([
    ['crear un producto', CreateProductDto, product],
    ['editar un producto', UpdateProductDto, {}],
    ['una línea de factura', InvoiceItemDto, line],
    ['una línea de nota de crédito', CreditNoteItemDto, line],
  ])('al %s acepta 25 caracteres y rechaza más, nombrando el código', async (_, dto, body) => {
    const mainCode = 'A'.repeat(25);
    await expect(send(dto, { ...body, mainCode })).resolves.toMatchObject({ mainCode });

    const error = await send(dto, { ...body, mainCode: TOO_LONG }).catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse().message).toEqual([
      `El código "${TOO_LONG}" tiene más de 25 caracteres, el máximo que acepta el SRI. Usa uno más corto.`,
    ]);
  });

  it('deja editar otros datos sin enviar el código', async () => {
    await expect(send(UpdateProductDto, { taxPercentageCode: '0' })).resolves.toBeDefined();
  });
});
