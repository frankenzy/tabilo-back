import { Controller, Get, Injectable, Module, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Referral, ReferralSource, SubscriptionPayment } from '@prisma/client';
import { Public } from '../../commons/decorators';
import { PrismaService, type Tx } from '../../commons/prisma/prisma.service';
import { addMonths } from '../../commons/utils/months';
import { rateLimit } from '../../commons/utils/rate-limit';
import { lockInfluencer, PayoutsService } from './payouts';
import { commissionFor, rateOf } from './referral-amounts';

const DAY_MS = 86_400_000;

export interface Signup {
  tenantId: string;
  phone: string;
  email: string;
  code: string;
  source: ReferralSource;
}

@Injectable()
export class ReferralsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payouts: PayoutsService,
  ) {}

  /** R4 : même réponse pour un code inconnu, expiré ou coupé, et jamais le nom de son propriétaire. */
  async checkCode(code: string) {
    const [found, settings] = await Promise.all([
      this.findValidCode(this.prisma, code),
      this.prisma.referralSettings.findUniqueOrThrow({ where: { id: 1 } }),
    ]);
    return { valid: found !== null, discountRateBps: settings.discountRateBps, linkMemoryDays: settings.linkMemoryDays };
  }

  /** R4 et R5 : un code non valide laisse l'inscription se faire, sans parrainage. */
  async attachAtSignup(tx: Tx, signup: Signup): Promise<void> {
    const code = await this.findValidCode(tx, signup.code);
    if (!code) return;
    const reviewReason = await this.reviewReason(tx, signup, code.influencer);
    await this.create(tx, signup.tenantId, code, signup.source, { reviewReason });
  }

  async findValidCode(db: Tx | PrismaService, code: string, now = new Date()) {
    return db.referralCode.findFirst({
      where: {
        code: code.trim().toUpperCase(), isActive: true, influencer: { status: 'active' },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      include: { influencer: true },
    });
  }

  async create(
    tx: Tx,
    tenantId: string,
    code: NonNullable<Awaited<ReturnType<ReferralsService['findValidCode']>>>,
    source: ReferralSource,
    options: { reviewReason?: string | null; withoutDiscount?: boolean } = {},
  ): Promise<Referral> {
    const settings = await tx.referralSettings.findUniqueOrThrow({ where: { id: 1 } });
    return tx.referral.create({
      data: {
        tenantId, codeId: code.id, influencerId: code.influencerId, source,
        rateBps: code.customRateBps ?? settings.rateBps,
        durationMonths: code.customDurationMonths ?? settings.durationMonths,
        discountRateBps: options.withoutDiscount ? 0 : settings.discountRateBps,
        status: options.reviewReason ? 'under_review' : 'signed_up',
        reviewReason: options.reviewReason ?? null,
      },
    });
  }

  /** R7. */
  private async reviewReason(tx: Tx, signup: Signup, influencer: { phone: string; payoutPhone: string; email: string | null }): Promise<string | null> {
    if (signup.phone === influencer.phone || signup.phone === influencer.payoutPhone) return 'Même téléphone que l’influenceur';
    if (signup.email === influencer.email) return 'Même e-mail que l’influenceur';
    const existingOwner = await tx.user.findFirst({
      where: { phone: signup.phone, tenantId: { not: signup.tenantId }, memberships: { some: { role: { key: 'owner', tenantId: null } } } },
      select: { id: true },
    });
    return existingOwner ? 'Même téléphone qu’un restaurant déjà inscrit' : null;
  }

  /** R8 : appelé avec la ligne `Tenant` verrouillée, donc une seule réduction même pour deux paiements simultanés. */
  async discountFor(tx: Tx, tenantId: string, listAmountMinor: number): Promise<number> {
    const referral = await tx.referral.findUnique({ where: { tenantId } });
    return referral && canDiscount(referral) ? rateOf(listAmountMinor, referral.discountRateBps) : 0;
  }

  /** R10 à R12 : dans la transaction du paiement. */
  async onPaymentRecorded(tx: Tx, payment: SubscriptionPayment): Promise<void> {
    const referral = await tx.referral.findUnique({ where: { tenantId: payment.tenantId } });
    if (!referral || referral.status === 'rejected') return;

    const firstPaidAt = referral.firstPaidAt ?? payment.createdAt;
    const endsAt = referral.endsAt ?? addMonths(payment.periodStart, referral.durationMonths);
    await tx.referral.update({
      where: { id: referral.id },
      data: {
        firstPaidAt, endsAt,
        status: referral.status === 'signed_up' ? 'active' : referral.status,
        discountPaymentId: payment.discountMinor > 0 ? payment.id : referral.discountPaymentId,
      },
    });

    const { baseAmountMinor, amountMinor } = commissionFor(payment, referral.rateBps, endsAt);
    if (amountMinor === 0) return;
    const { holdDays } = await tx.referralSettings.findUniqueOrThrow({ where: { id: 1 }, select: { holdDays: true } });
    await tx.commission.create({
      data: {
        referralId: referral.id, influencerId: referral.influencerId, paymentId: payment.id, kind: 'earning',
        baseAmountMinor, rateBps: referral.rateBps, amountMinor, availableAt: new Date(payment.createdAt.getTime() + holdDays * DAY_MS),
      },
    });
  }

  /** R13. */
  async onPaymentCancelled(tx: Tx, payment: SubscriptionPayment, now = new Date()): Promise<void> {
    const referral = await tx.referral.findUnique({ where: { tenantId: payment.tenantId } });
    if (!referral) return;
    await lockInfluencer(tx, referral.influencerId);

    const remainingPayments = await tx.subscriptionPayment.count({ where: { tenantId: payment.tenantId, cancelledAt: null, eventPassId: null } });
    await tx.referral.update({
      where: { id: referral.id },
      data: {
        ...(referral.discountPaymentId === payment.id ? { discountPaymentId: null } : {}),
        ...(remainingPayments === 0 ? { firstPaidAt: null, endsAt: null } : {}),
        ...(remainingPayments === 0 && ['active', 'ended'].includes(referral.status) ? { status: 'signed_up' as const } : {}),
      },
    });

    const earning = await tx.commission.findUnique({ where: { paymentId_kind: { paymentId: payment.id, kind: 'earning' } } });
    if (!earning) return;
    if (earning.status !== 'paid') return this.payouts.cancelUnpaid(tx, [earning.id]);
    await tx.commission.create({
      data: {
        referralId: earning.referralId, influencerId: earning.influencerId, paymentId: payment.id, kind: 'reversal',
        baseAmountMinor: earning.baseAmountMinor, rateBps: earning.rateBps, amountMinor: -earning.amountMinor, status: 'approved', availableAt: now,
      },
    });
  }

  /** R12 et fin des 12 mois ; rejouable sans effet en double. */
  async sweep(now = new Date()): Promise<void> {
    await this.prisma.commission.updateMany({ where: { status: 'pending', availableAt: { lte: now } }, data: { status: 'approved' } });
    await this.prisma.referral.updateMany({ where: { status: 'active', endsAt: { lte: now } }, data: { status: 'ended' } });
  }
}

export function canDiscount(referral: Pick<Referral, 'status' | 'discountPaymentId'>): boolean {
  return referral.discountPaymentId === null && ['signed_up', 'active'].includes(referral.status);
}

@ApiTags('Parrainage')
@Public()
@Controller({ path: 'referral-codes', version: '1' })
export class ReferralCodesController {
  constructor(private readonly referrals: ReferralsService) {}

  @Get(':code')
  @Throttle(rateLimit(20, 60_000))
  @ApiOperation({ summary: 'Spec 059, R4 : un code de parrainage est-il utilisable ?' })
  check(@Param('code') code: string) {
    return this.referrals.checkCode(code);
  }
}

@Module({ controllers: [ReferralCodesController], providers: [ReferralsService, PayoutsService], exports: [ReferralsService, PayoutsService] })
export class ReferralsModule {}
