/**
 * Cálculo de una línea de factura para la vista previa, con las mismas reglas que
 * `TaxCalculatorService` de facturacion-core (lo que se emite al SRI):
 * - base = cantidad × precio − descuento, redondeada a 2 decimales (mitad hacia arriba);
 * - IVA = base × tarifa, redondeado a 2 decimales.
 *
 * Se calcula en enteros (`bigint`) y no con decimales de JavaScript: con `number`,
 * 1,50 × 0,15 da 0,22499… y se mostraba 0,22 donde la API emite 0,23.
 */

/** Decimales que el SRI acepta en el precio unitario. */
export const UNIT_PRICE_DECIMALS = 6;

// Sin literales `123n`: el tsconfig apunta a ES2017.
const ZERO = BigInt(0);
const TWO = BigInt(2);
const MICROS = BigInt(1_000_000);
const E12_TO_CENTS = BigInt(10_000_000_000);
const BASIS_POINTS = BigInt(10_000);

/** Un valor de hasta 6 decimales como entero de millonésimas. */
const toMicros = (value: number): bigint => BigInt(Math.round(value * 1_000_000));

/** División entera con redondeo de la mitad hacia arriba (lejos de cero). */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < ZERO !== denominator < ZERO;
  const n = numerator < ZERO ? -numerator : numerator;
  const d = denominator < ZERO ? -denominator : denominator;
  const rounded = (n * TWO + d) / (d * TWO);
  return negative ? -rounded : rounded;
}

const centsToNumber = (cents: bigint): number => Number(cents) / 100;

export interface LineAmounts {
  /** cantidad × precio, antes del descuento (redondeado a 2 solo para mostrar). */
  gross: number;
  /** Base imponible de la línea: `precioTotalSinImpuesto`. */
  taxBase: number;
  ivaValue: number;
  total: number;
}

export function calculateLine(line: {
  quantity: number;
  unitPrice: number;
  discount?: number;
  /** Tarifa en porcentaje (15 = 15 %). */
  ivaPercentage: number;
}): LineAmounts {
  // millonésimas × millonésimas = billonésimas; a centavos se divide por 10^10.
  const grossE12 = toMicros(line.quantity) * toMicros(line.unitPrice);
  const discountE12 = toMicros(line.discount ?? 0) * MICROS;

  const baseCents = divideHalfUp(grossE12 - discountE12, E12_TO_CENTS);
  // Tarifa en centésimas de punto (15 % = 1500) para no perder una tarifa con decimales.
  const rateBasisPoints = BigInt(Math.round(line.ivaPercentage * 100));
  const ivaCents = divideHalfUp(baseCents * rateBasisPoints, BASIS_POINTS);

  return {
    gross: centsToNumber(divideHalfUp(grossE12, E12_TO_CENTS)),
    taxBase: centsToNumber(baseCents),
    ivaValue: centsToNumber(ivaCents),
    total: centsToNumber(baseCents + ivaCents),
  };
}

/** Precio con IVA de un precio unitario sin IVA, a centavos (lo que ve el cliente). */
export function priceWithVat(unitPrice: number, ivaPercentage: number): number {
  return Math.round(unitPrice * (1 + ivaPercentage / 100) * 100) / 100;
}

/**
 * Precio unitario sin IVA a partir del precio con IVA, con los 6 decimales del SRI.
 * Ej.: 0,50 con 15 % da 0,434783. La base de la línea igual se redondea a 2 decimales,
 * así que el total puede quedar 1 centavo arriba o abajo (`calculateLine` lo muestra).
 */
export function priceWithoutVat(priceIncludingVat: number, ivaPercentage: number): number {
  const factor = 10 ** UNIT_PRICE_DECIMALS;
  return Math.round((priceIncludingVat / (1 + ivaPercentage / 100)) * factor) / factor;
}
