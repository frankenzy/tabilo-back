import { Injectable } from '@nestjs/common';
import { Prisma, type Payout } from '@prisma/client';
import * as argon2 from 'argon2';
import { PrismaService, type Tx } from '../../commons/prisma/prisma.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
import { payoutAmounts } from './referral-amounts';

const ACCOUNT_CHANGE_HOLD_MS = 7 * 86_400_000;

/** Verrou unique de toutes les opérations qui touchent aux versements d'un influenceur. */
export async function lockInfluencer(tx: Tx, influencerId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Influencer" WHERE id = ${influencerId}::uuid FOR UPDATE`;
}

export const maskPhone = (phone: string) => `…${phone.slice(-2)}`;

export function logPlatform(tx: Tx, adminId: string, action: string, after: Prisma.InputJsonValue, reason?: string, tenantId?: string) {
  return tx.platformAuditLog.create({ data: { adminId, tenantId, action: `platform.referral.${action}`, reason: reason ?? null, after } });
}

export const payoutBlockedUntil = (payoutChangedAt: Date | null, now: Date): Date | null => {
  if (!payoutChangedAt) return null;
  const until = new Date(payoutChangedAt.getTime() + ACCOUNT_CHANGE_HOLD_MS);
  return until > now ? until : null;
};

const PAYOUT_INCLUDE = {
  influencer: { select: { displayName: true, status: true, payoutChangedAt: true } },
  _count: { select: { commissions: true } },
} satisfies Prisma.PayoutInclude;

@Injectable()
export class PayoutsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(period: string, now = new Date()) {
    const rows = await this.prisma.payout.findMany({ where: { period }, include: PAYOUT_INCLUDE, orderBy: { netMinor: 'desc' } });
    const items = rows.map((row) => ({
      id: row.id,
      influencerId: row.influencerId,
      influencerName: row.influencer.displayName,
      period: row.period,
      commissions: row._count.commissions,
      grossMinor: row.grossMinor,
      withholdingMinor: row.withholdingMinor,
      netMinor: row.netMinor,
      operator: row.operator,
      phone: row.phone,
      accountName: row.accountName,
      status: row.status,
      transactionRef: row.transactionRef,
      failureReason: row.failureReason,
      paidAt: row.paidAt?.toISOString() ?? null,
      influencerActive: row.influencer.status === 'active',
      blockedUntil: payoutBlockedUntil(row.influencer.payoutChangedAt, now)?.toISOString() ?? null,
    }));
    const toSend = items.filter((item) => item.status !== 'paid');
    return { period, items, toSendMinor: toSend.reduce((total, item) => total + item.netMinor, 0) };
  }

  /** R14 : un versement par influenceur et par mois ; ce qui n'atteint pas le minimum reste pour le mois suivant. */
  async prepare(adminId: string, period: string, now = new Date()) {
    if (period > now.toISOString().slice(0, 7)) throw unprocessable('PERIOD_IN_FUTURE', 'Ce mois n’a pas commencé.');
    const candidates = await this.prisma.influencer.findMany({
      where: { status: 'active', payouts: { none: { period } }, commissions: { some: { status: 'approved', payoutId: null } } },
      select: { id: true },
    });
    for (const { id } of candidates) await this.prisma.$transaction((tx) => this.prepareFor(tx, adminId, id, period));
    return this.list(period, now);
  }

  private async prepareFor(tx: Tx, adminId: string, influencerId: string, period: string): Promise<void> {
    await lockInfluencer(tx, influencerId);
    const influencer = await tx.influencer.findUniqueOrThrow({ where: { id: influencerId } });
    const alreadyPrepared = await tx.payout.count({ where: { influencerId, period } });
    if (influencer.status !== 'active' || alreadyPrepared > 0) return;

    const payable = await tx.commission.findMany({
      where: {
        influencerId, status: 'approved', payoutId: null,
        OR: [{ kind: 'reversal' }, { referral: { status: { notIn: ['under_review', 'rejected'] } } }],
      },
      select: { id: true, amountMinor: true },
    });
    const grossMinor = payable.reduce((total, commission) => total + commission.amountMinor, 0);
    const settings = await tx.referralSettings.findUniqueOrThrow({ where: { id: 1 } });
    if (grossMinor < settings.minPayoutMinor) return;

    const payout = await tx.payout.create({
      data: {
        influencerId, period, ...payoutAmounts(grossMinor, settings.withholdingRateBps),
        operator: influencer.payoutOperator, phone: influencer.payoutPhone, accountName: influencer.payoutName,
      },
    });
    await tx.commission.updateMany({ where: { id: { in: payable.map((commission) => commission.id) } }, data: { payoutId: payout.id } });
    await logPlatform(tx, adminId, 'payout_prepared', { payoutId: payout.id, period, grossMinor, netMinor: payout.netMinor });
  }

  async approve(adminId: string, payoutId: string, password: string, now = new Date()) {
    await this.assertPassword(adminId, password);
    return this.change(payoutId, async (tx, payout) => {
      if (payout.status !== 'draft' && payout.status !== 'failed') throw conflict('PAYOUT_STATUS', 'Ce versement est déjà validé.');
      await this.assertPayable(tx, payout, now);
      await tx.payout.update({ where: { id: payoutId }, data: { status: 'approved', failureReason: null, approvedById: adminId, approvedAt: now } });
      await logPlatform(tx, adminId, 'payout_approved', { payoutId, netMinor: payout.netMinor });
    });
  }

  /** R16 et R17 : le transfert est fait hors de l'application ; sa référence le prouve et la dépense entre dans Finance. */
  async markPaid(adminId: string, payoutId: string, password: string, transactionRef: string, now = new Date()) {
    await this.assertPassword(adminId, password);
    return this.change(payoutId, async (tx, payout) => {
      if (payout.status !== 'approved') throw conflict('PAYOUT_STATUS', 'Validez ce versement avant de le marquer versé.');
      await this.assertPayable(tx, payout, now);
      const { displayName } = await tx.influencer.findUniqueOrThrow({ where: { id: payout.influencerId }, select: { displayName: true } });
      const expense = await tx.financeEntry.create({
        data: {
          kind: 'expense', category: 'marketing', amountMinor: payout.netMinor, account: payout.operator,
          date: new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`),
          label: `Commissions de parrainage ${payout.period}`, supplier: displayName, note: `Référence ${transactionRef}`, createdById: adminId,
        },
      });
      await tx.payout.update({ where: { id: payoutId }, data: { status: 'paid', transactionRef, paidAt: now, financeEntryId: expense.id } });
      await tx.commission.updateMany({ where: { payoutId }, data: { status: 'paid' } });
      await logPlatform(tx, adminId, 'payout_paid', { payoutId, netMinor: payout.netMinor, transactionRef, financeEntryId: expense.id });
    });
  }

  async markFailed(adminId: string, payoutId: string, reason: string) {
    return this.change(payoutId, async (tx, payout) => {
      if (payout.status !== 'approved') throw conflict('PAYOUT_STATUS', 'Seul un versement validé peut échouer.');
      await tx.payout.update({ where: { id: payoutId }, data: { status: 'failed', failureReason: reason } });
      await logPlatform(tx, adminId, 'payout_failed', { payoutId }, reason);
    });
  }

  /**
   * R13 : annule des commissions non versées, puis recalcule les versements qui les contenaient, à revalider.
   * L'appelant a verrouillé l'influenceur.
   */
  async cancelUnpaid(tx: Tx, commissionIds: string[]): Promise<void> {
    const unpaid = await tx.commission.findMany({ where: { id: { in: commissionIds }, status: { in: ['pending', 'approved'] } }, select: { id: true, payoutId: true } });
    await tx.commission.updateMany({ where: { id: { in: unpaid.map((commission) => commission.id) } }, data: { status: 'cancelled', payoutId: null } });
    const payoutIds = new Set(unpaid.flatMap((commission) => commission.payoutId ?? []));
    for (const payoutId of payoutIds) await this.recalculate(tx, payoutId);
  }

  private async recalculate(tx: Tx, payoutId: string): Promise<void> {
    const payout = await tx.payout.findUniqueOrThrow({ where: { id: payoutId } });
    const { _sum } = await tx.commission.aggregate({ where: { payoutId }, _sum: { amountMinor: true } });
    const grossMinor = _sum.amountMinor ?? 0;
    const { minPayoutMinor } = await tx.referralSettings.findUniqueOrThrow({ where: { id: 1 }, select: { minPayoutMinor: true } });
    if (grossMinor < minPayoutMinor) {
      // La clé étrangère rend les commissions restantes au mois suivant (ON DELETE SET NULL).
      await tx.payout.delete({ where: { id: payoutId } });
      return;
    }
    await tx.payout.update({ where: { id: payoutId }, data: { ...payoutAmounts(grossMinor, payout.withholdingRateBps), status: 'draft', approvedById: null, approvedAt: null } });
  }

  private async change(payoutId: string, work: (tx: Tx, payout: Payout) => Promise<void>) {
    const period = await this.prisma.$transaction(async (tx) => {
      const found = await tx.payout.findUnique({ where: { id: payoutId }, select: { influencerId: true } });
      if (!found) throw notFound('PAYOUT_NOT_FOUND', 'Versement introuvable.');
      await lockInfluencer(tx, found.influencerId);
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout) throw notFound('PAYOUT_NOT_FOUND', 'Versement introuvable.');
      await work(tx, payout);
      return payout.period;
    });
    return this.list(period);
  }

  private async assertPayable(tx: Tx, payout: Payout, now: Date): Promise<void> {
    const influencer = await tx.influencer.findUniqueOrThrow({ where: { id: payout.influencerId }, select: { status: true, payoutChangedAt: true } });
    if (influencer.status !== 'active') throw unprocessable('INFLUENCER_INACTIVE', 'Cet influenceur est suspendu.');
    const blockedUntil = payoutBlockedUntil(influencer.payoutChangedAt, now);
    if (blockedUntil) {
      throw unprocessable('PAYOUT_ACCOUNT_RECENT', `Compte Mobile Money changé récemment : versement possible à partir du ${blockedUntil.toLocaleDateString('fr-FR', { timeZone: 'UTC' })}.`);
    }
    const underReview = await tx.commission.count({ where: { payoutId: payout.id, kind: 'earning', referral: { status: 'under_review' } } });
    if (underReview > 0) throw unprocessable('REFERRAL_UNDER_REVIEW', 'Un parrainage de ce versement est à vérifier.');
  }

  private async assertPassword(adminId: string, password: string): Promise<void> {
    const { passwordHash } = await this.prisma.platformAdmin.findUniqueOrThrow({ where: { id: adminId }, select: { passwordHash: true } });
    if (!(await argon2.verify(passwordHash, password))) throw unprocessable('WRONG_PASSWORD', 'Mot de passe incorrect.');
  }
}
