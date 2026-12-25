import { addMonths } from '../../commons/utils/months';

const RATE_SCALE = 10_000;

/** Entiers en F CFA, arrondis au franc inférieur (spec 059, §8). */
export function rateOf(amountMinor: number, rateBps: number): number {
  return Math.floor((amountMinor * rateBps) / RATE_SCALE);
}

/**
 * Spec 059, R11 : l'échéance d'un 31 glisse au 28 en février ; comparer le milieu de chaque mois à la fin
 * du parrainage évite que ce glissement ajoute ou retire un mois.
 */
export function coveredMonths(periodStart: Date, months: number, endsAt: Date): number {
  let covered = 0;
  for (let index = 0; index < months; index++) {
    const monthStart = addMonths(periodStart, index).getTime();
    const monthEnd = addMonths(periodStart, index + 1).getTime();
    if ((monthStart + monthEnd) / 2 <= endsAt.getTime()) covered++;
  }
  return covered;
}

export interface PaidPeriod {
  amountMinor: number;
  months: number;
  periodStart: Date;
}

export function commissionFor(payment: PaidPeriod, rateBps: number, endsAt: Date): { baseAmountMinor: number; amountMinor: number } {
  const covered = coveredMonths(payment.periodStart, payment.months, endsAt);
  const baseAmountMinor = Math.floor((payment.amountMinor * covered) / payment.months);
  return { baseAmountMinor, amountMinor: rateOf(baseAmountMinor, rateBps) };
}

export function payoutAmounts(grossMinor: number, withholdingRateBps: number) {
  const withholdingMinor = rateOf(grossMinor, withholdingRateBps);
  return { grossMinor, withholdingRateBps, withholdingMinor, netMinor: grossMinor - withholdingMinor };
}
