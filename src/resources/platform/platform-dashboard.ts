import { Injectable } from '@nestjs/common';
import type { AccountState, PaymentMethod } from '@prisma/client';
import { GRACE_DAYS, type PlanCatalog, type PlanDefinition, type PlanKey } from '../../commons/constants/plans';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { byPrice, PlanCatalogService } from '../../commons/services/plan-catalog.service';
import { accountStateFor, ANY_PAYMENT } from '../subscription/subscription';

const DAY_MS = 86_400_000;
/** Spec 050, Q2 : seuils retenus par le porteur. */
const DUE_SOON_DAYS = 7;
const INACTIVE_DAYS = 14;
const NEAR_LIMIT_RATIO = 0.8;
const CONVERSION_WINDOW_DAYS = 90;

export type TodoReason = 'past_due' | 'trial_expired' | 'trial_ending' | 'renewal_due' | 'inactive' | 'near_limit';
const TODO_ORDER: TodoReason[] = ['past_due', 'trial_expired', 'trial_ending', 'renewal_due', 'inactive', 'near_limit'];
/** Spec 065, R8 : payés et non suspendus. */
const PAYING_STATES: AccountState[] = ['active', 'past_due'];

export interface TodoItem {
  tenantId: string;
  name: string;
  reason: TodoReason;
  /** past_due, trial_expired : jours de retard ; trial_ending, renewal_due : jours restants ; inactive : jours sans commande. */
  days: number;
  /** past_due, trial_expired : jours restants avant la suspension automatique (spec 035). */
  daysBeforeSuspension?: number;
  limit?: { kind: 'establishments' | 'tables' | 'staff'; used: number; max: number };
  /** Spec 065, R5 : prix mensuel attendu, pour les motifs qui appellent un paiement. */
  expectedMinor?: number;
  phone: string | null;
}

/** Usage des limites : établissements, et le plus fourni des établissements en tables et en équipe. */
export interface LimitUsage {
  establishments: number;
  maxTables: number;
  maxStaff: number;
}

interface TenantStats extends LimitUsage {
  tenantId: string;
  orders30d: number;
  lastActivity: Date | null;
  phone: string | null;
}

const monthKey = (date: Date) => date.toISOString().slice(0, 7);
const startOfMonth = (date: Date, offset = 0) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
const wholeDays = (ms: number) => Math.floor(ms / DAY_MS);
/** Abidjan est à l'heure UTC : le jour calendaire se lit sans fuseau, comme sur la fiche du compte. */
const calendarDays = (from: Date, to: Date) => wholeDays(to.getTime()) - wholeDays(from.getTime());

/**
 * Spec 050 : tableau de bord de la console. Tout se calcule à la lecture, en UTC (fuseau d'Abidjan, R1).
 * Seuls des totaux, des identifiants et des noms de comptes sortent d'ici (spec 036, R3).
 */
@Injectable()
export class PlatformDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
  ) {}

  async dashboard(now = new Date()) {
    const monthStart = startOfMonth(now);
    const rows = await this.prisma.tenant.findMany({
      where: { closedAt: null, erasedAt: null },
      select: { id: true, name: true, plan: true, paidUntil: true, createdAt: true, manuallySuspended: true, eventMode: true, payments: ANY_PAYMENT },
    });
    const tenants = rows.map(({ payments, manuallySuspended, eventMode, ...tenant }) => {
      const hasPaid = payments.length > 0;
      return { ...tenant, hasPaid, state: accountStateFor(tenant.paidUntil, now, hasPaid, manuallySuspended, eventMode) };
    });
    const [plans, revenue, lostThisMonth, conversion, stats, usage, recentActivity, payoutsToApprove, eventPassesToConfirm] = await Promise.all([
      this.catalog.all(tenants.map((tenant) => tenant.plan)),
      this.revenue(now),
      this.lostSince(monthStart),
      this.conversion(now),
      this.statsByTenant(now),
      this.usage(now),
      this.recentActivity(),
      this.payoutsToApprove(),
      this.prisma.eventPass.count({ where: { confirmedAt: null, cancelledAt: null } }),
    ]);

    const byState: Record<AccountState, number> = { trial: 0, active: 0, past_due: 0, suspended: 0 };
    const byPlan = new Map<PlanKey, number>();
    const paying = tenants.filter((tenant) => tenant.hasPaid && PAYING_STATES.includes(tenant.state));
    const mrrMinor = paying.reduce((sum, tenant) => sum + plans[tenant.plan].monthlyPriceMinor, 0);
    for (const tenant of tenants) {
      byState[tenant.state] += 1;
      byPlan.set(tenant.plan, (byPlan.get(tenant.plan) ?? 0) + 1);
    }

    return {
      generatedAt: now.toISOString(),
      revenue: { mrrMinor, ...revenue },
      accounts: {
        byState,
        paying: paying.length,
        payingLate: paying.filter((tenant) => tenant.state === 'past_due').length,
        byPlan: byPrice(Object.values(plans)).map((plan) => ({ plan: plan.key, name: plan.name, count: byPlan.get(plan.key) ?? 0 })),
        newThisMonth: tenants.filter((tenant) => tenant.createdAt >= monthStart).length,
        lostThisMonth,
        conversion,
      },
      todo: this.todo(tenants, stats, plans, now),
      payoutsToApprove,
      eventPassesToConfirm,
      usage,
      recentActivity,
    };
  }

  /** R3 : paiements non annulés ; le mois précédent est comparé du 1er au même instant du mois. */
  private async revenue(now: Date) {
    const monthStart = startOfMonth(now);
    const previousStart = startOfMonth(now, -1);
    const previousSameDay = new Date(Math.min(previousStart.getTime() + (now.getTime() - monthStart.getTime()), monthStart.getTime()));
    const yearStart = startOfMonth(now, -11);
    const payments = await this.prisma.subscriptionPayment.findMany({
      where: { cancelledAt: null, createdAt: { gte: yearStart, lte: now } },
      select: { amountMinor: true, method: true, createdAt: true },
    });

    const months = Array.from({ length: 12 }, (_, index) => ({ month: monthKey(startOfMonth(now, index - 11)), amountMinor: 0 }));
    const byMonth = new Map(months.map((row) => [row.month, row]));
    const byMethod = new Map<PaymentMethod, number>();
    let previousMonthToDateMinor = 0;
    for (const payment of payments) {
      byMonth.get(monthKey(payment.createdAt))!.amountMinor += payment.amountMinor;
      if (payment.createdAt >= monthStart) byMethod.set(payment.method, (byMethod.get(payment.method) ?? 0) + payment.amountMinor);
      if (payment.createdAt >= previousStart && payment.createdAt < previousSameDay) previousMonthToDateMinor += payment.amountMinor;
    }
    return {
      monthToDateMinor: months[11].amountMinor,
      previousMonthToDateMinor,
      months,
      byMethod: [...byMethod].map(([method, amountMinor]) => ({ method, amountMinor })).sort((a, b) => b.amountMinor - a.amountMinor),
    };
  }

  /** R4 : fermé dans le mois, ou suspendu dans le mois et toujours suspendu. */
  private async lostSince(monthStart: Date): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM "Tenant" t
      WHERE t."closedAt" >= ${monthStart}
         OR (t."closedAt" IS NULL AND t."erasedAt" IS NULL AND NOT t."eventMode" AND t."accountState" = 'suspended' AND EXISTS (
              SELECT 1 FROM "AuditLog" a
              WHERE a."tenantId" = t.id AND a.action = 'subscription.state_changed'
                AND a.metadata->>'to' = 'suspended' AND a."createdAt" >= ${monthStart}))`;
    return row.count;
  }

  /** R4 : parmi les comptes sortis de l'essai ces 90 derniers jours, ceux qui ont payé au moins une fois. */
  private async conversion(now: Date) {
    const since = new Date(now.getTime() - CONVERSION_WINDOW_DAYS * DAY_MS);
    const [row] = await this.prisma.$queryRaw<{ ended: number; converted: number }[]>`
      SELECT count(*)::int AS ended,
        count(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM "SubscriptionPayment" p WHERE p."tenantId" = ended."tenantId" AND p."cancelledAt" IS NULL AND p."eventPassId" IS NULL))::int AS converted
      FROM (
        SELECT DISTINCT a."tenantId" FROM "AuditLog" a
        JOIN "Tenant" t ON t.id = a."tenantId" AND t."closedAt" IS NULL AND t."erasedAt" IS NULL AND NOT t."eventMode"
        WHERE a.action = 'subscription.state_changed' AND a.metadata->>'from' = 'trial' AND a."createdAt" >= ${since}
      ) ended`;
    return row;
  }

  private async statsByTenant(now: Date): Promise<Map<string, TenantStats>> {
    const since = new Date(now.getTime() - 30 * DAY_MS);
    const [activity, limits] = await Promise.all([
      this.prisma.$queryRaw<{ tenantId: string; orders30d: number; lastActivity: Date | null; phone: string | null }[]>`
        SELECT t.id AS "tenantId",
          (SELECT count(*)::int FROM "ServiceRequest" r WHERE r."tenantId" = t.id AND r."totalMinor" IS NOT NULL AND r."createdAt" >= ${since}) AS "orders30d",
          (SELECT max(r."createdAt") FROM "ServiceRequest" r WHERE r."tenantId" = t.id AND r."totalMinor" IS NOT NULL) AS "lastActivity",
          coalesce(
            (SELECT u.phone FROM "User" u JOIN "Membership" m ON m."userId" = u.id JOIN "Role" o ON o.id = m."roleId" AND o.key = 'owner' AND o."tenantId" IS NULL
               WHERE u."tenantId" = t.id AND u.status = 'active' AND u.phone IS NOT NULL AND u.phone <> ''
               ORDER BY u."createdAt" LIMIT 1),
            (SELECT e.phone FROM "Establishment" e
               WHERE e."tenantId" = t.id AND e."archivedAt" IS NULL AND e.phone IS NOT NULL AND e.phone <> ''
               ORDER BY e."createdAt" LIMIT 1)) AS phone
        FROM "Tenant" t WHERE t."closedAt" IS NULL AND t."erasedAt" IS NULL`,
      limitUsage(this.prisma),
    ]);
    const empty: LimitUsage = { establishments: 0, maxTables: 0, maxStaff: 0 };
    return new Map(activity.map((row) => [row.tenantId, { ...row, ...(limits.get(row.tenantId) ?? empty) }]));
  }

  /** R5 : une ligne par motif, du plus urgent au moins urgent ; les comptes suspendus n'y sont pas. */
  private todo(
    tenants: { id: string; name: string; plan: PlanKey; state: AccountState; hasPaid: boolean; paidUntil: Date }[],
    stats: Map<string, TenantStats>,
    plans: PlanCatalog,
    now: Date,
  ): TodoItem[] {
    const items: TodoItem[] = [];
    for (const tenant of tenants) {
      if (tenant.state === 'suspended') continue;
      const row = stats.get(tenant.id);
      const base = { tenantId: tenant.id, name: tenant.name, phone: row?.phone ?? null };
      const expectedMinor = plans[tenant.plan].monthlyPriceMinor;
      const untilDue = tenant.paidUntil.getTime() - now.getTime();

      if (tenant.state === 'past_due') {
        const daysLate = calendarDays(tenant.paidUntil, now);
        items.push({ ...base, reason: tenant.hasPaid ? 'past_due' : 'trial_expired', expectedMinor, days: daysLate, daysBeforeSuspension: Math.max(GRACE_DAYS - daysLate, 0) });
      }
      if (untilDue >= 0 && untilDue <= DUE_SOON_DAYS * DAY_MS) {
        if (tenant.state === 'trial') items.push({ ...base, expectedMinor, reason: 'trial_ending', days: calendarDays(now, tenant.paidUntil) });
        if (tenant.state === 'active') items.push({ ...base, expectedMinor, reason: 'renewal_due', days: calendarDays(now, tenant.paidUntil) });
      }
      if (row?.lastActivity && now.getTime() - row.lastActivity.getTime() >= INACTIVE_DAYS * DAY_MS) {
        items.push({ ...base, reason: 'inactive', days: wholeDays(now.getTime() - row.lastActivity.getTime()) });
      }
      const limit = row && nearestLimit(plans[tenant.plan].limits, row);
      if (limit) items.push({ ...base, reason: 'near_limit', days: 0, limit });
    }
    const urgency = (item: TodoItem) => (item.daysBeforeSuspension !== undefined ? item.daysBeforeSuspension : item.reason === 'inactive' ? -item.days : item.days);
    return items.sort((a, b) => TODO_ORDER.indexOf(a.reason) - TODO_ORDER.indexOf(b.reason) || urgency(a) - urgency(b));
  }

  /** R7 : totaux seulement. */
  private async usage(now: Date) {
    const since30 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));
    const since7 = new Date(now.getTime() - 7 * DAY_MS);
    const [perDay, [active], top] = await Promise.all([
      this.prisma.$queryRaw<{ day: string; count: number }[]>`
        SELECT to_char(date_trunc('day', r."createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, count(*)::int AS count
        FROM "ServiceRequest" r JOIN "Tenant" t ON t.id = r."tenantId" AND t."closedAt" IS NULL AND t."erasedAt" IS NULL
        WHERE r."totalMinor" IS NOT NULL AND r."createdAt" >= ${since30}
        GROUP BY 1`,
      this.prisma.$queryRaw<{ count: number }[]>`
        SELECT count(DISTINCT r."tenantId")::int AS count
        FROM "ServiceRequest" r JOIN "Tenant" t ON t.id = r."tenantId" AND t."closedAt" IS NULL AND t."erasedAt" IS NULL
        WHERE r."totalMinor" IS NOT NULL AND r."createdAt" >= ${since7}`,
      this.prisma.$queryRaw<{ tenantId: string; name: string; orders: number }[]>`
        SELECT t.id AS "tenantId", t.name, count(*)::int AS orders
        FROM "ServiceRequest" r JOIN "Tenant" t ON t.id = r."tenantId" AND t."closedAt" IS NULL AND t."erasedAt" IS NULL
        WHERE r."totalMinor" IS NOT NULL AND r."createdAt" >= ${new Date(now.getTime() - 30 * DAY_MS)}
        GROUP BY t.id, t.name ORDER BY orders DESC, t.name LIMIT 5`,
    ]);
    const counts = new Map(perDay.map((row) => [row.day, row.count]));
    const ordersByDay = Array.from({ length: 30 }, (_, index) => {
      const day = new Date(since30.getTime() + index * DAY_MS).toISOString().slice(0, 10);
      return { day, count: counts.get(day) ?? 0 };
    });
    return { ordersByDay, activeAccounts7d: active.count, topAccounts: top };
  }

  /** Spec 065, R5 : `month` est le mois du plus ancien versement à valider. */
  private async payoutsToApprove() {
    const drafts = await this.prisma.payout.findMany({ where: { status: 'draft' }, select: { period: true, netMinor: true }, orderBy: { period: 'asc' } });
    if (drafts.length === 0) return null;
    return { count: drafts.length, netMinor: drafts.reduce((sum, draft) => sum + draft.netMinor, 0), month: drafts[0].period };
  }

  /** R8 : les connexions des administrateurs, réussies ou non, ne sont pas des actions. */
  private async recentActivity() {
    const entries = await this.prisma.platformAuditLog.findMany({
      where: { NOT: { action: { startsWith: 'platform.login' } }, action: { not: 'platform.account_locked' } },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    const [admins, tenants] = await Promise.all([
      this.prisma.platformAdmin.findMany({ where: { id: { in: entries.map((entry) => entry.adminId) } }, select: { id: true, name: true } }),
      this.prisma.tenant.findMany({ where: { id: { in: entries.flatMap((entry) => (entry.tenantId ? [entry.tenantId] : [])) } }, select: { id: true, name: true } }),
    ]);
    const adminName = new Map(admins.map((admin) => [admin.id, admin.name]));
    const tenantName = new Map(tenants.map((tenant) => [tenant.id, tenant.name]));
    return entries.map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt.toISOString(),
      action: entry.action,
      reason: entry.reason,
      adminName: adminName.get(entry.adminId) ?? null,
      tenantId: entry.tenantId,
      tenantName: entry.tenantId ? (tenantName.get(entry.tenantId) ?? null) : null,
    }));
  }
}

/**
 * La limite la plus proche d'être atteinte, si elle dépasse 80 %. Une limite d'un seul établissement est ignorée :
 * un restaurant à une adresse l'atteint dès l'inscription (précision de R5).
 */
function nearestLimit(limits: PlanDefinition['limits'], row: LimitUsage): TodoItem['limit'] | null {
  const candidates = [
    { kind: 'establishments' as const, used: row.establishments, max: limits.establishments === 1 ? null : limits.establishments },
    { kind: 'tables' as const, used: row.maxTables, max: limits.tablesPerEstablishment },
    { kind: 'staff' as const, used: row.maxStaff, max: limits.staffPerEstablishment },
  ].filter((limit): limit is { kind: 'establishments' | 'tables' | 'staff'; used: number; max: number } => limit.max !== null);
  const nearest = candidates.sort((a, b) => b.used / b.max - a.used / a.max)[0];
  return nearest && nearest.used / nearest.max >= NEAR_LIMIT_RATIO ? nearest : null;
}

/** Usage des limites des comptes ouverts : tous, ceux d'une formule, ou un seul. */
export async function limitUsage(prisma: PrismaService, { plan, tenantId }: { plan?: PlanKey; tenantId?: string } = {}): Promise<Map<string, LimitUsage>> {
  const rows = await prisma.$queryRaw<(LimitUsage & { tenantId: string })[]>`
    SELECT t.id AS "tenantId",
      (SELECT count(*)::int FROM "Establishment" e WHERE e."tenantId" = t.id AND e."archivedAt" IS NULL) AS establishments,
      (SELECT coalesce(max(n), 0)::int FROM (
         SELECT count(*) AS n FROM "DiningTable" d WHERE d."tenantId" = t.id AND d."archivedAt" IS NULL GROUP BY d."establishmentId") x) AS "maxTables",
      (SELECT coalesce(max(n), 0)::int FROM (
         SELECT count(*) AS n FROM "Membership" m JOIN "User" u ON u.id = m."userId" AND u.status = 'active'
         WHERE m."tenantId" = t.id GROUP BY m."establishmentId") x) AS "maxStaff"
    FROM "Tenant" t
    WHERE t."closedAt" IS NULL AND t."erasedAt" IS NULL AND (${plan ?? null}::text IS NULL OR t.plan::text = ${plan ?? null}::text)
      AND (${tenantId ?? null}::uuid IS NULL OR t.id = ${tenantId ?? null}::uuid)`;
  return new Map(rows.map(({ tenantId, ...usage }) => [tenantId, usage]));
}
