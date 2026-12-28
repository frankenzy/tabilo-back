import { Body, Controller, Get, HttpCode, Injectable, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PaymentMethod, Prisma, ReferralStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsDefined, IsEmail, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import type { FastifyRequest } from 'fastify';
import { Public } from '../../commons/decorators';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
import { IVORIAN_PHONE, IVORIAN_PHONE_MESSAGE, ivorianPhone } from '../../commons/utils/ivorian-phone';
import { rateLimit } from '../../commons/utils/rate-limit';
import { lockInfluencer, logPlatform, maskPhone, PayoutsService } from '../referrals/payouts';
import { ReferralsService } from '../referrals/referrals';
import { adminOf, ownerOf, PlatformGuard } from './platform-guard';

const MOBILE_MONEY = [PaymentMethod.wave, PaymentMethod.orange_money, PaymentMethod.mtn_momo, PaymentMethod.moov_money];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const emptyToUndefined = ({ value }: { value: unknown }) => (typeof value === 'string' && value.trim() === '' ? undefined : trim({ value }));
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);
const optionalEmail = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value);

export class InfluencerDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80)
  fullName: string;

  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(60)
  displayName: string;

  @ApiProperty({ example: '07 08 09 10 11' }) @Transform(ivorianPhone) @IsString() @Matches(IVORIAN_PHONE, { message: IVORIAN_PHONE_MESSAGE })
  phone: string;

  @ApiPropertyOptional() @Transform(optionalEmail) @IsOptional() @IsEmail() @MaxLength(160)
  email?: string;

  @ApiPropertyOptional({ description: 'Réseaux et nombre d’abonnés' }) @Transform(emptyToUndefined) @IsOptional() @IsString() @MaxLength(300)
  socials?: string;

  @ApiProperty({ enum: MOBILE_MONEY }) @IsIn(MOBILE_MONEY)
  payoutOperator: PaymentMethod;

  @ApiProperty() @Transform(ivorianPhone) @IsString() @Matches(IVORIAN_PHONE, { message: IVORIAN_PHONE_MESSAGE })
  payoutPhone: string;

  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80)
  payoutName: string;
}

class ReasonedDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, { message: 'Motif : 3 caractères au moins.' }) @MaxLength(200)
  reason: string;
}

export class InfluencerStatusDto extends ReasonedDto {
  @ApiProperty({ enum: ['active', 'suspended'] }) @IsIn(['active', 'suspended'])
  status: 'active' | 'suspended';
}

export class CreateCodeDto {
  @ApiProperty({ example: 'AWA20' }) @Transform(upper) @Matches(/^[A-Z0-9]{4,12}$/, { message: 'Code : 4 à 12 lettres ou chiffres.' })
  code: string;

  @ApiPropertyOptional({ example: 'TikTok' }) @Transform(emptyToUndefined) @IsOptional() @IsString() @MaxLength(40)
  label?: string;

  @ApiPropertyOptional({ description: '2000 = 20 %' }) @IsOptional() @IsInt() @Min(0) @Max(5000)
  customRateBps?: number;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(60)
  customDurationMonths?: number;

  @ApiPropertyOptional() @IsOptional() @IsDateString()
  expiresAt?: string;
}

export class CreateInfluencerDto extends InfluencerDto {
  @ApiProperty({ type: CreateCodeDto }) @IsDefined({ message: 'Code requis.' }) @ValidateNested() @Type(() => CreateCodeDto)
  firstCode: CreateCodeDto;
}

export class CodeActiveDto {
  @ApiProperty() @IsBoolean()
  isActive: boolean;
}

export class ReferralsQuery {
  @ApiPropertyOptional({ enum: ReferralStatus }) @IsOptional() @IsEnum(ReferralStatus)
  status?: ReferralStatus;
}

export class AttachReferralDto extends ReasonedDto {
  @ApiProperty() @IsUUID()
  tenantId: string;

  @ApiProperty() @Transform(upper) @IsString() @MaxLength(12)
  code: string;
}

export class ReviewReferralDto extends ReasonedDto {
  @ApiProperty() @IsBoolean()
  accept: boolean;
}

export class PayoutPeriodDto {
  @ApiProperty({ example: '2027-01' }) @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'Mois : AAAA-MM.' })
  period: string;
}

export class ApprovePayoutDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128)
  password: string;
}

export class PayPayoutDto extends ApprovePayoutDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, { message: 'Référence du transfert requise.' }) @MaxLength(80)
  transactionRef: string;
}

export class ReferralSettingsDto {
  @ApiProperty() @IsInt() @Min(0) @Max(5000)
  rateBps: number;

  @ApiProperty() @IsInt() @Min(1) @Max(60)
  durationMonths: number;

  @ApiProperty() @IsInt() @Min(0) @Max(5000)
  discountRateBps: number;

  @ApiProperty() @IsInt() @Min(0) @Max(5000)
  withholdingRateBps: number;

  @ApiProperty() @IsInt() @Min(1) @Max(365)
  linkMemoryDays: number;

  @ApiProperty() @IsInt() @Min(0) @Max(90)
  holdDays: number;

  @ApiProperty() @IsInt() @Min(1) @Max(1_000_000)
  minPayoutMinor: number;
}

const isDuplicate = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

@Injectable()
export class PlatformReferralsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly referrals: ReferralsService,
    private readonly payouts: PayoutsService,
  ) {}

  async influencers() {
    const [rows, referrals, commissions] = await Promise.all([
      this.prisma.influencer.findMany({ include: { codes: { orderBy: { createdAt: 'asc' } } }, orderBy: { createdAt: 'desc' } }),
      this.prisma.referral.findMany({ select: { influencerId: true, firstPaidAt: true } }),
      this.prisma.commission.groupBy({ by: ['influencerId', 'status'], _sum: { amountMinor: true } }),
    ]);
    return rows.map(({ codes, createdAt, ...row }) => {
      const own = referrals.filter((referral) => referral.influencerId === row.id);
      const sum = (status: string) => commissions.find((group) => group.influencerId === row.id && group.status === status)?._sum.amountMinor ?? 0;
      return {
        id: row.id, fullName: row.fullName, displayName: row.displayName, phone: row.phone, email: row.email, socials: row.socials,
        payoutOperator: row.payoutOperator, payoutPhone: row.payoutPhone, payoutName: row.payoutName, status: row.status,
        createdAt: createdAt.toISOString(),
        codes: codes.map((code) => ({
          id: code.id, code: code.code, label: code.label, customRateBps: code.customRateBps, customDurationMonths: code.customDurationMonths,
          isActive: code.isActive, expiresAt: code.expiresAt?.toISOString() ?? null,
        })),
        signedUp: own.length,
        paying: own.filter((referral) => referral.firstPaidAt).length,
        pendingMinor: sum('pending'),
        approvedMinor: sum('approved'),
        paidMinor: sum('paid'),
      };
    });
  }

  /** R22 : fiche et premier code ensemble, ou rien. */
  async createInfluencer(adminId: string, { firstCode, ...profile }: CreateInfluencerDto) {
    await this.rejectDuplicates(() =>
      this.prisma.$transaction(async (tx) => {
        const created = await tx.influencer.create({ data: { ...profile, status: 'active' } });
        await logPlatform(tx, adminId, 'influencer_created', { influencerId: created.id, payoutPhone: maskPhone(profile.payoutPhone) });
        await this.addCode(tx, adminId, created.id, firstCode);
      }),
    );
    return this.influencers();
  }

  /** R19 : un nouveau compte Mobile Money bloque les versements, et ceux déjà préparés sont à revalider avec ce compte. */
  async updateInfluencer(adminId: string, id: string, dto: InfluencerDto, now = new Date()) {
    await this.rejectDuplicates(() =>
      this.prisma.$transaction(async (tx) => {
        await lockInfluencer(tx, id);
        const before = await tx.influencer.findUnique({ where: { id } });
        if (!before) throw notFound('INFLUENCER_NOT_FOUND', 'Influenceur introuvable.');
        const accountChanged = before.payoutPhone !== dto.payoutPhone || before.payoutOperator !== dto.payoutOperator;
        await tx.influencer.update({
          where: { id },
          data: { ...dto, email: dto.email ?? null, socials: dto.socials ?? null, ...(accountChanged ? { payoutChangedAt: now } : {}) },
        });
        if (accountChanged) {
          await tx.payout.updateMany({
            where: { influencerId: id, status: { not: 'paid' } },
            data: { operator: dto.payoutOperator, phone: dto.payoutPhone, accountName: dto.payoutName, status: 'draft', approvedById: null, approvedAt: null },
          });
        }
        await logPlatform(tx, adminId, accountChanged ? 'payout_account_changed' : 'influencer_updated', {
          influencerId: id, payoutPhoneBefore: maskPhone(before.payoutPhone), payoutPhone: maskPhone(dto.payoutPhone), payoutOperator: dto.payoutOperator,
        });
      }),
    );
    return this.influencers();
  }

  async setInfluencerStatus(adminId: string, id: string, dto: InfluencerStatusDto) {
    await this.prisma.$transaction(async (tx) => {
      await lockInfluencer(tx, id);
      const updated = await tx.influencer.updateMany({ where: { id }, data: { status: dto.status } });
      if (updated.count === 0) throw notFound('INFLUENCER_NOT_FOUND', 'Influenceur introuvable.');
      await logPlatform(tx, adminId, dto.status === 'active' ? 'influencer_activated' : 'influencer_suspended', { influencerId: id }, dto.reason);
    });
    return this.influencers();
  }

  async createCode(adminId: string, influencerId: string, dto: CreateCodeDto) {
    const influencer = await this.prisma.influencer.findUnique({ where: { id: influencerId }, select: { id: true } });
    if (!influencer) throw notFound('INFLUENCER_NOT_FOUND', 'Influenceur introuvable.');
    await this.prisma.$transaction((tx) => this.addCode(tx, adminId, influencerId, dto));
    return this.influencers();
  }

  async setCodeActive(adminId: string, codeId: string, isActive: boolean) {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.referralCode.updateMany({ where: { id: codeId }, data: { isActive } });
      if (updated.count === 0) throw notFound('CODE_NOT_FOUND', 'Code introuvable.');
      await logPlatform(tx, adminId, isActive ? 'code_enabled' : 'code_disabled', { codeId });
    });
    return this.influencers();
  }

  async list(query: ReferralsQuery) {
    const rows = await this.prisma.referral.findMany({
      where: { status: query.status },
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: {
        tenant: { select: { name: true, plan: true } }, code: { select: { code: true } }, influencer: { select: { displayName: true } },
        commissions: { where: { status: { not: 'cancelled' } }, select: { amountMinor: true } },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      tenantName: row.tenant.name,
      influencerName: row.influencer.displayName,
      code: row.code.code,
      source: row.source,
      status: row.status,
      reviewReason: row.reviewReason,
      rateBps: row.rateBps,
      createdAt: row.createdAt.toISOString(),
      firstPaidAt: row.firstPaidAt?.toISOString() ?? null,
      endsAt: row.endsAt?.toISOString() ?? null,
      earnedMinor: row.commissions.reduce((total, commission) => total + commission.amountMinor, 0),
    }));
  }

  /** R6. */
  async attach(adminId: string, dto: AttachReferralDto) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: dto.tenantId }, select: { id: true } });
    if (!tenant) throw notFound('TENANT_NOT_FOUND', 'Compte introuvable.');
    try {
      await this.prisma.$transaction(async (tx) => {
        const code = await this.referrals.findValidCode(tx, dto.code);
        if (!code) throw unprocessable('CODE_INVALID', 'Ce code n’est pas valide.');
        const pastPayments = await tx.subscriptionPayment.count({ where: { tenantId: dto.tenantId, cancelledAt: null, eventPassId: null } });
        await this.referrals.create(tx, dto.tenantId, code, 'admin', { withoutDiscount: pastPayments > 0 });
        await logPlatform(tx, adminId, 'attached', { code: code.code }, dto.reason, dto.tenantId);
      });
    } catch (error) {
      if (isDuplicate(error)) throw conflict('ALREADY_REFERRED', 'Ce restaurant a déjà un parrainage.');
      throw error;
    }
    return this.list({});
  }

  /** R7 : décision sur un parrainage « à vérifier ». */
  async review(adminId: string, id: string, dto: ReviewReferralDto) {
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.referral.findUnique({ where: { id }, select: { influencerId: true } });
      if (!found) throw notFound('REFERRAL_NOT_FOUND', 'Parrainage introuvable.');
      await lockInfluencer(tx, found.influencerId);
      const referral = await tx.referral.findUniqueOrThrow({ where: { id }, include: { commissions: { select: { id: true } } } });
      if (referral.status !== 'under_review') throw conflict('REFERRAL_ALREADY_REVIEWED', 'Ce parrainage n’est plus à vérifier.');
      const accepted = referral.firstPaidAt ? 'active' : 'signed_up';
      await tx.referral.update({ where: { id }, data: { status: dto.accept ? accepted : 'rejected', reviewReason: dto.accept ? null : dto.reason } });
      if (!dto.accept) await this.payouts.cancelUnpaid(tx, referral.commissions.map((commission) => commission.id));
      await logPlatform(tx, adminId, dto.accept ? 'accepted' : 'rejected', { referralId: id }, dto.reason, referral.tenantId);
    });
    return this.list({});
  }

  async settings() {
    const { rateBps, durationMonths, discountRateBps, withholdingRateBps, linkMemoryDays, holdDays, minPayoutMinor } =
      await this.prisma.referralSettings.findUniqueOrThrow({ where: { id: 1 } });
    return { rateBps, durationMonths, discountRateBps, withholdingRateBps, linkMemoryDays, holdDays, minPayoutMinor };
  }

  async updateSettings(adminId: string, dto: ReferralSettingsDto) {
    const before = await this.settings();
    await this.prisma.$transaction(async (tx) => {
      await tx.referralSettings.update({ where: { id: 1 }, data: { ...dto, updatedById: adminId, updatedAt: new Date() } });
      await logPlatform(tx, adminId, 'settings_changed', { before, after: { ...dto } });
    });
    return this.settings();
  }

  private async addCode(tx: Prisma.TransactionClient, adminId: string, influencerId: string, dto: CreateCodeDto): Promise<void> {
    try {
      await tx.referralCode.create({ data: { ...dto, influencerId, expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null } });
    } catch (error) {
      if (isDuplicate(error)) throw conflict('CODE_TAKEN', 'Ce code existe déjà, et un code n’est jamais réattribué.');
      throw error;
    }
    await logPlatform(tx, adminId, 'code_created', { influencerId, ...dto });
  }

  private async rejectDuplicates(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (isDuplicate(error)) throw conflict('INFLUENCER_EXISTS', 'Un influenceur a déjà ce téléphone ou cet e-mail.');
      throw error;
    }
  }
}

@ApiTags('Plateforme')
@Public()
@UseGuards(PlatformGuard)
@Controller({ path: 'platform/referrals', version: '1' })
export class PlatformReferralsController {
  constructor(
    private readonly service: PlatformReferralsService,
    private readonly payouts: PayoutsService,
  ) {}

  @Get('influencers')
  @ApiOperation({ summary: 'Spec 059 : influenceurs, codes et gains' })
  influencers() {
    return this.service.influencers();
  }

  @Post('influencers')
  createInfluencer(@Req() req: FastifyRequest, @Body() dto: CreateInfluencerDto) {
    return this.service.createInfluencer(adminOf(req).id, dto);
  }

  @Put('influencers/:id')
  updateInfluencer(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: InfluencerDto) {
    return this.service.updateInfluencer(adminOf(req).id, id, dto);
  }

  @Post('influencers/:id/status')
  @HttpCode(200)
  setInfluencerStatus(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: InfluencerStatusDto) {
    return this.service.setInfluencerStatus(adminOf(req).id, id, dto);
  }

  @Post('influencers/:id/codes')
  createCode(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateCodeDto) {
    return this.service.createCode(adminOf(req).id, id, dto);
  }

  @Post('codes/:id/active')
  @HttpCode(200)
  setCodeActive(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CodeActiveDto) {
    return this.service.setCodeActive(adminOf(req).id, id, dto.isActive);
  }

  @Get('links')
  @ApiOperation({ summary: 'Spec 059 : restaurants parrainés' })
  list(@Query() query: ReferralsQuery) {
    return this.service.list(query);
  }

  @Post('links')
  attach(@Req() req: FastifyRequest, @Body() dto: AttachReferralDto) {
    return this.service.attach(adminOf(req).id, dto);
  }

  @Post('links/:id/review')
  @HttpCode(200)
  review(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewReferralDto) {
    return this.service.review(adminOf(req).id, id, dto);
  }

  @Get('payouts')
  listPayouts(@Query() query: PayoutPeriodDto) {
    return this.payouts.list(query.period);
  }

  @Post('payouts/prepare')
  @HttpCode(200)
  prepare(@Req() req: FastifyRequest, @Body() dto: PayoutPeriodDto) {
    return this.payouts.prepare(adminOf(req).id, dto.period);
  }

  @Post('payouts/:id/approve')
  @HttpCode(200)
  @Throttle(rateLimit(30, 900_000))
  approve(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApprovePayoutDto) {
    return this.payouts.approve(ownerOf(req).id, id, dto.password);
  }

  @Post('payouts/:id/pay')
  @HttpCode(200)
  @Throttle(rateLimit(30, 900_000))
  pay(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PayPayoutDto) {
    return this.payouts.markPaid(ownerOf(req).id, id, dto.password, dto.transactionRef);
  }

  @Post('payouts/:id/fail')
  @HttpCode(200)
  fail(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonedDto) {
    return this.payouts.markFailed(ownerOf(req).id, id, dto.reason);
  }

  @Get('settings')
  settings() {
    return this.service.settings();
  }

  @Put('settings')
  updateSettings(@Req() req: FastifyRequest, @Body() dto: ReferralSettingsDto) {
    return this.service.updateSettings(ownerOf(req).id, dto);
  }
}
