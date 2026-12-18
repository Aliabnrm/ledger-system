import { expect, test } from 'vitest';
import { validPaymentKey, paymentStatus } from '../src/payment.js';

test('money routes share validation and map only committed outcomes to business statuses', () => {
  expect(['', ' padded', 'x'.repeat(201), undefined, ['key']].map(validPaymentKey)).toEqual([false, false, false, false, false]);
  expect(validPaymentKey('client-intent-1')).toBe(true);
  expect(paymentStatus({ id: 'id', outcome: 'posted', rejection_code: null })).toBe(201);
  expect(paymentStatus({ id: 'id', outcome: 'rejected', rejection_code: 'forbidden' })).toBe(403);
  expect(paymentStatus({ id: 'id', outcome: 'rejected', rejection_code: 'insufficient_funds' })).toBe(422);
});
