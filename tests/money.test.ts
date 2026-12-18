import { expect, test } from 'vitest';
import { cents, money } from '../web/src/money.js';

test('UI money parsing keeps cents exact and rejects ambiguous inputs', () => {
  expect(cents('30.00')).toBe('3000');
  expect(cents('0.01')).toBe('1');
  expect(cents('90071992547409.93')).toBe('9007199254740993');
  expect(money('9007199254740993')).toBe('$90,071,992,547,409.93');
  expect(cents('92233720368547758.07')).toBe('9223372036854775807');
  for (const input of ['1e3', '-1', '1.001', '0', '01', '1,000.00', '92233720368547758.08']) {
    expect(() => cents(input)).toThrow();
  }
});
