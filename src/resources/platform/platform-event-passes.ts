import { Body, Controller, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { PaymentMethod, Prisma, type EventPass, type Tenant } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsInt, IsISO8601, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { FastifyRequest } from 'fastify';
import { Public } from '../../commons/decorators';
import { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { AuditService } from '../../commons/services/audit.service';
import { passStatus } from '../../commons/services/event-access.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
import { EventPassesService, parseStart, toOfferView, toPassView } from '../event-passes/event-passes';
import { nextReceiptNumber, SubscriptionService } from '../subscription/subscription';
import { adminOf, PlatformGuard } from './platform-guard';

const HOUR_MS = 3_600_000;
const LIST_LIMIT = 200;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class EventReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3) @MaxLength(200)
  reason: string;
}

export class ConfirmEventPassDto {
  @ApiProperty({ description: 'Début du pass, en UTC (heure d’Abidjan)' }) @IsISO8601({ strict: true })
  startsAt: string;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod)
  method: PaymentMethod;

  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @MaxLength(80)
  reference?: string;
}

export class RescheduleEventPassDto extends EventReasonDto {
  @ApiProperty({ description: 'Nouveau début, en UTC (heure d’Abidjan)' }) @IsISO8601({ strict: true })
  startsAt: string;
}

export class CancelEventPassDto extends EventReasonDto {}

export class UpdateEventOfferDto extends EventReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(30)
  name: string;

  @ApiProperty({ description: 'Prix en F CFA' }) @IsInt() @Min(1) @Max(100_000_000)
  priceMinor: number;

  @ApiProperty() @IsInt() @Min(1) @Max(1000)
  maxTables: number;

  @ApiProperty({ description: 'Propriétaire compris' }) @IsInt() @Min(1) @Max(1000)
  maxStaff: number;

  @ApiProperty() @IsInt() @Min(1) @Max(720)
  durationHours: number;

  @ApiProperty({ description: 'Version lue' }) @IsInt() @Min(1)
  version: number;
}

export class UpdateEventSettingsDto extends EventReasonDto {
  @ApiProperty() @IsInt() @Min(1) @Max(100)
  maxPasses: number;

  @ApiProperty() @IsInt() @Min(1) @Max(365)
  windowDays: number;
}

/** Spec 069 : confirmation, déplacement, annulation et réglages des pass, réservés à la console. */
@Injectable()
export class PlatformEventPassesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly events: EventPassesService,
    private readonly subscriptions: SubscriptionService,
  ) {}

  async list() {
    const now = new Date();
    const [offers, settings, passes] = await Promise.all([
      this.events.offers(),
      this.prisma.eventPassSettings.findUniqueOrThrow({ where: { id: 1 }, select: { maxPasses: true, windowDays: true } }),
      this.prisma.eventPass.findMany({
        orderBy: { createdAt: 'desc' },
        take: LIST_LIMIT,
        include: { tenant: { select: { name: true } }, payment: { select: { number: true } } },
      }),
    ]);
    const [establishments, users] = await Promise.all([
      this.prisma.establishment.findMany({ where: { id: { in: passes.map((pass) => pass.establishmentId) } }, select: { id: true, name: true } }),
      this.prisma.user.findMany({ where: { id: { in: passes.map((pass) => pass.requestedById) } }, select: { id: true, phone: true } }),
    ]);
    const establishmentName = new Map(establishments.map((row) => [row.id, row.name]));
    const phone = new Map(users.map((row) => [row.id, row.phone]));
    return {
      offers: offers.map((offer) => ({ ...toOfferView(offer), version: offer.version })),
      settings,
      passes: passes.map((pass) => ({
        ...toPassView(pass, now),
        tenantId: pass.tenantId,
        tenantName: pass.tenant.name,
        establishmentName: establishmentName.get(pass.establishmentId) ?? null,
        phone: phone.get(pass.requestedById) ?? null,
        receiptNumber: pass.payment?.number ?? null,
      })),
    };
  }

  /** R6 : reçu, début et fin dans la même transaction. */
  async confirm(adminId: string, passId: string, dto: ConfirmEventPassDto) {
    const now = new Date();
    const startsAt = parseStart(dto.startsAt, now);
    await this.change(passId, async (tx, pass, tenant) => {
      if (pass.confirmedAt) throw conflict('ALREADY_CONFIRMED', 'Ce paiement est déjà confirmé.');
      const endsAt = await this.assertSlot(tx, pass, startsAt, now);
      const number = await nextReceiptNumber(tx, now);
      await tx.eventPass.update({ where: { id: pass.id }, data: { confirmedAt: now, startsAt, endsAt } });
      await tx.subscriptionPayment.create({
        data: {
          tenantId: tenant.id,
          eventPassId: pass.id,
          number,
          listAmountMinor: pass.priceMinor,
          amountMinor: pass.priceMinor,
          method: dto.method,
          reference: dto.reference || null,
          months: 0,
          plan: tenant.plan,
          periodStart: startsAt,
          periodEnd: endsAt,
          previousPaidUntil: tenant.paidUntil,
          createdById: adminId,
        },
      });
      await this.log(tx, adminId, tenant.id, 'confirmed', undefined, null, { passId, number, amountMinor: pass.priceMinor, method: dto.method, startsAt, endsAt });
    });
    return this.list();
  }

  /** R11. */
  async reschedule(adminId: string, passId: string, dto: RescheduleEventPassDto) {
    const now = new Date();
    const startsAt = parseStart(dto.startsAt, now);
    await this.change(passId, async (tx, pass, tenant) => {
      if (passStatus(pass, now) !== 'scheduled') throw conflict('PASS_NOT_SCHEDULED', 'Seul un pass programmé et pas encore commencé se déplace.');
      const endsAt = await this.assertSlot(tx, pass, startsAt, now);
      await tx.eventPass.update({ where: { id: pass.id }, data: { startsAt, endsAt } });
      await tx.subscriptionPayment.update({ where: { eventPassId: pass.id }, data: { periodStart: startsAt, periodEnd: endsAt } });
      await this.log(tx, adminId, tenant.id, 'rescheduled', dto.reason, { startsAt: pass.startsAt }, { passId, startsAt, endsAt });
    });
    return this.list();
  }

  /** R11 : le remboursement éventuel se fait hors de TABILO. */
  async cancel(adminId: string, passId: string, reason: string) {
    const now = new Date();
    await this.change(passId, async (tx, pass, tenant) => {
      const status = passStatus(pass, now);
      if (status === 'expired') throw conflict('PASS_EXPIRED', 'Ce pass est terminé.');
      await tx.eventPass.update({ where: { id: pass.id }, data: { cancelledAt: now, cancelReason: reason } });
      await tx.subscriptionPayment.updateMany({ where: { eventPassId: pass.id }, data: { cancelledAt: now, cancelReason: reason } });
      if (status !== 'active' && !(await this.hasStartedPass(tx, tenant.id, now))) {
        await tx.tenant.update({ where: { id: tenant.id }, data: { eventMode: false } });
        await this.subscriptions.refreshState(tx, tenant.id, now, 'event_pass_cancelled');
      }
      await this.log(tx, adminId, tenant.id, 'cancelled', reason, { status }, { passId });
    });
    return this.list();
  }

  async updateOffer(adminId: string, key: string, dto: UpdateEventOfferDto) {
    const { reason, version, ...values } = dto;
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.eventOffer.findUnique({ where: { key } });
      if (!before) throw notFound('OFFER_NOT_FOUND', 'Pass introuvable.');
      const updated = await tx.eventOffer.updateMany({ where: { key, version }, data: { ...values, version: { increment: 1 }, updatedAt: new Date() } });
      if (updated.count !== 1) throw conflict('OFFER_CHANGED', 'Ce pass vient d’être modifié. Rechargez la page.');
      await this.log(tx, adminId, null, 'offer_updated', reason, toOfferView(before), { key, ...values });
    });
    return this.list();
  }

  async updateSettings(adminId: string, dto: UpdateEventSettingsDto) {
    const { reason, ...values } = dto;
    await this.prisma.$transaction(async (tx) => {
      const { maxPasses, windowDays } = await tx.eventPassSettings.findUniqueOrThrow({ where: { id: 1 } });
      await tx.eventPassSettings.update({ where: { id: 1 }, data: values });
      await this.log(tx, adminId, null, 'settings_updated', reason, { maxPasses, windowDays }, values);
    });
    return this.list();
  }

  /** Verrouille le compte, puis relit le pass : deux actions simultanées ne voient jamais le même état. */
  private async change(passId: string, work: (tx: Tx, pass: EventPass, tenant: Tenant) => Promise<void>): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.eventPass.findUnique({ where: { id: passId }, select: { tenantId: true } });
      if (!found) throw notFound('PASS_NOT_FOUND', 'Pass introuvable.');
      const tenant = await this.events.lockTenant(tx, found.tenantId);
      if (tenant.closedAt) throw conflict('ACCOUNT_CLOSED', 'Ce compte est fermé.');
      const pass = await tx.eventPass.findUniqueOrThrow({ where: { id: passId } });
      if (pass.cancelledAt) throw conflict('PASS_CANCELLED', 'Ce pass est annulé.');
      await work(tx, pass, tenant);
    });
  }

  /** R6 et R9 : renvoie la fin du pass. */
  private async assertSlot(tx: Tx, pass: EventPass, startsAt: Date, now: Date): Promise<Date> {
    const running = await tx.eventPass.findFirst({ where: { tenantId: pass.tenantId, id: { not: pass.id }, cancelledAt: null, endsAt: { gt: now } } });
    if (running && startsAt < running.endsAt!) throw unprocessable('PASS_OVERLAP', 'Le pass en cours n’est pas terminé à cette heure.');
    await this.events.assertUnderLimit(tx, pass.establishmentId, startsAt, pass.id);
    return new Date(startsAt.getTime() + pass.durationHours * HOUR_MS);
  }

  private async hasStartedPass(tx: Tx, tenantId: string, now: Date): Promise<boolean> {
    const started = await tx.eventPass.findMany({ where: { tenantId, startsAt: { lte: now } }, select: { startsAt: true, cancelledAt: true } });
    return started.some((pass) => !pass.cancelledAt || pass.cancelledAt >= pass.startsAt!);
  }

  /** R16 : journal de la plateforme et, pour un compte, le sien, sans le nom de l'administrateur. */
  private async log(tx: Tx, adminId: string, tenantId: string | null, event: string, reason: string | undefined, before: unknown, after: unknown) {
    const action = `platform.event_pass_${event}`;
    const json = (value: unknown) => (value === null ? Prisma.DbNull : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue));
    await tx.platformAuditLog.create({ data: { adminId, tenantId, action, reason: reason ?? null, before: json(before), after: json(after) } });
    if (tenantId) await this.audit.record({ action, tenantId, entityType: 'Tenant', entityId: tenantId, metadata: { reason: reason ?? null } }, tx);
  }
}

@ApiTags('Plateforme · Pass Événement')
@Public()
@UseGuards(PlatformGuard)
@Controller({ path: 'platform/event-passes', version: '1' })
export class PlatformEventPassesController {
  constructor(private readonly passes: PlatformEventPassesService) {}

  @Get()
  @ApiOperation({ summary: 'Spec 069 : pass demandés, offres et réglages' })
  list() {
    return this.passes.list();
  }

  @Put('offers/:key')
  @ApiOperation({ summary: 'Spec 069, R1 : modifier une offre ; les pass déjà demandés gardent leurs conditions' })
  updateOffer(@Req() req: FastifyRequest, @Param('key') key: string, @Body() dto: UpdateEventOfferDto) {
    return this.passes.updateOffer(adminOf(req).id, key, dto);
  }

  @Put('settings')
  @ApiOperation({ summary: 'Spec 069, R9 : nombre de pass sur une période glissante' })
  updateSettings(@Req() req: FastifyRequest, @Body() dto: UpdateEventSettingsDto) {
    return this.passes.updateSettings(adminOf(req).id, dto);
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 069, R6 : confirmer le paiement et fixer le début' })
  confirm(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmEventPassDto) {
    return this.passes.confirm(adminOf(req).id, id, dto);
  }

  @Post(':id/reschedule')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 069, R11 : déplacer un pass pas encore commencé' })
  reschedule(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RescheduleEventPassDto) {
    return this.passes.reschedule(adminOf(req).id, id, dto);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 069, R11 : annuler un pass et son reçu' })
  cancel(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelEventPassDto) {
    return this.passes.cancel(adminOf(req).id, id, dto.reason);
  }
}
