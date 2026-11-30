import { formatReceiptNumber, normalizeReceiptNumber, receiptYear } from './receipt-number';

describe('Spec 049 — numéro de reçu', () => {
  it("CA-049-03 — l'année suit le fuseau de l'établissement", () => {
    // 31 décembre 2026, 23 h 30 à Abidjan (UTC) : encore 2026.
    expect(receiptYear(new Date('2026-12-31T23:30:00Z'), 'Africa/Abidjan')).toBe(2026);
    // Le même instant à Paris (UTC+1) : déjà le 1er janvier 2027.
    expect(receiptYear(new Date('2026-12-31T23:30:00Z'), 'Europe/Paris')).toBe(2027);
    expect(formatReceiptNumber(2027, 1)).toBe('2027-0001');
  });

  it('CA-049-12 — une saisie courante retrouve le numéro', () => {
    expect(normalizeReceiptNumber('2026-0042')).toBe('2026-0042');
    expect(normalizeReceiptNumber(' 2026-42 ')).toBe('2026-0042');
    expect(normalizeReceiptNumber('2026 0042')).toBe('2026-0042');
    expect(normalizeReceiptNumber('abc')).toBeNull();
  });
});
