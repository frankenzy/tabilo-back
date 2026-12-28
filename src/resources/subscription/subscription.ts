import { Controller, Get, Injectable, Module, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AccountState, PaymentMethod, Prisma, Referral } from '@prisma/client';
import { FEATURE_LABELS, GRACE_DAYS, TABILO_WHATSAPP, type PlanCatalog, type PlanKey } from '../../commons/constants/plans';
import { AllowSuspended, CurrentScope, Public } from '../../commons/decorators';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import { PlanCatalogService } from '../../commons/services/plan-catalog.service';
import type { Scope } from '../../commons/types';
import { forbidden, notFound } from '../../commons/utils/errors';
import { rateLimit } from '../../commons/utils/rate-limit';
import { canDiscount } from '../referrals/referrals';

const DAY_MS = 86_400_000;

/**
 * Spec 035, R1 : l'état d'un compte se déduit de son échéance.
 * Suspension décidée par l'éditeur (spec 036) ou mode événement (spec 069) > dans l'échéance (essai tant qu'aucun paiement) > grâce > suspendu.
 */
export function accountStateFor(paidUntil: Date, now: Date, hasPayment: boolean, manuallySuspended: boolean, eventMode = false): AccountState {
  if (manuallySuspended || eventMode) return 'suspended';
  if (now.getTime() <= paidUntil.getTime()) return hasPayment ? 'active' : 'trial';
  if (now.getTime() <= paidUntil.getTime() + GRACE_DAYS * DAY_MS) return 'past_due';
  return 'suspended';
}

/** Spec 069, R13 : le paiement d'un pass n'est pas un abonnement. */
export const MONTHLY_PAYMENT = { cancelledAt: null, eventPassId: null } satisfies Prisma.SubscriptionPaymentWhereInput;

/** De quoi savoir si un compte a déjà payé un abonnement. */
export const ANY_PAYMENT = { where: MONTHLY_PAYMENT, select: { id: true }, take: 1 } satisfies Prisma.Tenant$paymentsArgs;

const PAID: Prisma.TenantWhereInput = { payments: { some: MONTHLY_PAYMENT } };

/** Spec 065, R6 : le même état que `accountStateFor`, en filtre ; la colonne `accountState` attend la tâche horaire. */
export function whereState(state: AccountState, now: Date): Prisma.TenantWhereInput {
  const graceStart = new Date(now.getTime() - GRACE_DAYS * DAY_MS);
  switch (state) {
    case 'suspended':
      return { OR: [{ manuallySuspended: true }, { eventMode: true }, { paidUntil: { lt: graceStart } }] };
    case 'past_due':
      return { manuallySuspended: false, eventMode: false, paidUntil: { gte: graceStart, lt: now } };
    case 'active':
      return { manuallySuspended: false, eventMode: false, paidUntil: { gte: now }, ...PAID };
    case 'trial':
      return { manuallySuspended: false, eventMode: false, paidUntil: { gte: now }, NOT: PAID };
  }
}

/** Spec 065, R8 : un essai terminé sans paiement n'est pas un compte payant. */
export function wherePaying(now: Date): Prisma.TenantWhereInput {
  return { closedAt: null, erasedAt: null, AND: [PAID, { OR: [whereState('active', now), whereState('past_due', now)] }] };
}

export interface ReceiptView {
  id: string;
  number: string;
  listAmountMinor: number;
  discountMinor: number;
  amountMinor: number;
  method: PaymentMethod;
  reference: string | null;
  months: number;
  plan: PlanKey;
  planName: string;
  /** Spec 069 : reçu d'un pass, sans durée en mois. */
  isEventPass: boolean;
  periodStart: string;
  periodEnd: string;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
  tenantName: string;
}

export const RECEIPT_INCLUDE = { tenant: { select: { name: true } }, eventPass: { select: { name: true } } } satisfies Prisma.SubscriptionPaymentInclude;
type PaymentRow = Prisma.SubscriptionPaymentGetPayload<{ include: typeof RECEIPT_INCLUDE }>;

/** Spec 037, R4 : numéro réservé dans la transaction du paiement ; la ligne verrouillée sérialise les paiements simultanés. */
export async function nextReceiptNumber(tx: Tx, now: Date): Promise<string> {
  const year = now.getUTCFullYear();
  const [counter] = await tx.$queryRaw<{ last: number }[]>`
    INSERT INTO "ReceiptCounter" ("year", "last") VALUES (${year}, 1)
    ON CONFLICT ("year") DO UPDATE SET "last" = "ReceiptCounter"."last" + 1
    RETURNING "last"`;
  return `${year}-${String(counter.last).padStart(4, '0')}`;
}

export function toReceiptView(payment: PaymentRow, plans: PlanCatalog): ReceiptView {
  return {
    id: payment.id,
    number: payment.number,
    listAmountMinor: payment.listAmountMinor,
    discountMinor: payment.discountMinor,
    amountMinor: payment.amountMinor,
    method: payment.method,
    reference: payment.reference,
    months: payment.months,
    plan: payment.plan,
    planName: payment.eventPass ? `Pass ${payment.eventPass.name}` : plans[payment.plan].name,
    isEventPass: payment.eventPass !== null,
    periodStart: payment.periodStart.toISOString(),
    periodEnd: payment.periodEnd.toISOString(),
    createdAt: payment.createdAt.toISOString(),
    cancelledAt: payment.cancelledAt?.toISOString() ?? null,
    cancelReason: payment.cancelReason,
    tenantName: payment.tenant.name,
  };
}

export type ReferralBenefit = { status: 'available'; code: string; discountRateBps: number } | { status: 'under_review'; code: string };

/** Spec 059, R27 et R30 à R32 : ni l'influenceur, ni sa commission, ni le motif de vérification ne sortent d'ici. */
export function referralBenefit(referral: (Pick<Referral, 'status' | 'discountPaymentId' | 'discountRateBps'> & { code: { code: string } }) | null): ReferralBenefit | null {
  if (!referral || referral.discountRateBps === 0) return null;
  const { code } = referral.code;
  if (referral.status === 'under_review') return { status: 'under_review', code };
  return canDiscount(referral) ? { status: 'available', code, discountRateBps: referral.discountRateBps } : null;
}

@Injectable()
export class SubscriptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly catalog: PlanCatalogService,
  ) {}

  /**
   * Recalcule et enregistre l'état d'un compte (spec 035, R4). Retourne le nouvel état.
   * Chaque changement d'état est inscrit au journal du compte.
   */
  async refreshState(tx: Tx, tenantId: string, now = new Date(), reason = 'schedule'): Promise<AccountState> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { accountState: true, paidUntil: true, manuallySuspended: true, eventMode: true } });
    const paid = await tx.subscriptionPayment.count({ where: { tenantId, ...MONTHLY_PAYMENT } });
    const next = accountStateFor(tenant.paidUntil, now, paid > 0, tenant.manuallySuspended, tenant.eventMode);
    if (next !== tenant.accountState) {
      await tx.tenant.update({ where: { id: tenantId }, data: { accountState: next } });
      await this.audit.record(
        { action: 'subscription.state_changed', tenantId, entityType: 'Tenant', entityId: tenantId, metadata: { from: tenant.accountState, to: next, reason } },
        tx,
      );
    }
    return next;
  }

  /** Spec 035, R4 : passage automatique des comptes arrivés à échéance ; rejouable sans effet en double. */
  async sweep(now = new Date()): Promise<number> {
    const graceStart = new Date(now.getTime() - GRACE_DAYS * DAY_MS);
    const due = await this.prisma.tenant.findMany({
      where: {
        manuallySuspended: false,
        OR: [
          { accountState: { in: ['trial', 'active'] }, paidUntil: { lt: now } },
          { accountState: 'past_due', paidUntil: { lt: graceStart } },
        ],
      },
      select: { id: true },
      take: 500,
    });
    for (const tenant of due) await this.prisma.$transaction((tx) => this.refreshState(tx, tenant.id, now));
    return due.length;
  }

  /** Spec 034, R8 et spec 037, R6 : la page « Abonnement », réservée au propriétaire. */
  async overview(scope: Scope) {
    this.assertOwner(scope);
    const [tenant, establishments, tables, staff, payments] = await Promise.all([
      this.prisma.tenant.findUniqueOrThrow({ where: { id: scope.tenantId }, select: { name: true, plan: true, accountState: true, eventMode: true, paidUntil: true, referral: { include: { code: { select: { code: true } } } } } }),
      this.prisma.establishment.count({ where: { tenantId: scope.tenantId, archivedAt: null } }),
      this.prisma.diningTable.count({ where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, archivedAt: null } }),
      this.prisma.membership.count({ where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId, user: { status: 'active' } } }),
      this.prisma.subscriptionPayment.findMany({ where: { tenantId: scope.tenantId }, orderBy: { createdAt: 'desc' }, include: RECEIPT_INCLUDE }),
    ]);
    const plans = await this.catalog.all([tenant.plan]);
    const ordered = await this.catalog.ordered();
    const plan = plans[tenant.plan];
    return {
      tenantName: tenant.name,
      plan: tenant.plan,
      planName: plan.name,
      state: tenant.accountState,
      eventMode: tenant.eventMode,
      paidUntil: tenant.paidUntil.toISOString(),
      graceUntil: new Date(tenant.paidUntil.getTime() + GRACE_DAYS * DAY_MS).toISOString(),
      contact: TABILO_WHATSAPP,
      referralBenefit: referralBenefit(tenant.referral),
      usage: {
        establishments: { used: establishments, max: plan.limits.establishments },
        tables: { used: tables, max: plan.limits.tablesPerEstablishment },
        staff: { used: staff, max: plan.limits.staffPerEstablishment },
      },
      features: Object.entries(FEATURE_LABELS).map(([key, label]) => ({
        key,
        label,
        included: plan.features.includes(key as never),
        // La plus petite formule qui comprend le module (« Avec Pro »).
        availableIn: ordered.find((p) => p.features.includes(key as never))?.name ?? null,
      })),
      catalog: ordered.map((definition) => ({ ...definition, current: definition.key === tenant.plan })),
      payments: payments.map((payment) => toReceiptView(payment, plans)),
    };
  }

  /** Spec 037, R4 et R6 : un reçu du compte, imprimable. */
  async receipt(scope: Scope, id: string): Promise<ReceiptView> {
    this.assertOwner(scope);
    const payment = await this.prisma.subscriptionPayment.findFirst({ where: { id, tenantId: scope.tenantId }, include: RECEIPT_INCLUDE });
    if (!payment) throw notFound('RECEIPT_NOT_FOUND', 'Reçu introuvable.');
    return toReceiptView(payment, await this.catalog.all([payment.plan]));
  }

  private assertOwner(scope: Scope): void {
    if (scope.roleKey !== 'owner') throw forbidden('OWNER_ONLY', 'Seul le propriétaire consulte l’abonnement.');
  }
}

@ApiTags('Abonnement')
@ApiBearerAuth()
@Controller({ path: 'establishments/:establishmentId/subscription', version: '1' })
export class SubscriptionController {
  constructor(private readonly subscriptions: SubscriptionService) {}

  @Get()
  @AllowSuspended()
  @ApiOperation({ summary: 'Spec 034 et 037 : formule, consommation, échéance et paiements (propriétaire)' })
  overview(@CurrentScope() scope: Scope) {
    return this.subscriptions.overview(scope);
  }

  @Get('receipts/:id')
  @AllowSuspended()
  @ApiOperation({ summary: 'Spec 037 : un reçu de paiement (propriétaire)' })
  receipt(@CurrentScope() scope: Scope, @Param('id', ParseUUIDPipe) id: string) {
    return this.subscriptions.receipt(scope, id);
  }
}

@ApiTags('Formules')
@Public()
@Controller({ path: 'plans', version: '1' })
export class PublicPlansController {
  constructor(private readonly catalog: PlanCatalogService) {}

  @Get()
  @Throttle(rateLimit(60, 60_000))
  @ApiOperation({ summary: 'Spec 066, R5 : les formules montrées sur la page publique' })
  async list() {
    const plans = await this.catalog.ordered();
    return plans.map(({ name, monthlyPriceMinor, limits, features }) => ({
      name,
      monthlyPriceMinor,
      limits,
      features: features.map((feature) => FEATURE_LABELS[feature]),
    }));
  }
}

@Module({ controllers: [SubscriptionController, PublicPlansController], providers: [SubscriptionService], exports: [SubscriptionService] })
export class SubscriptionModule {}
