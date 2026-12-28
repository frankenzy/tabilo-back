import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_SETTLED_SESSION } from '../decorators';
import { PrismaService } from '../prisma/prisma.service';
import { EventAccessService, TENANT_ACCESS } from '../services/event-access.service';
import type { AppRequest, GuestSession } from '../types';
import { hashToken } from '../utils/crypto';
import { forbidden, unauthorized } from '../utils/errors';

export const SESSION_HEADER = 'x-table-session';

/** Spec 069 : pas de pass en cours, ou table hors du pass. */
export const eventClosed = () => forbidden('EVENT_CLOSED', 'Ce service n’est pas ouvert pour le moment.');

type Refusal = 'settled' | 'suspended' | 'event_closed';

/** Partagé par le garde HTTP et la passerelle WebSocket. */
@Injectable()
export class GuestSessionResolver {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventAccessService,
  ) {}

  async resolve(token: unknown): Promise<GuestSession | null> {
    const result = await this.inspect(token);
    return typeof result === 'string' ? null : result;
  }

  /** Comme `resolve`, mais distingue une session réglée (spec 027, R4) d'une session invalide. */
  async inspect(token: unknown, allowSettled = false): Promise<GuestSession | Refusal | null> {
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null;
    const session = await this.prisma.tableSession.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        id: true, tenantId: true, establishmentId: true, tableId: true, status: true, expiresAt: true, markerIndex: true,
        establishment: { select: { tenant: { select: { status: true, ...TENANT_ACCESS } } } },
      },
    });
    if (!session) return null;
    // Spec 035, R6 : compte suspendu, le téléphone affiche l'écran d'indisponibilité.
    // Spec 041, R4 : un compte fermé aussi.
    const { tenant } = session.establishment;
    const access = tenant.status === 'active' ? await this.tableAccess(tenant, session.establishmentId, session.tableId) : 'suspended';
    if (access === 'suspended' || access === 'event_closed') return access;
    const view = {
      ...(access === 'read_only' ? { readOnly: true } : {}),
      id: session.id,
      tenantId: session.tenantId,
      establishmentId: session.establishmentId,
      tableId: session.tableId,
      markerIndex: session.markerIndex,
    };
    // Spec 052, R4 : une session réglée garde ses accès jusqu'à sa fin prévue, pas au-delà.
    if (session.expiresAt <= new Date()) return null;
    if (session.status === 'settled') return allowSettled ? { ...view, settled: true } : 'settled';
    if (session.status !== 'open') return null;
    return view;
  }

  /** Spec 069, R7, R8 et R10 : ce que le pass laisse faire à cette table. */
  async tableAccess(tenant: Parameters<EventAccessService['of']>[0], establishmentId: string, tableId: string): Promise<'open' | 'read_only' | 'suspended' | 'event_closed'> {
    const access = await this.events.of(tenant, establishmentId);
    if (access === 'normal') return 'open';
    if (access === 'suspended') return 'suspended';
    if (access.phase !== 'open' && access.phase !== 'closing') return 'event_closed';
    const activeTables = await this.events.activeTableIds(establishmentId, access.pass!.maxTables);
    if (!activeTables.includes(tableId)) return 'event_closed';
    return access.phase === 'open' ? 'open' : 'read_only';
  }
}

/**
 * Parcours client : la session de table (jeton opaque, haché en base) remplace le compte.
 * Une session fermée, expirée ou inconnue est refusée de la même façon.
 */
@Injectable()
export class GuestSessionGuard implements CanActivate {
  constructor(
    private readonly resolver: GuestSessionResolver,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AppRequest>();
    const allowSettled = this.reflector.getAllAndOverride<boolean>(ALLOW_SETTLED_SESSION, [context.getHandler(), context.getClass()]) === true;
    const guest = await this.resolver.inspect(request.headers[SESSION_HEADER], allowSettled);
    if (guest === 'settled') {
      // Spec 027, R4 : le téléphone affiche « Réglé · Merci » et propose une nouvelle session.
      throw unauthorized('TABLE_SESSION_SETTLED', 'Votre note est réglée. Merci !');
    }
    if (guest === 'suspended') {
      throw forbidden('ACCOUNT_SUSPENDED', 'Service momentanément indisponible.');
    }
    if (guest === 'event_closed' || (guest?.readOnly && !allowSettled && request.method !== 'GET')) {
      throw eventClosed();
    }
    if (!guest) {
      throw unauthorized('TABLE_SESSION_INVALID', 'Session de table expirée. Scannez à nouveau le QR code.');
    }
    request.guest = guest;
    return true;
  }
}
