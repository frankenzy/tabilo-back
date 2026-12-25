import { addMonths } from '../../commons/utils/months';
import { commissionFor, coveredMonths, payoutAmounts, rateOf } from './referral-amounts';

const day = (value: string) => new Date(`${value}T10:00:00.000Z`);

describe('Spec 059 — montants du parrainage', () => {
  it('CA-059-08 et 09 — réduction et commissions de PKEBIA', () => {
    const endsAt = day('2028-01-01');
    expect(rateOf(35_000, 1000)).toBe(3500);
    expect(commissionFor({ amountMinor: 31_500, months: 1, periodStart: day('2027-01-01') }, 2000, endsAt).amountMinor).toBe(6300);
    expect(commissionFor({ amountMinor: 35_000, months: 1, periodStart: day('2027-02-01') }, 2000, endsAt).amountMinor).toBe(7000);
  });

  it('CA-059-17 — retenue calculée sur le total', () => {
    expect(payoutAmounts(83_300, 200)).toMatchObject({ withholdingMinor: 1666, netMinor: 81_634 });
  });

  it('arrondit au franc inférieur', () => {
    expect(rateOf(999, 1000)).toBe(99);
  });

  it('CA-059-13 — ne garde que les mois avant la fin', () => {
    const payment = { amountMinor: 90_000, months: 3, periodStart: day('2027-12-01') };
    expect(commissionFor(payment, 2000, day('2028-01-01'))).toEqual({ baseAmountMinor: 30_000, amountMinor: 6000 });
    expect(commissionFor(payment, 2000, day('2027-12-01'))).toEqual({ baseAmountMinor: 0, amountMinor: 0 });
  });

  it.each(['2027-01-15', '2027-01-31', '2027-08-31', '2028-02-29'])('douze paiements mensuels depuis le %s comptent, pas le treizième', (start) => {
    const endsAt = addMonths(day(start), 12);
    let periodStart = day(start);
    let covered = 0;
    for (let payment = 0; payment < 13; payment++) {
      covered += coveredMonths(periodStart, 1, endsAt);
      periodStart = addMonths(periodStart, 1);
    }
    expect(covered).toBe(12);
  });
});
