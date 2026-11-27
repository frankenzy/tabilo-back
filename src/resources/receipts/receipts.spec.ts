import { formatReceiptNumber, receiptYear } from './receipts.service';

describe('Spec 049 — numéro de reçu', () => {
  it('CA-049-03 — l’année suit le fuseau de l’établissement', () => {
    // 31 décembre 2026, 23 h 30 à Abidjan (UTC) = 1er janvier 2027 à 0 h 30 à Lagos (UTC+1).
    const instant = new Date('2026-12-31T23:30:00Z');
    expect(receiptYear(instant, 'Africa/Abidjan')).toBe(2026);
    expect(receiptYear(instant, 'Africa/Lagos')).toBe(2027);
  });

  it('CA-049-03 — AAAA-NNNN, la numérotation repart à 0001', () => {
    expect(formatReceiptNumber(2027, 1)).toBe('2027-0001');
    expect(formatReceiptNumber(2026, 187)).toBe('2026-0187');
    expect(formatReceiptNumber(2026, 12345)).toBe('2026-12345');
  });
});
