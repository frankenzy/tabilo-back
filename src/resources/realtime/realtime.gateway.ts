import { isAllowedOrigin } from '../../commons/utils/origins';
import { Logger, OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { OnGatewayInit, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { isUUID } from 'class-validator';
import type { Server, Socket } from 'socket.io';
import { loadEnv } from '../../commons/config/env';
import { type AccessTokenPayload, issuedBeforeRevocation } from '../../commons/guards/access.guard';
import { GuestSessionResolver } from '../../commons/guards/guest-session.guard';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { EventAccessService, TENANT_ACCESS } from '../../commons/services/event-access.service';
import { DomainEvent, OutboxService } from '../outbox/outbox.service';
import { ServiceRequestsService } from '../service-requests/service-requests.service';
import { isPerSession, toGuestRequestView, toRequestView } from '../service-requests/request.views';

const staffRoom = (establishmentId: string) => `est:${establishmentId}`;
const tableRoom = (tableId: string) => `table:${tableId}`;
const sessionRoom = (sessionId: string) => `session:${sessionId}`;

/**
 * Aucune connexion anonyme : la poignée de main exige soit un jeton d'accès du personnel
 * et un établissement dont il est membre, soit un jeton de session de table valide.
 * Les salons sont attribués par le serveur ; un client ne peut pas en rejoindre un lui-même
 * (aucun message entrant n'est écouté).
 *
 * Le temps réel n'est qu'un accélérateur : les clients resynchronisent par HTTP à la
 * (re)connexion et dédupliquent par `eventId`.
 */
@WebSocketGateway({
  cors: {
    origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
      callback(null, isAllowedOrigin(origin, loadEnv()));
    },
    credentials: true,
  },
})
export class RealtimeGateway implements OnGatewayInit, OnModuleInit {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  private server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly guests: GuestSessionResolver,
    private readonly outbox: OutboxService,
    private readonly requests: ServiceRequestsService,
    private readonly events: EventAccessService,
  ) {}

  onModuleInit(): void {
    this.outbox.registerHandler('realtime', (event, tx) => this.broadcast(event, tx));
  }

  afterInit(server: Server): void {
    server.use((socket, next) => {
      this.authenticate(socket)
        .then(() => next())
        .catch(() => next(new Error('UNAUTHORIZED')));
    });
  }

  private async authenticate(socket: Socket): Promise<void> {
    const auth = socket.handshake.auth as Record<string, unknown>;
    if (typeof auth.sessionToken === 'string') {
      const guest = await this.guests.resolve(auth.sessionToken);
      if (!guest) throw new Error('session');
      await socket.join([tableRoom(guest.tableId), sessionRoom(guest.id)]);
      return;
    }
    if (typeof auth.token !== 'string' || typeof auth.establishmentId !== 'string' || !isUUID(auth.establishmentId)) {
      throw new Error('credentials');
    }
    const payload = await this.jwt.verifyAsync<AccessTokenPayload>(auth.token);
    const membership = await this.prisma.membership.findFirst({
      where: {
        userId: payload.sub,
        establishmentId: auth.establishmentId,
        tenantId: payload.tid,
        user: { status: 'active' },
        // Spec 035, R6 et spec 041, R4 : compte suspendu ou fermé, établissement archivé — comme en HTTP.
        establishment: { archivedAt: null, tenant: { status: 'active' } },
        role: { permissions: { has: 'requests.read' } },
        NOT: { revokedPermissions: { has: 'requests.read' } },
      },
      select: { user: { select: { tokensRevokedAt: true } }, establishment: { select: { tenant: { select: TENANT_ACCESS } } } },
    });
    const access = membership && (await this.events.of(membership.establishment.tenant, auth.establishmentId));
    if (!membership || access === 'suspended' || issuedBeforeRevocation(payload, membership.user.tokensRevokedAt)) throw new Error('membership');
    await socket.join(staffRoom(auth.establishmentId));
    // Le jeton d'accès expire : la connexion aussi. Le client se reconnecte avec un jeton frais.
    const exp = payload.exp;
    if (exp) {
      const timer = setTimeout(() => socket.disconnect(true), Math.max(exp * 1000 - Date.now(), 0));
      socket.on('disconnect', () => clearTimeout(timer));
    }
  }

  private async broadcast(event: DomainEvent, tx: Parameters<ServiceRequestsService['loadForBroadcast']>[0]) {
    if (!this.server) return;
    if (event.type === 'session.left') {
      // Spec 047, R6 : « Table 2 · client parti » ; la vue « Tables » se relit.
      this.server
        .to(staffRoom(event.establishmentId))
        .emit('session.changed', { eventId: event.eventId, type: event.type, tableLabel: event.tableLabel ?? null, tableFree: event.tableFree ?? false });
      return;
    }
    if (event.type === 'session.closed' || event.type === 'session.settled') {
      for (const sessionId of event.sessionIds ?? []) {
        // Spec 027, R4 : « session.settled » fait afficher « Réglé · Merci » au téléphone.
        this.server.to(sessionRoom(sessionId)).emit(event.type, { eventId: event.eventId });
        this.server.in(sessionRoom(sessionId)).disconnectSockets(true);
      }
      this.server.to(staffRoom(event.establishmentId)).emit('session.changed', { eventId: event.eventId, type: event.type });
      return;
    }
    if (event.type === 'receipt.created') {
      // Spec 049, R5 : identifiant seulement ; le téléphone relit ses reçus avec son jeton.
      for (const sessionId of event.sessionIds ?? []) {
        this.server.to(sessionRoom(sessionId)).emit('receipt.created', { eventId: event.eventId, receiptId: event.receiptId });
      }
      return;
    }
    if (event.type === 'alert.changed') {
      // Spec 027, R9 : identifiant seulement ; le tableau de bord relit les alertes avec ses droits.
      this.server.to(staffRoom(event.establishmentId)).emit('alert.changed', { eventId: event.eventId, alertId: event.alertId });
      return;
    }
    if (!event.requestId) return;
    // État courant relu en base : un rejeu tardif diffuse la vérité du moment, pas un instantané périmé.
    const request = await this.requests.loadForBroadcast(tx, event.requestId);
    if (!request || request.establishmentId !== event.establishmentId) return;
    const envelope = { eventId: event.eventId, type: event.type, occurredAt: event.occurredAt.toISOString() };
    this.server.to(staffRoom(request.establishmentId)).emit('request.changed', {
      ...envelope,
      actorId: event.actorId ?? null,
      request: toRequestView(request),
    });
    if (event.type !== 'request.escalated' && event.type !== 'request.escalation_acknowledged') {
      // Spec 027, R1 : une commande (ou « L'addition ») ne va qu'au téléphone de son client.
      const room = isPerSession(request) && request.sessionId ? sessionRoom(request.sessionId) : tableRoom(request.tableId);
      this.server.to(room).emit('request.changed', {
        ...envelope,
        request: toGuestRequestView(request),
      });
    }
  }

  connectedClients(): number {
    return this.server?.engine?.clientsCount ?? 0;
  }
}
