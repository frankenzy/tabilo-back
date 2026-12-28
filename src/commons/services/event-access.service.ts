import { Injectable } from '@nestjs/common';
import type { EventPass, Tenant } from '@prisma/client';
import { PrismaService, Tx } from '../prisma/prisma.service';

const HOUR_MS = 3_600_000;
/** Spec 069, R8 : après la fin, l'équipe sert et encaisse encore. */
export const CLOSING_MS = 2 * HOUR_MS;

export type EventPassStatus = 'pending_payment' | 'scheduled' | 'active' | 'expired' | 'cancelled';
export type EventPhase = 'preparing' | 'open' | 'closing' | 'paused';

export interface EventAccess {
  phase: EventPhase;
  /** Le pass qui fixe les limites ; aucun en pause. */
  pass: EventPass | null;
}

type PassDates = Pick<EventPass, 'confirmedAt' | 'startsAt' | 'endsAt' | 'cancelledAt'>;
type TenantAccess = Pick<Tenant, 'accountState' | 'eventMode' | 'manuallySuspended'>;

/** Champs du compte attendus par `EventAccessService.of`. */
export const TENANT_ACCESS = { accountState: true, eventMode: true, manuallySuspended: true } as const;

export function passStatus(pass: PassDates, now: Date): EventPassStatus {
  if (pass.cancelledAt) return 'cancelled';
  if (!pass.confirmedAt || !pass.startsAt || !pass.endsAt) return 'pending_payment';
  if (now < pass.startsAt) return 'scheduled';
  return now < pass.endsAt ? 'active' : 'expired';
}

export function eventAccess(passes: EventPass[], now: Date): EventAccess {
  const withStatus = (status: EventPassStatus) => passes.find((pass) => passStatus(pass, now) === status);
  const active = withStatus('active');
  if (active) return { phase: 'open', pass: active };
  const closing = passes.find((pass) => passStatus(pass, now) === 'expired' && now.getTime() < pass.endsAt!.getTime() + CLOSING_MS);
  if (closing) return { phase: 'closing', pass: closing };
  const upcoming = withStatus('scheduled') ?? withStatus('pending_payment');
  return upcoming ? { phase: 'preparing', pass: upcoming } : { phase: 'paused', pass: null };
}

/** Spec 069 : ce qu'un pass d'événement ouvre, relu en base à chaque requête (R3). */
@Injectable()
export class EventAccessService {
  constructor(private readonly prisma: PrismaService) {}

  /** `normal` : le forfait mensuel ou l'essai décide seul, comme avant la spec 069. */
  async of(tenant: TenantAccess, establishmentId: string): Promise<'normal' | 'suspended' | EventAccess> {
    if (tenant.accountState !== 'suspended') return 'normal';
    if (!tenant.eventMode || tenant.manuallySuspended) return 'suspended';
    return this.current(establishmentId);
  }

  async current(establishmentId: string, db: Pick<Tx, 'eventPass'> = this.prisma): Promise<EventAccess> {
    const now = new Date();
    const passes = await db.eventPass.findMany({
      where: { establishmentId, cancelledAt: null, OR: [{ endsAt: null }, { endsAt: { gt: new Date(now.getTime() - CLOSING_MS) } }] },
    });
    return eventAccess(passes, now);
  }

  /** R10 : les tables choisies, puis les premières créées. */
  async activeTableIds(establishmentId: string, max: number): Promise<string[]> {
    const tables = await this.prisma.diningTable.findMany({
      where: { establishmentId, archivedAt: null },
      orderBy: [{ keptForEvent: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: max,
      select: { id: true },
    });
    return tables.map((table) => table.id);
  }

  /** R10 : le propriétaire, puis les personnes choisies, puis les premières ajoutées. */
  async activeUserIds(establishmentId: string, max: number): Promise<string[]> {
    const members = await this.prisma.membership.findMany({
      where: { establishmentId, user: { status: 'active' } },
      orderBy: [{ keptForEvent: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { userId: true, role: { select: { key: true } } },
    });
    const owners = members.filter((member) => member.role.key === 'owner');
    const others = members.filter((member) => member.role.key !== 'owner');
    return [...owners, ...others.slice(0, Math.max(max - owners.length, 0))].map((member) => member.userId);
  }
}
