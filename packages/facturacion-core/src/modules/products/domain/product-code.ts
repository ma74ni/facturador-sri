/**
 * Máximo de caracteres de `codigoPrincipal`, `codigoAuxiliar` y `codigoInterno` en el XML del SRI:
 * con uno más largo, el SRI rechaza el comprobante entero ("ARCHIVO NO CUMPLE ESTRUCTURA XML").
 */
export const PRODUCT_CODE_MAX_LENGTH = 25;

/** `$value` lo reemplaza class-validator por el código recibido. */
export const PRODUCT_CODE_LENGTH_MESSAGE = `El código "$value" tiene más de ${PRODUCT_CODE_MAX_LENGTH} caracteres, el máximo que acepta el SRI. Usa uno más corto.`;
