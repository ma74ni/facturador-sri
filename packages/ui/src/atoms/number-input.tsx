'use client';

import * as React from 'react';
import { cn } from '../lib/cn';
import { fieldStyles } from './field-styles';

export interface NumberInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  value: number;
  onChange: (value: number) => void;
  allowDecimals?: boolean;
  min?: number;
  max?: number;
  /** Máximo de decimales que se pueden escribir. */
  decimalPlaces?: number;
  /**
   * Decimales que se muestran al salir del campo: los ceros sobrantes hasta
   * `decimalPlaces` se quitan (1.300000 se ve 1.30). Por defecto, `decimalPlaces`.
   */
  minDecimalPlaces?: number;
}

/** El número con `max` decimales, sin los ceros finales que pasen de `min`. */
function formatDecimals(value: number, max: number, min: number): string {
  const fixed = value.toFixed(max);
  if (min >= max) return fixed;
  const [integer, decimals] = fixed.split('.');
  let kept = decimals;
  while (kept.length > min && kept.endsWith('0')) kept = kept.slice(0, -1);
  return kept ? `${integer}.${kept}` : integer;
}

const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  (
    {
      className,
      value,
      onChange,
      allowDecimals = false,
      min,
      max,
      decimalPlaces = 2,
      minDecimalPlaces,
      onFocus,
      onBlur,
      onKeyDown,
      ...props
    },
    ref,
  ) => {
    const shownDecimals = Math.min(minDecimalPlaces ?? decimalPlaces, decimalPlaces);
    const [internalValue, setInternalValue] = React.useState<string>(value.toString());

    // Sincronizar el valor interno cuando cambia el valor externo
    React.useEffect(() => {
      setInternalValue(value.toString());
    }, [value]);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const newValue = e.target.value;

      // Permitir valor vacío temporalmente
      if (newValue === '') {
        setInternalValue('');
        onChange(0);
        return;
      }

      // Patrón de validación según si permite decimales o no
      const pattern = allowDecimals
        ? /^-?\d*\.?\d*$/ // Permite decimales
        : /^-?\d*$/; // Solo enteros

      // Validar que coincida con el patrón
      if (!pattern.test(newValue)) {
        return; // No actualizar si no es válido
      }

      // Si permite decimales, validar cantidad de decimales
      if (allowDecimals && newValue.includes('.')) {
        const [, decimals] = newValue.split('.');
        if (decimals && decimals.length > decimalPlaces) {
          return; // No permitir más decimales de los configurados
        }
      }

      // Actualizar el valor interno
      setInternalValue(newValue);

      // Parsear y validar el número
      const numValue = parseFloat(newValue);

      if (!isNaN(numValue)) {
        // Aplicar límites si están definidos
        let finalValue = numValue;
        if (min !== undefined && numValue < min) {
          finalValue = min;
        }
        if (max !== undefined && numValue > max) {
          finalValue = max;
        }

        onChange(finalValue);
      }
    };

    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      // Si vale 0, vaciar el campo para escribir directo sin tener que
      // borrar el 0 primero. Si se sale sin escribir, handleBlur lo repone.
      if (parseFloat(internalValue) === 0) {
        setInternalValue('');
      }

      onFocus?.(e);
    };

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      // Al perder el foco, formatear el número correctamente
      if (internalValue === '' || internalValue === '-') {
        setInternalValue(allowDecimals ? formatDecimals(0, decimalPlaces, shownDecimals) : '0');
        onChange(0);
      } else {
        const numValue = parseFloat(internalValue);
        if (!isNaN(numValue)) {
          let finalValue = numValue;

          // Aplicar límites
          if (min !== undefined && numValue < min) {
            finalValue = min;
          }
          if (max !== undefined && numValue > max) {
            finalValue = max;
          }

          // Formatear según si permite decimales
          const formatted = allowDecimals
            ? formatDecimals(finalValue, decimalPlaces, shownDecimals)
            : finalValue.toString();

          setInternalValue(formatted);
          onChange(finalValue);
        }
      }

      // Llamar al onBlur original si existe
      onBlur?.(e);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      // Permitir: backspace, delete, tab, escape, enter
      if (
        [8, 9, 27, 13, 46].indexOf(e.keyCode) !== -1 ||
        // Permitir: Ctrl+A, Ctrl+C, Ctrl+V, Ctrl+X
        (e.keyCode === 65 && e.ctrlKey === true) ||
        (e.keyCode === 67 && e.ctrlKey === true) ||
        (e.keyCode === 86 && e.ctrlKey === true) ||
        (e.keyCode === 88 && e.ctrlKey === true) ||
        // Permitir: home, end, left, right
        (e.keyCode >= 35 && e.keyCode <= 39)
      ) {
        return;
      }

      // Llamar al onKeyDown original si existe
      onKeyDown?.(e);
    };

    return (
      <input
        type="text"
        inputMode={allowDecimals ? 'decimal' : 'numeric'}
        className={cn(fieldStyles, 'h-10 py-2', className)}
        ref={ref}
        value={internalValue}
        {...props}
        onChange={handleChange}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
      />
    );
  },
);

NumberInput.displayName = 'NumberInput';

export { NumberInput };
