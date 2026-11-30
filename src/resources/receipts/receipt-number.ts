/** Spec 049, R2 : l'année du règlement, dans le fuseau de l'établissement. */
export function receiptYear(date: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(date));
}

/** Spec 049, R2 : « AAAA-NNNN ». Au-delà de 9 999 reçus dans l'année, le numéro s'allonge. */
export function formatReceiptNumber(year: number, sequence: number): string {
  return `${year}-${String(sequence).padStart(4, '0')}`;
}

/** Une saisie « 2026-42 », « 2026-0042 » ou « 2026 0042 » désigne le même reçu. */
export function normalizeReceiptNumber(input: string): string | null {
  const match = /^\s*(\d{4})\s*[-\s/]?\s*(\d{1,6})\s*$/.exec(input);
  if (!match) return null;
  return formatReceiptNumber(Number(match[1]), Number(match[2]));
}
