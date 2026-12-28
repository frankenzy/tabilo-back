import { Body, Controller, Get, HttpCode, Injectable, Module, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { EventOffer, EventPass, Tenant } from '@prisma/client';
import { ArrayMaxSize, ArrayUnique, IsArray, IsISO8601, IsString, IsUUID, MaxLength } from 'class-validator';
import { TABILO_WHATSAPP } from '../../commons/constants/plans';
import { AllowSuspended, CurrentScope, Public, RequirePermissions } from '../../commons/decorators';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import { EventAccessService, passStatus } from '../../commons/services/event-access.service';
import type { Scope } from '../../commons/types';
import { conflict, forbidden, notFound, unprocessable } from '../../commons/utils/errors';
import { rateLimit } from '../../commons/utils/rate-limit';
import { MONTHLY_PAYMENT, SubscriptionModule, SubscriptionService } from '../subscription/subscription';

const DAY_MS = 86_400_000;
const ALERT_BEFORE_MS = 6 * 3_600_000;
/** Le temps de remplir le formulaire : « maintenant » reste accepté. */
const START_TOLERANCE_MS = 5 * 60_000;
const START_MAX_DAYS = 365;

export class RequestEventPassDto {
  @ApiProperty({ example: 'EVENEMENT_25' }) @IsString() @MaxLength(40)
  offerKey: string;

  @ApiProperty({ description: 'Début souhaité, en UTC ; l’éditeur fixe l’heure réelle' }) @IsISO8601({ strict: true })
  desiredStartAt: string;
}

export class EventSelectionDto {
  @ApiProperty({ type: [String], description: 'Tables gardées pendant le pass' }) @IsArray() @ArrayMaxSize(1000) @ArrayUnique() @IsUUID('all', { each: true })
  tableIds: string[];

  @ApiProperty({ type: [String], description: 'Personnes gardées pendant le pass ; le propriétaire l’est toujours' }) @IsArray() @ArrayMaxSize(1000) @ArrayUnique() @IsUUID('all', { each: true })
  userIds: string[];
}

export function toPassView(pass: EventPass, now: Date) {
  return {
    id: pass.id,
    offerKey: pass.offerKey,
    name: pass.name,
    priceMinor: pass.priceMinor,
    maxTables: pass.maxTables,
    maxStaff: pass.maxStaff,
    durationHours: pass.durationHours,
    status: passStatus(pass, now),
    desiredStartAt: pass.desiredStartAt.toISOString(),
    startsAt: pass.startsAt?.toISOString() ?? null,
    endsAt: pass.endsAt?.toISOString() ?? null,
    cancelReason: pass.cancelReason,
    createdAt: pass.createdAt.toISOString(),
  };
}

export const toOfferView = ({ key, name, priceMinor, maxTables, maxStaff, durationHours }: EventOffer) => ({ key, name, priceMinor, maxTables, maxStaff, durationHours });

export function parseStart(value: string, now: Date): Date {
  const start = new Date(value);
  if (start.getTime() < now.getTime() - START_TOLERANCE_MS) throw unprocessable('START_IN_PAST', 'Choisissez une date à venir.');
  if (start.getTime() > now.getTime() + START_MAX_DAYS * DAY_MS) throw unprocessable('START_TOO_FAR', 'Choisissez une date dans l’année qui vient.');
  return start;
}

@Injectable()
export class EventPassesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly access: EventAccessService,
    private readonly subscriptions: SubscriptionService,
  ) {}

  offers(): Promise<EventOffer[]> {
    return this.prisma.eventOffer.findMany({ orderBy: [{ priceMinor: 'asc' }, { key: 'asc' }] });
  }

  /** Le compte est verrouillé jusqu'à la fin de la transaction : demandes et confirmations simultanées passent une par une. */
  async lockTenant(tx: Tx, tenantId: string): Promise<Tenant> {
    await tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;
    return tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  }

  /** Pour le bandeau de toute l'équipe. */
  async status(scope: Scope) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: scope.tenantId } });
    if (!tenant.eventMode || tenant.manuallySuspended) return { phase: null, pass: null };
    const { phase, pass } = await this.access.current(scope.establishmentId);
    return { phase, pass: pass && toPassView(pass, new Date()) };
  }

  async overview(scope: Scope) {
    const now = new Date();
    const [{ phase }, offers, passes, refusal] = await Promise.all([
      this.status(scope),
      this.offers(),
      this.prisma.eventPass.findMany({ where: { tenantId: scope.tenantId, establishmentId: scope.establishmentId }, orderBy: { createdAt: 'desc' } }),
      this.refusal(this.prisma, scope, now),
    ]);
    const inStatus = (...statuses: string[]) => passes.find((pass) => statuses.includes(passStatus(pass, now)));
    const governing = inStatus('scheduled', 'pending_payment') ?? inStatus('active');
    return {
      phase,
      contact: TABILO_WHATSAPP,
      refusal,
      offers: offers.map(toOfferView),
      passes: passes.map((pass) => toPassView(pass, now)),
      selection: phase && governing ? await this.selectionFor(scope.establishmentId, governing) : null,
    };
  }

  private async selectionFor(establishmentId: string, pass: EventPass) {
    const [tables, members, activeTables, activeUsers] = await Promise.all([
      this.prisma.diningTable.findMany({
        where: { establishmentId, archivedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, label: true, area: { select: { name: true } } },
      }),
      this.prisma.membership.findMany({
        where: { establishmentId, user: { status: 'active' } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { userId: true, role: { select: { key: true, name: true } }, user: { select: { firstName: true, lastName: true } } },
      }),
      this.access.activeTableIds(establishmentId, pass.maxTables),
      this.access.activeUserIds(establishmentId, pass.maxStaff),
    ]);
    return {
      maxTables: pass.maxTables,
      maxStaff: pass.maxStaff,
      tables: tables.map((table) => ({ id: table.id, label: table.label, area: table.area.name, kept: activeTables.includes(table.id) })),
      staff: members.map((member) => ({
        id: member.userId,
        name: `${member.user.firstName} ${member.user.lastName}`,
        role: member.role.name,
        isOwner: member.role.key === 'owner',
        kept: activeUsers.includes(member.userId),
      })),
    };
  }

  /** R4 et R5 : pourquoi ce compte ne peut pas demander de pass maintenant ; `null` s'il le peut. */
  private async refusal(db: Tx | PrismaService, scope: Scope, now: Date): Promise<{ code: string; message: string } | null> {
    const tenant = await db.tenant.findUniqueOrThrow({ where: { id: scope.tenantId } });
    if (tenant.manuallySuspended) return { code: 'ACCOUNT_SUSPENDED', message: 'Votre compte est suspendu. Contactez TABILO.' };
    const hasMonthlyPlan = !tenant.eventMode && ['active', 'past_due'].includes(tenant.accountState);
    if (hasMonthlyPlan && (await db.subscriptionPayment.count({ where: { tenantId: tenant.id, ...MONTHLY_PAYMENT } })) > 0) {
      return { code: 'MONTHLY_PLAN_ACTIVE', message: 'Votre forfait mensuel couvre déjà vos événements.' };
    }
    const passes = await db.eventPass.findMany({ where: { tenantId: tenant.id, cancelledAt: null } });
    if (passes.some((pass) => ['pending_payment', 'scheduled'].includes(passStatus(pass, now)))) {
      return { code: 'EVENT_PASS_PENDING', message: 'Vous avez déjà un pass en attente ou programmé.' };
    }
    if (passes.some((pass) => passStatus(pass, now) === 'active' && pass.establishmentId !== scope.establishmentId)) {
      return { code: 'EVENT_PASS_ELSEWHERE', message: 'Un pass est en cours sur un autre établissement.' };
    }
    return null;
  }

  /** R9 : pass commencés, ou à venir et payés, dans les jours qui précèdent ce début. */
  async assertUnderLimit(tx: Tx, establishmentId: string, start: Date, exceptPassId?: string): Promise<void> {
    const { maxPasses, windowDays } = await tx.eventPassSettings.findUniqueOrThrow({ where: { id: 1 } });
    const paid = await tx.eventPass.findMany({ where: { establishmentId, startsAt: { gt: new Date(start.getTime() - windowDays * DAY_MS) } } });
    const counted = paid.filter((pass) => pass.id !== exceptPassId && (!pass.cancelledAt || pass.cancelledAt >= pass.startsAt!));
    if (counted.length < maxPasses) return;
    throw unprocessable('EVENT_LIMIT_REACHED', `${maxPasses} pass au plus sur ${windowDays} jours. Pour servir plus souvent, prenez un forfait mensuel.`);
  }

  /** R4. */
  async request(scope: Scope, dto: RequestEventPassDto) {
    const now = new Date();
    const desiredStartAt = parseStart(dto.desiredStartAt, now);
    await this.prisma.$transaction(async (tx) => {
      await this.lockTenant(tx, scope.tenantId);
      await this.subscriptions.refreshState(tx, scope.tenantId, now);
      const refusal = await this.refusal(tx, scope, now);
      if (refusal) throw forbidden(refusal.code, refusal.message);
      const offer = await tx.eventOffer.findUnique({ where: { key: dto.offerKey } });
      if (!offer) throw notFound('OFFER_NOT_FOUND', 'Pass introuvable.');
      await this.assertUnderLimit(tx, scope.establishmentId, desiredStartAt);
      const pass = await tx.eventPass.create({
        data: {
          tenantId: scope.tenantId,
          establishmentId: scope.establishmentId,
          offerKey: offer.key,
          name: offer.name,
          priceMinor: offer.priceMinor,
          maxTables: offer.maxTables,
          maxStaff: offer.maxStaff,
          durationHours: offer.durationHours,
          requestedById: scope.userId,
          desiredStartAt,
        },
      });
      await tx.tenant.update({ where: { id: scope.tenantId }, data: { eventMode: true } });
      await this.subscriptions.refreshState(tx, scope.tenantId, now, 'event_pass');
      await this.audit.record(
        {
          action: 'event_pass.requested', tenantId: scope.tenantId, establishmentId: scope.establishmentId, actorId: scope.userId,
          entityType: 'EventPass', entityId: pass.id, metadata: { offer: offer.key, desiredStartAt: desiredStartAt.toISOString() }, ip: scope.ip,
        },
        tx,
      );
    });
    return this.overview(scope);
  }

  /** R10. */
  async select(scope: Scope, dto: EventSelectionDto) {
    const { selection } = await this.overview(scope);
    if (!selection) throw conflict('NO_EVENT_PASS', 'Demandez d’abord un pass.');
    const owners = selection.staff.filter((member) => member.isOwner).map((member) => member.id);
    const userIds = [...new Set([...owners, ...dto.userIds])];
    assertChoice(dto.tableIds, selection.tables, selection.maxTables, 'tables');
    assertChoice(userIds, selection.staff, Math.max(selection.maxStaff, owners.length), 'personnes, propriétaire compris');
    const { tenantId, establishmentId } = scope;
    await this.prisma.$transaction(async (tx) => {
      await tx.diningTable.updateMany({ where: { tenantId, establishmentId }, data: { keptForEvent: false } });
      await tx.diningTable.updateMany({ where: { tenantId, establishmentId, id: { in: dto.tableIds } }, data: { keptForEvent: true } });
      await tx.membership.updateMany({ where: { tenantId, establishmentId }, data: { keptForEvent: false } });
      await tx.membership.updateMany({ where: { tenantId, establishmentId, userId: { in: userIds } }, data: { keptForEvent: true } });
      await this.audit.record(
        { action: 'event_pass.selection_changed', tenantId, establishmentId, actorId: scope.userId, metadata: { tables: dto.tableIds.length, staff: userIds.length }, ip: scope.ip },
        tx,
      );
    });
    return this.overview(scope);
  }

  /** R12. */
  async endForMonthlyPlan(tx: Tx, tenantId: string, now: Date): Promise<void> {
    await tx.eventPass.updateMany({
      where: { tenantId, cancelledAt: null, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      data: { cancelledAt: now, cancelReason: 'Passage à un forfait mensuel' },
    });
  }

  /** R14 : `now` sert aux tests. */
  async sendEndingAlerts(now = new Date()): Promise<void> {
    const ending = await this.prisma.eventPass.findMany({
      where: { cancelledAt: null, alertSentAt: null, startsAt: { lte: now }, endsAt: { gt: now, lte: new Date(now.getTime() + ALERT_BEFORE_MS) } },
    });
    for (const pass of ending) await this.prisma.$transaction((tx) => this.sendEndingAlert(tx, pass, now));
  }

  private async sendEndingAlert(tx: Tx, pass: EventPass, now: Date): Promise<void> {
    const reserved = await tx.eventPass.updateMany({ where: { id: pass.id, alertSentAt: null }, data: { alertSentAt: now } });
    if (reserved.count !== 1) return;
    const managers = await tx.membership.findMany({
      where: { establishmentId: pass.establishmentId, user: { status: 'active' }, role: { tenantId: null, key: { in: ['owner', 'manager'] } } },
      select: { userId: true },
    });
    const end = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Abidjan' }).format(pass.endsAt!);
    await tx.notification.createMany({
      data: managers.map(({ userId }) => ({
        tenantId: pass.tenantId,
        establishmentId: pass.establishmentId,
        userId,
        type: 'event_pass.ending',
        title: 'Votre pass se termine bientôt',
        body: `Les commandes s’arrêtent ${end}.`,
      })),
    });
  }
}

function assertChoice(chosen: string[], available: { id: string }[], max: number, label: string): void {
  const known = new Set(available.map((item) => item.id));
  if (chosen.some((id) => !known.has(id))) throw notFound('SELECTION_UNKNOWN', 'Un élément choisi n’existe plus. Rechargez la page.');
  const expected = Math.min(max, available.length);
  if (chosen.length !== expected) throw unprocessable('SELECTION_SIZE', `Choisissez exactement ${expected} ${label}.`);
}

@ApiTags('Pass Événement')
@ApiBearerAuth()
@Controller({ path: 'establishments/:establishmentId/event-pass', version: '1' })
export class EventPassesController {
  constructor(private readonly eventPasses: EventPassesService) {}

  @Get('status')
  @AllowSuspended()
  @ApiOperation({ summary: 'Spec 069 : état du pass, pour le bandeau de l’équipe' })
  status(@CurrentScope() scope: Scope) {
    return this.eventPasses.status(scope);
  }

  @Get()
  @AllowSuspended()
  @RequirePermissions('establishment.update')
  @ApiOperation({ summary: 'Spec 069 : offres, pass de l’établissement, tables et équipe gardées' })
  overview(@CurrentScope() scope: Scope) {
    return this.eventPasses.overview(scope);
  }

  @Post()
  @AllowSuspended()
  @RequirePermissions('establishment.update')
  @ApiOperation({ summary: 'Spec 069, R4 : demander un pass ; l’essai gratuit s’arrête' })
  request(@CurrentScope() scope: Scope, @Body() dto: RequestEventPassDto) {
    return this.eventPasses.request(scope, dto);
  }

  @Put('selection')
  @HttpCode(200)
  @RequirePermissions('establishment.update')
  @ApiOperation({ summary: 'Spec 069, R10 : choisir les tables et l’équipe gardées pendant le pass' })
  select(@CurrentScope() scope: Scope, @Body() dto: EventSelectionDto) {
    return this.eventPasses.select(scope, dto);
  }
}

@ApiTags('Pass Événement')
@Public()
@Controller({ path: 'event-offers', version: '1' })
export class PublicEventOffersController {
  constructor(private readonly eventPasses: EventPassesService) {}

  @Get()
  @Throttle(rateLimit(60, 60_000))
  @ApiOperation({ summary: 'Spec 069, R17 : les pass montrés sur la page publique' })
  async list() {
    return (await this.eventPasses.offers()).map(toOfferView);
  }
}

@Module({
  imports: [SubscriptionModule],
  controllers: [EventPassesController, PublicEventOffersController],
  providers: [EventPassesService],
  exports: [EventPassesService],
})
export class EventPassesModule {}
