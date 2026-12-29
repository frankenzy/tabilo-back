import {
  Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Module, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PaymentMethod, Prisma, type SubscriptionPayment } from '@prisma/client';
import * as argon2 from 'argon2';
import { Transform } from 'class-transformer';
import { IsEmail, IsEnum, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { FastifyReply, FastifyRequest } from 'fastify';
// Types de `request.cookies` et `reply.setCookie` (plugin enregistré dans app.setup.ts).
import type {} from '@fastify/cookie';
import { APP_ENV, AppEnv } from '../../commons/config/env';
import { ERASE_DELAY_DEFAULT_DAYS, ERASE_DELAY_MAX_DAYS } from '../../commons/constants/legal';
import { PLAN_KEY_PATTERN, type PlanKey } from '../../commons/constants/plans';
import { Public } from '../../commons/decorators';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import { PlanCatalogService } from '../../commons/services/plan-catalog.service';
import { hashToken, randomToken } from '../../commons/utils/crypto';
import { conflict, notFound, unauthorized, unprocessable } from '../../commons/utils/errors';
import { addMonths } from '../../commons/utils/months';
import { rateLimit } from '../../commons/utils/rate-limit';
import { hashPassword } from '../auth/auth.service';
import { canDiscount, ReferralsModule, ReferralsService } from '../referrals/referrals';
import { EventPassesModule, EventPassesService } from '../event-passes/event-passes';
import { accountStateFor, ANY_PAYMENT, MONTHLY_PAYMENT, nextReceiptNumber, RECEIPT_INCLUDE, SubscriptionModule, SubscriptionService, toReceiptView, whereState } from '../subscription/subscription';
import { limitUsage, PlatformDashboardService } from './platform-dashboard';
import { PlatformEventPassesController, PlatformEventPassesService } from './platform-event-passes';
import { PlatformFinanceController, PlatformFinanceService } from './platform-finance';
import { adminOf, PLATFORM_COOKIE, PlatformGuard } from './platform-guard';
import { PlatformReferralsController, PlatformReferralsService } from './platform-referrals';
import { CreatePlanDto, PlanReasonDto, PlanValuesDto, PlatformPlansService, UpdatePlanDto } from './platform-plans';

/** Spec 036, R7 : session de 8 heures, cookie HttpOnly limité aux routes de la plateforme. */
const COOKIE_PATH = '/api/v1/platform';
const SESSION_HOURS = 8;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const RESET_HOURS = 24;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class PlatformLoginDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value)) @IsEmail()
  email: string;

  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128)
  password: string;
}

export class ChangePlanDto {
  @ApiProperty({ description: 'Clé de la formule (spec 053)' }) @IsString() @Matches(PLAN_KEY_PATTERN, { message: 'Formule inconnue.' })
  plan: PlanKey;
}

export class ExtendDto {
  @ApiProperty({ minimum: 1, maximum: 90 }) @IsInt() @Min(1) @Max(90)
  days: number;

  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MaxLength(200)
  reason?: string;
}

export class ReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3) @MaxLength(200)
  reason: string;
}

export class RecordPaymentDto {
  @ApiProperty({ description: 'Prix normal en F CFA, entier ; la réduction de parrainage en est déduite (spec 059)' }) @IsInt() @Min(1) @Max(100_000_000)
  listAmountMinor: number;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod)
  method: PaymentMethod;

  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MaxLength(80)
  reference?: string;

  @ApiProperty({ enum: [1, 3, 6, 12] }) @IsIn([1, 3, 6, 12])
  months: number;

  @ApiProperty({ description: 'Clé de la formule (spec 053)' }) @IsString() @Matches(PLAN_KEY_PATTERN, { message: 'Formule inconnue.' })
  plan: PlanKey;
}

/** Spec 041, R4 : fermer un compte — nom recopié pour confirmer, motif, délai avant effacement. */
export class CloseTenantDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80)
  confirmName: string;

  @ApiProperty() @Transform(trim) @IsString() @MinLength(3) @MaxLength(200)
  reason: string;

  @ApiPropertyOptional({ minimum: 1, maximum: ERASE_DELAY_MAX_DAYS, default: ERASE_DELAY_DEFAULT_DAYS }) @IsOptional() @IsInt() @Min(1) @Max(ERASE_DELAY_MAX_DAYS)
  days?: number;
}

export class ListTenantsQuery {
  @ApiPropertyOptional({ enum: ['trial', 'active', 'past_due', 'suspended'] })
  @IsOptional() @IsIn(['trial', 'active', 'past_due', 'suspended'])
  state?: 'trial' | 'active' | 'past_due' | 'suspended';

  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MaxLength(80)
  q?: string;
}

const IS_OWNER = { memberships: { some: { role: { key: 'owner', tenantId: null } } } } satisfies Prisma.UserWhereInput;
const PHONE_MIN_DIGITS = 6;

/** Spec 065, R10 : nom du compte, propriétaire (nom, e-mail, téléphone) ou numéro de reçu. */
function whereMatches(q: string): Prisma.TenantWhereInput {
  const contains = (value: string) => ({ contains: value.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const });
  const digits = q.replace(/\D/g, '').replace(/^(00)?225(?=\d{10}$)/, '');
  const isPhone = /^[+\d\s().-]+$/.test(q) && digits.length >= PHONE_MIN_DIGITS;
  const owner: Prisma.UserWhereInput[] = [
    { email: contains(q) },
    { AND: q.split(/\s+/).map((word) => ({ OR: [{ firstName: contains(word) }, { lastName: contains(word) }] })) },
    ...(isPhone ? [{ phone: { contains: digits } }] : []),
  ];
  return { OR: [{ name: contains(q) }, { payments: { some: { number: contains(q) } } }, { users: { some: { ...IS_OWNER, OR: owner } } }] };
}

type DatedPayment = Pick<SubscriptionPayment, 'createdAt' | 'cancelledAt' | 'eventPassId'>;
const hasLaterPayment = (payment: DatedPayment, all: DatedPayment[]) => all.some((other) => !other.cancelledAt && !other.eventPassId && other.createdAt > payment.createdAt);

/** Spec 037, R5 : dernier paiement, l'échéance revient à sa valeur d'avant ; sinon, on retire la durée payée. */
function dueWithout(payment: Pick<SubscriptionPayment, 'previousPaidUntil' | 'months'>, hasLater: boolean, paidUntil: Date): Date {
  return hasLater ? addMonths(paidUntil, -payment.months) : payment.previousPaidUntil;
}

@Injectable()
export class PlatformService {
  // Mêmes paramètres que les vrais comptes : le temps de réponse ne révèle pas si l'adresse existe.
  private readonly dummyHash = hashPassword(randomToken());

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly subscriptions: SubscriptionService,
    private readonly catalog: PlanCatalogService,
    private readonly referrals: ReferralsService,
    private readonly events: EventPassesService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** R7 : mot de passe, verrouillage après 5 échecs, session de 8 heures. */
  async login(dto: PlatformLoginDto): Promise<{ token: string; expiresAt: Date; admin: { id: string; name: string; email: string } }> {
    const admin = await this.prisma.platformAdmin.findUnique({ where: { email: dto.email } });
    const invalid = () => unauthorized('INVALID_CREDENTIALS', 'E-mail ou mot de passe incorrect.');
    // Spec 052, R6 : un compte désactivé se comporte comme une adresse inconnue.
    if (!admin || admin.disabledAt) {
      await argon2.verify(await this.dummyHash, dto.password);
      throw invalid();
    }
    // Une tentative est réservée avant le hachage : des requêtes simultanées ne dépassent pas les 5 essais.
    const [attempt] = await this.prisma.$queryRaw<{ failedLoginCount: number }[]>`
      UPDATE "PlatformAdmin" SET "failedLoginCount" = "failedLoginCount" + 1
      WHERE id = ${admin.id}::uuid AND ("lockedUntil" IS NULL OR "lockedUntil" <= now()) AND "failedLoginCount" < ${MAX_FAILED}
      RETURNING "failedLoginCount"`;
    if (!attempt) {
      await argon2.verify(await this.dummyHash, dto.password);
      await this.prisma.platformAuditLog.create({ data: { adminId: admin.id, action: 'platform.login_locked' } });
      throw unauthorized('ACCOUNT_LOCKED', `Trop de tentatives. Réessayez dans ${LOCK_MINUTES} minutes.`);
    }
    if (!(await argon2.verify(admin.passwordHash, dto.password))) {
      const lock = attempt.failedLoginCount >= MAX_FAILED;
      if (lock) {
        await this.prisma.platformAdmin.update({
          where: { id: admin.id },
          data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) },
        });
      }
      await this.prisma.platformAuditLog.create({ data: { adminId: admin.id, action: lock ? 'platform.account_locked' : 'platform.login_failed' } });
      throw invalid();
    }
    const token = randomToken(48);
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3_600_000);
    await this.prisma.$transaction([
      this.prisma.platformAdmin.update({ where: { id: admin.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() } }),
      this.prisma.platformSession.create({ data: { adminId: admin.id, tokenHash: hashToken(token), expiresAt } }),
      this.prisma.platformAuditLog.create({ data: { adminId: admin.id, action: 'platform.login' } }),
    ]);
    return { token, expiresAt, admin: { id: admin.id, name: admin.name, email: admin.email } };
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.prisma.platformSession.updateMany({ where: { tokenHash: hashToken(token), revokedAt: null }, data: { revokedAt: new Date() } });
  }

  /** R3 : des chiffres agrégés seulement, jamais de commande, de carte ni de client. */
  listTenants(query: ListTenantsQuery, now = new Date()) {
    return this.summaries({ AND: [query.state ? whereState(query.state, now) : {}, query.q ? whereMatches(query.q) : {}] }, now);
  }

  private async summaries(where: Prisma.TenantWhereInput, now = new Date()) {
    const found = await this.prisma.tenant.findMany({
      where,
      orderBy: { paidUntil: 'asc' },
      take: 500,
      select: {
        id: true, name: true, plan: true, paidUntil: true, manuallySuspended: true, eventMode: true, createdAt: true,
        closedAt: true, deleteAfter: true, erasedAt: true, payments: ANY_PAYMENT,
      },
    });
    const tenants = found.map(({ payments, ...tenant }) => ({
      ...tenant,
      accountState: accountStateFor(tenant.paidUntil, now, payments.length > 0, tenant.manuallySuspended, tenant.eventMode),
    }));
    const ids = tenants.map((tenant) => tenant.id);
    if (ids.length === 0) return [];
    const plans = await this.catalog.all(tenants.map((tenant) => tenant.plan));
    const since = new Date(Date.now() - 30 * 86_400_000);
    const stats = await this.prisma.$queryRaw<{ tenantId: string; establishments: number; tables: number; orders: number; lastActivity: Date | null }[]>`
      SELECT t.id AS "tenantId",
        (SELECT count(*)::int FROM "Establishment" e WHERE e."tenantId" = t.id AND e."archivedAt" IS NULL) AS establishments,
        (SELECT count(*)::int FROM "DiningTable" d WHERE d."tenantId" = t.id AND d."archivedAt" IS NULL) AS tables,
        (SELECT count(*)::int FROM "ServiceRequest" r WHERE r."tenantId" = t.id AND r."totalMinor" IS NOT NULL AND r."createdAt" >= ${since}) AS orders,
        (SELECT max(r."createdAt") FROM "ServiceRequest" r WHERE r."tenantId" = t.id) AS "lastActivity"
      FROM "Tenant" t WHERE t.id = ANY(${ids}::uuid[])`;
    const byId = new Map(stats.map((row) => [row.tenantId, row]));
    return tenants.map((tenant) => {
      const row = byId.get(tenant.id);
      return {
        ...tenant,
        planName: plans[tenant.plan].name,
        paidUntil: tenant.paidUntil.toISOString(),
        createdAt: tenant.createdAt.toISOString(),
        closedAt: tenant.closedAt?.toISOString() ?? null,
        deleteAfter: tenant.deleteAfter?.toISOString() ?? null,
        erasedAt: tenant.erasedAt?.toISOString() ?? null,
        establishments: row?.establishments ?? 0,
        tables: row?.tables ?? 0,
        orders30d: row?.orders ?? 0,
        lastActivity: row?.lastActivity?.toISOString() ?? null,
      };
    });
  }

  async getTenant(id: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
      select: {
        paidUntil: true,
        establishments: { where: { archivedAt: null }, select: { id: true, name: true, phone: true, address: true } },
        payments: { orderBy: { createdAt: 'desc' }, include: RECEIPT_INCLUDE },
        referral: { select: { status: true, discountRateBps: true, discountPaymentId: true, code: { select: { code: true } }, influencer: { select: { displayName: true } } } },
      },
    });
    if (!tenant) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
    const [owners, log, [summary], plans, usage] = await Promise.all([
      this.prisma.user.findMany({
        where: { tenantId: id, ...IS_OWNER },
        select: { id: true, firstName: true, lastName: true, email: true, phone: true, status: true },
      }),
      this.prisma.platformAuditLog.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'desc' }, take: 50 }),
      this.summaries({ id }),
      this.catalog.all(tenant.payments.map((payment) => payment.plan)),
      limitUsage(this.prisma, { tenantId: id }),
    ]);
    const admins = new Map(
      (await this.prisma.platformAdmin.findMany({ where: { id: { in: [...new Set(log.map((entry) => entry.adminId))] } }, select: { id: true, name: true } })).map(
        (admin) => [admin.id, admin.name],
      ),
    );
    return {
      ...summary,
      establishmentsList: tenant.establishments,
      owners,
      usage: usage.get(id) ?? null,
      payments: tenant.payments.map((payment) => ({
        ...toReceiptView(payment, plans),
        paidUntilIfCancelled: payment.cancelledAt || payment.eventPassId ? null : dueWithout(payment, hasLaterPayment(payment, tenant.payments), tenant.paidUntil).toISOString(),
      })),
      referral: tenant.referral && {
        code: tenant.referral.code.code,
        influencerName: tenant.referral.influencer.displayName,
        status: tenant.referral.status,
        nextDiscountRateBps: canDiscount(tenant.referral) ? tenant.referral.discountRateBps : 0,
      },
      log: log.map((entry) => ({ ...entry, adminName: admins.get(entry.adminId) ?? null, createdAt: entry.createdAt.toISOString() })),
    };
  }

  /** R4 : changer la formule (spec 034). */
  async changePlan(adminId: string, tenantId: string, plan: PlanKey) {
    await this.catalog.get(plan);
    return this.change(adminId, tenantId, 'plan_changed', undefined, async (tx, before) => {
      if (before.plan === plan) throw conflict('SAME_PLAN', 'Le compte a déjà cette formule.');
      await tx.tenant.update({ where: { id: tenantId }, data: { plan } });
    });
  }

  /** R4 : prolonger l'essai ou l'échéance de 1 à 90 jours, à partir d'aujourd'hui si elle est passée. */
  /** Spec 070, R3 : prolonger lève aussi la limite de commandes de l'essai. */
  async extend(adminId: string, tenantId: string, days: number, reason?: string) {
    return this.change(adminId, tenantId, 'extended', reason, async (tx, before) => {
      if (before.eventMode) throw conflict('EVENT_MODE', 'Ce compte est en mode événement : confirmez un pass ou enregistrez un paiement d’abonnement.');
      const base = Math.max(before.paidUntil.getTime(), Date.now());
      await tx.tenant.update({ where: { id: tenantId }, data: { paidUntil: new Date(base + days * 86_400_000), trialOrderLimit: null } });
    });
  }

  /** R4 : suspendre avec un motif ; la tâche quotidienne ne lève pas cette suspension. */
  async suspend(adminId: string, tenantId: string, reason: string) {
    return this.change(adminId, tenantId, 'suspended', reason, async (tx, before) => {
      if (before.manuallySuspended) throw conflict('ALREADY_SUSPENDED', 'Le compte est déjà suspendu.');
      await tx.tenant.update({ where: { id: tenantId }, data: { manuallySuspended: true } });
    });
  }

  /** R4 : réactiver ; l'état suit ensuite l'échéance (une échéance dépassée se prolonge ou se paie). */
  async reactivate(adminId: string, tenantId: string, reason: string) {
    return this.change(adminId, tenantId, 'reactivated', reason, async (tx, before) => {
      if (!before.manuallySuspended && before.accountState !== 'suspended') throw conflict('NOT_SUSPENDED', "Le compte n'est pas suspendu.");
      await tx.tenant.update({ where: { id: tenantId }, data: { manuallySuspended: false } });
    });
  }

  /**
   * Spec 041, R4 : fermer un compte à la demande du client. Plus personne ne s'y connecte, les QR sont indisponibles ;
   * il sera effacé à la fin du délai (7 jours par défaut).
   */
  async close(adminId: string, tenantId: string, dto: CloseTenantDto) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, closedAt: true, erasedAt: true } });
    if (!tenant) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
    if (tenant.closedAt || tenant.erasedAt) throw conflict('ALREADY_CLOSED', 'Ce compte est déjà fermé.');
    if (dto.confirmName.trim().toLowerCase() !== tenant.name.trim().toLowerCase()) {
      throw unprocessable('CONFIRM_NAME_MISMATCH', 'Recopiez exactement le nom du compte pour confirmer.');
    }
    const days = dto.days ?? ERASE_DELAY_DEFAULT_DAYS;
    return this.change(adminId, tenantId, 'closed', dto.reason, async (tx) => {
      const now = new Date();
      await tx.tenant.update({
        where: { id: tenantId },
        data: { status: 'suspended', closedAt: now, closeReason: dto.reason, deleteAfter: new Date(now.getTime() + days * 86_400_000) },
      });
      await tx.refreshSession.updateMany({ where: { user: { tenantId }, revokedAt: null }, data: { revokedAt: now } });
    });
  }

  /** Spec 041, R5 : rétablir un compte fermé, avant son effacement. */
  async restore(adminId: string, tenantId: string, reason: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { closedAt: true, erasedAt: true } });
    if (!tenant) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
    if (tenant.erasedAt) throw conflict('ALREADY_ERASED', 'Ce compte est déjà effacé.');
    if (!tenant.closedAt) throw conflict('NOT_CLOSED', "Ce compte n'est pas fermé.");
    return this.change(adminId, tenantId, 'restored', reason, async (tx) => {
      await tx.tenant.update({ where: { id: tenantId }, data: { status: 'active', closedAt: null, closeReason: null, deleteAfter: null } });
    });
  }

  /**
   * R5 : lien de réinitialisation du mot de passe du propriétaire — à usage unique, 24 heures, affiché une seule fois.
   * Le jeton n'est conservé qu'haché.
   */
  async resetLink(adminId: string, tenantId: string, userId: string) {
    const owner = await this.prisma.user.findFirst({
      where: { id: userId, tenantId, memberships: { some: { role: { key: 'owner', tenantId: null } } } },
      select: { id: true, email: true },
    });
    if (!owner) throw notFound('OWNER_NOT_FOUND', 'Propriétaire introuvable.');
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + RESET_HOURS * 3_600_000);
    await this.prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.updateMany({ where: { userId: owner.id, usedAt: null }, data: { usedAt: new Date() } });
      await tx.passwordResetToken.create({ data: { userId: owner.id, tokenHash: hashToken(token), expiresAt, createdById: adminId } });
      await this.log(tx, adminId, tenantId, 'reset_link_created', undefined, null, { userId: owner.id });
    });
    return { url: `${this.env.publicWebUrl}/reinitialiser?jeton=${token}`, expiresAt: expiresAt.toISOString(), email: owner.email };
  }

  /** Spec 037, R1 à R4 : un paiement prolonge l'échéance et crée un reçu numéroté sans trou. */
  async recordPayment(adminId: string, tenantId: string, dto: RecordPaymentDto) {
    await this.catalog.get(dto.plan);
    const payment = await this.prisma.$transaction(async (tx) => {
      const [tenant] = await tx.$queryRaw<{ paidUntil: Date; plan: PlanKey; accountState: string }[]>`
        SELECT "paidUntil", plan::text AS plan, "accountState"::text AS "accountState" FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;
      if (!tenant) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
      const now = new Date();
      const start = tenant.paidUntil > now ? tenant.paidUntil : now;
      const end = addMonths(start, dto.months);
      const number = await nextReceiptNumber(tx, now);
      const discountMinor = await this.referrals.discountFor(tx, tenantId, dto.listAmountMinor);
      const created = await tx.subscriptionPayment.create({
        data: {
          tenantId,
          number,
          listAmountMinor: dto.listAmountMinor,
          discountMinor,
          amountMinor: dto.listAmountMinor - discountMinor,
          method: dto.method,
          reference: dto.reference || null,
          months: dto.months,
          plan: dto.plan,
          periodStart: start,
          periodEnd: end,
          previousPaidUntil: tenant.paidUntil,
          createdById: adminId,
        },
        include: RECEIPT_INCLUDE,
      });
      await this.referrals.onPaymentRecorded(tx, created);
      // R2 et R3 : nouvelle échéance, formule payée, compte actif (une suspension de l'éditeur est levée par le paiement).
      await this.events.endForMonthlyPlan(tx, tenantId, now);
      await tx.tenant.update({ where: { id: tenantId }, data: { paidUntil: end, plan: dto.plan, manuallySuspended: false, eventMode: false } });
      await this.subscriptions.refreshState(tx, tenantId, now, 'payment');
      await this.log(tx, adminId, tenantId, 'payment_recorded', undefined, { paidUntil: tenant.paidUntil, plan: tenant.plan }, {
        number: created.number, amountMinor: created.amountMinor, discountMinor, method: created.method, months: created.months, paidUntil: end, plan: dto.plan,
      });
      return created;
    });
    return toReceiptView(payment, await this.catalog.all([payment.plan]));
  }

  /** Spec 037, R5 : annuler un paiement saisi par erreur ; le reçu garde son numéro, l'échéance est recalculée. */
  async cancelPayment(adminId: string, paymentId: string, reason: string) {
    const payment = await this.prisma.$transaction(async (tx) => {
      const current = await tx.subscriptionPayment.findUnique({ where: { id: paymentId } });
      if (!current) throw notFound('PAYMENT_NOT_FOUND', 'Paiement introuvable.');
      if (current.cancelledAt) throw conflict('ALREADY_CANCELLED', 'Ce paiement est déjà annulé.');
      if (current.eventPassId) throw conflict('EVENT_PAYMENT', 'Ce reçu est celui d’un pass : annulez le pass depuis la page « Événements ».');
      const [tenant] = await tx.$queryRaw<{ paidUntil: Date }[]>`SELECT "paidUntil" FROM "Tenant" WHERE id = ${current.tenantId}::uuid FOR UPDATE`;
      const later = await tx.subscriptionPayment.count({ where: { tenantId: current.tenantId, ...MONTHLY_PAYMENT, createdAt: { gt: current.createdAt } } });
      const paidUntil = dueWithout(current, later > 0, tenant.paidUntil);
      const cancelled = await tx.subscriptionPayment.update({
        where: { id: paymentId },
        data: { cancelledAt: new Date(), cancelReason: reason },
        include: RECEIPT_INCLUDE,
      });
      await this.referrals.onPaymentCancelled(tx, cancelled);
      await tx.tenant.update({ where: { id: current.tenantId }, data: { paidUntil } });
      await this.subscriptions.refreshState(tx, current.tenantId, new Date(), 'payment_cancelled');
      await this.log(tx, adminId, current.tenantId, 'payment_cancelled', reason, { paidUntil: tenant.paidUntil }, { number: current.number, paidUntil });
      return cancelled;
    });
    return toReceiptView(payment, await this.catalog.all([payment.plan]));
  }

  private async change(
    adminId: string,
    tenantId: string,
    action: string,
    reason: string | undefined,
    work: (tx: Tx, before: { plan: PlanKey; paidUntil: Date; accountState: string; manuallySuspended: boolean; eventMode: boolean }) => Promise<void>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, paidUntil: true, accountState: true, manuallySuspended: true, eventMode: true } });
      if (!before) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
      before.accountState = await this.subscriptions.refreshState(tx, tenantId);
      await work(tx, before);
      const state = await this.subscriptions.refreshState(tx, tenantId, new Date(), `platform.${action}`);
      const after = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { plan: true, paidUntil: true, manuallySuspended: true } });
      await this.log(tx, adminId, tenantId, action, reason, before, { ...after, accountState: state });
    });
    return this.getTenant(tenantId);
  }

  /**
   * R6 : journal plateforme (auteur, compte, action, motif, avant, après), et journal du compte client,
   * sans le nom de l'administrateur.
   */
  private async log(tx: Tx, adminId: string, tenantId: string, action: string, reason: string | undefined, before: unknown, after: unknown) {
    const json = (value: unknown) => (value === null || value === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue));
    await tx.platformAuditLog.create({ data: { adminId, tenantId, action: `platform.${action}`, reason: reason ?? null, before: json(before), after: json(after) } });
    await this.audit.record(
      { action: `platform.${action}`, tenantId, entityType: 'Tenant', entityId: tenantId, metadata: { reason: reason ?? null } },
      tx,
    );
  }
}

@ApiTags('Plateforme')
@Public()
@Controller({ path: 'platform', version: '1' })
export class PlatformAuthController {
  constructor(
    private readonly platform: PlatformService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  @Post('auth/login')
  @HttpCode(200)
  @Throttle(rateLimit(10, 900_000))
  @ApiOperation({ summary: 'Spec 036 : connexion à la console (cookie HttpOnly, 8 heures)' })
  async login(@Body() dto: PlatformLoginDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const { token, expiresAt, admin } = await this.platform.login(dto);
    void reply.setCookie(PLATFORM_COOKIE, token, { httpOnly: true, secure: this.env.cookieSecure, sameSite: 'strict', path: COOKIE_PATH, expires: expiresAt });
    return { admin, expiresAt: expiresAt.toISOString() };
  }

  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.platform.logout((req.cookies as Record<string, string | undefined>)[PLATFORM_COOKIE]);
    void reply.clearCookie(PLATFORM_COOKIE, { path: COOKIE_PATH });
  }
}

@ApiTags('Plateforme')
@Public()
@UseGuards(PlatformGuard)
@Controller({ path: 'platform', version: '1' })
export class PlatformController {
  constructor(
    private readonly platform: PlatformService,
    private readonly dashboards: PlatformDashboardService,
    private readonly plans: PlatformPlansService,
  ) {}

  @Get('me')
  me(@Req() req: FastifyRequest) {
    return adminOf(req);
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Spec 050 : revenus, santé des comptes, à traiter, usage' })
  dashboard() {
    return this.dashboards.dashboard();
  }

  @Get('plans')
  @ApiOperation({ summary: 'Spec 051 : les formules, leurs comptes et leur revenu' })
  listPlans() {
    return this.plans.list();
  }

  @Post('plans/:key/preview')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 051, R8 : effet d’une modification, sans l’enregistrer' })
  previewPlan(@Param('key') key: string, @Body() dto: PlanValuesDto) {
    return this.plans.preview(key, dto);
  }

  @Put('plans/:key')
  @ApiOperation({ summary: 'Spec 051 : modifier une formule (motif et version obligatoires)' })
  updatePlan(@Req() req: FastifyRequest, @Param('key') key: string, @Body() dto: UpdatePlanDto) {
    return this.plans.update(adminOf(req).id, key, dto);
  }

  @Post('plans')
  @ApiOperation({ summary: 'Spec 053 : créer un forfait (motif obligatoire, clé tirée du nom)' })
  createPlan(@Req() req: FastifyRequest, @Body() dto: CreatePlanDto) {
    return this.plans.create(adminOf(req).id, dto);
  }

  @Delete('plans/:key')
  @ApiOperation({ summary: 'Spec 053, R7 : supprimer un forfait sans compte ni paiement' })
  deletePlan(@Req() req: FastifyRequest, @Param('key') key: string, @Body() dto: PlanReasonDto) {
    return this.plans.remove(adminOf(req).id, key, dto.reason);
  }

  @Post('plans/:key/trial')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 053, R12 : choisir la formule d’essai des prochaines inscriptions' })
  makeTrialPlan(@Req() req: FastifyRequest, @Param('key') key: string, @Body() dto: PlanReasonDto) {
    return this.plans.makeTrial(adminOf(req).id, key, dto.reason);
  }

  @Get('tenants')
  @ApiOperation({ summary: 'Spec 036, P1 : comptes clients, état et activité' })
  list(@Query() query: ListTenantsQuery) {
    return this.platform.listTenants(query);
  }

  @Get('tenants/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.platform.getTenant(id);
  }

  @Post('tenants/:id/plan')
  @HttpCode(200)
  changePlan(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangePlanDto) {
    return this.platform.changePlan(adminOf(req).id, id, dto.plan);
  }

  @Post('tenants/:id/extend')
  @HttpCode(200)
  extend(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ExtendDto) {
    return this.platform.extend(adminOf(req).id, id, dto.days, dto.reason);
  }

  @Post('tenants/:id/suspend')
  @HttpCode(200)
  suspend(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.platform.suspend(adminOf(req).id, id, dto.reason);
  }

  @Post('tenants/:id/reactivate')
  @HttpCode(200)
  reactivate(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.platform.reactivate(adminOf(req).id, id, dto.reason);
  }

  @Post('tenants/:id/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 041, R4 : fermer un compte, effacé à la fin du délai' })
  close(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseTenantDto) {
    return this.platform.close(adminOf(req).id, id, dto);
  }

  @Post('tenants/:id/restore')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 041, R5 : rétablir un compte fermé' })
  restore(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.platform.restore(adminOf(req).id, id, dto.reason);
  }

  @Post('tenants/:id/owners/:userId/reset-link')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 036, R5 : lien de réinitialisation du mot de passe, affiché une seule fois' })
  resetLink(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.platform.resetLink(adminOf(req).id, id, userId);
  }

  @Post('tenants/:id/payments')
  @HttpCode(201)
  @ApiOperation({ summary: 'Spec 037 : enregistrer un paiement d’abonnement' })
  recordPayment(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordPaymentDto) {
    return this.platform.recordPayment(adminOf(req).id, id, dto);
  }

  @Post('payments/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 037, R5 : annuler un paiement saisi par erreur' })
  cancelPayment(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.platform.cancelPayment(adminOf(req).id, id, dto.reason);
  }
}

@Module({
  imports: [SubscriptionModule, ReferralsModule, EventPassesModule],
  controllers: [PlatformAuthController, PlatformController, PlatformFinanceController, PlatformReferralsController, PlatformEventPassesController],
  providers: [PlatformService, PlatformGuard, PlatformDashboardService, PlatformPlansService, PlatformFinanceService, PlatformReferralsService, PlatformEventPassesService],
})
export class PlatformModule {}

export { createPlatformAdmin, PLATFORM_PASSWORD_MIN, setPlatformOwner } from './platform-admin';
export { PLATFORM_COOKIE } from './platform-guard';
