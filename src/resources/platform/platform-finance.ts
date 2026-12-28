import { Body, Controller, Get, HttpCode, Injectable, Param, ParseEnumPipe, ParseUUIDPipe, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags, OmitType } from '@nestjs/swagger';
import { FinanceCategory, FinanceEntryKind, PaymentMethod, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../../commons/decorators';
import { PrismaService, type Tx } from '../../commons/prisma/prisma.service';
import { PlanCatalogService } from '../../commons/services/plan-catalog.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
import { xlsx, type Cell } from '../../commons/utils/xlsx';
import { IMAGE_SIGNATURES } from '../menu/menu.service';
import { accountStateFor, ANY_PAYMENT, RECEIPT_INCLUDE, whereState } from '../subscription/subscription';
import { adminOf, PlatformGuard } from './platform-guard';

const DAY_MS = 86_400_000;
const RECEIVABLE_DAYS = 30;
const DEFAULT_OPENING_DATE = '2026-01-01';
export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const ATTACHMENT_SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  ...IMAGE_SIGNATURES,
  'application/pdf': (bytes) => bytes.subarray(0, 5).toString('ascii') === '%PDF-',
};

export const EXPENSE_CATEGORIES: FinanceCategory[] = ['hosting', 'telecom', 'equipment', 'marketing', 'transport', 'salaries', 'fees', 'legal', 'other'];
export const INCOME_CATEGORIES: FinanceCategory[] = ['contribution', 'grant', 'service', 'other_income'];
const ACCOUNTS = Object.values(PaymentMethod);

const CATEGORY_LABELS: Record<FinanceCategory, string> = {
  hosting: 'Hébergement et logiciels',
  telecom: 'Télécoms et internet',
  equipment: 'Matériel et impression',
  marketing: 'Marketing et publicité',
  transport: 'Transport et déplacements',
  salaries: 'Rémunérations',
  fees: 'Frais financiers',
  legal: 'Juridique et administratif',
  other: 'Autres',
  contribution: 'Apport personnel',
  grant: 'Subvention',
  service: 'Prestation',
  other_income: 'Autre recette',
};
const ACCOUNT_LABELS: Record<PaymentMethod, string> = {
  cash: 'Espèces',
  orange_money: 'Orange Money',
  mtn_momo: 'MTN MoMo',
  moov_money: 'Moov Money',
  wave: 'Wave',
  bank_transfer: 'Banque',
};

const PERIOD_PATTERN = /^\d{4}(-(0[1-9]|1[0-2]))?$/;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const emptyToUndefined = ({ value }: { value: unknown }) => (typeof value === 'string' && value.trim() === '' ? undefined : trim({ value }));

const monthKey = (date: Date) => date.toISOString().slice(0, 7);
const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const fromDay = (day: string) => new Date(`${day}T00:00:00.000Z`);
const monthStart = (month: string) => new Date(`${month}-01T00:00:00.000Z`);
const addMonths = (month: string, offset: number) => {
  const start = monthStart(month);
  return monthKey(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + offset, 1)));
};

export interface Period {
  key: string;
  start: Date;
  /** Exclusif. */
  end: Date;
  /** Mois couverts par la période. */
  months: string[];
  /** R12 : les 12 mois qui se terminent par le mois choisi (ou les 12 mois de l'année). */
  chartMonths: string[];
}

/** R11 : `AAAA-MM` pour un mois, `AAAA` pour une année civile, en UTC (fuseau d'Abidjan). */
export function parsePeriod(key: string): Period {
  if (key.length === 4) {
    const months = Array.from({ length: 12 }, (_, index) => `${key}-${String(index + 1).padStart(2, '0')}`);
    return { key, start: monthStart(months[0]), end: monthStart(addMonths(months[11], 1)), months, chartMonths: months };
  }
  return {
    key,
    start: monthStart(key),
    end: monthStart(addMonths(key, 1)),
    months: [key],
    chartMonths: Array.from({ length: 12 }, (_, index) => addMonths(key, index - 11)),
  };
}

export class PeriodQuery {
  @ApiProperty({ example: '2026-12', description: '`AAAA-MM` ou `AAAA`' }) @Matches(PERIOD_PATTERN, { message: 'Période : AAAA-MM ou AAAA.' })
  period: string;
}

export class EntriesQuery extends PeriodQuery {
  @ApiPropertyOptional({ enum: FinanceEntryKind }) @IsOptional() @IsEnum(FinanceEntryKind)
  kind?: FinanceEntryKind;

  @ApiPropertyOptional({ enum: PaymentMethod }) @IsOptional() @IsEnum(PaymentMethod)
  account?: PaymentMethod;

  @ApiPropertyOptional({ enum: FinanceCategory }) @IsOptional() @IsEnum(FinanceCategory)
  category?: FinanceCategory;
}

export class PaymentsQuery extends PeriodQuery {
  @ApiPropertyOptional({ enum: PaymentMethod }) @IsOptional() @IsEnum(PaymentMethod)
  account?: PaymentMethod;
}

const amountRule = { message: 'Montant : un nombre entier de F CFA, 1 au moins.' };
const dateRule = { message: 'Date : AAAA-MM-JJ.' };
const reasonRule = { message: 'Motif : 3 caractères au moins.' };

/** R5 et R6 bis : les champs d'une dépense ou d'une autre entrée. */
export class EntryValuesDto {
  @ApiProperty({ enum: FinanceEntryKind }) @IsEnum(FinanceEntryKind)
  kind: FinanceEntryKind;

  @ApiProperty() @IsInt(amountRule) @Min(1, amountRule) @Max(1_000_000_000, amountRule)
  amountMinor: number;

  @ApiProperty({ example: '2026-12-19' }) @Matches(DATE_PATTERN, dateRule)
  date: string;

  @ApiProperty({ enum: FinanceCategory }) @IsEnum(FinanceCategory, { message: 'Catégorie inconnue.' })
  category: FinanceCategory;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod, { message: 'Caisse inconnue.' })
  account: PaymentMethod;

  @ApiProperty() @Transform(trim) @IsString() @MinLength(2, { message: 'Libellé : 2 caractères au moins.' }) @MaxLength(120, { message: 'Libellé : 120 caractères au plus.' })
  label: string;

  @ApiPropertyOptional() @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(120)
  supplier?: string;

  @ApiPropertyOptional() @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(500)
  note?: string;
}

export class CreateEntryDto extends EntryValuesDto {
  @ApiPropertyOptional({ description: 'R10 : charge récurrente confirmée' }) @IsOptional() @IsUUID()
  recurringId?: string;

  @ApiPropertyOptional({ example: '2026-12' }) @IsOptional() @Matches(MONTH_PATTERN)
  recurringMonth?: string;
}

export class UpdateEntryDto extends OmitType(EntryValuesDto, ['kind'] as const) {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, reasonRule) @MaxLength(200)
  reason: string;

  @ApiProperty({ description: 'Version lue' }) @IsInt() @Min(1)
  version: number;
}

export class FinanceReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, reasonRule) @MaxLength(200)
  reason: string;
}

export class OpeningBalanceDto extends FinanceReasonDto {
  @ApiProperty() @IsInt(amountRule) @Min(-1_000_000_000) @Max(1_000_000_000)
  amountMinor: number;

  @ApiProperty({ example: '2026-12-01' }) @Matches(DATE_PATTERN, dateRule)
  date: string;
}

export class TransferDto {
  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod, { message: 'Caisse inconnue.' })
  fromAccount: PaymentMethod;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod, { message: 'Caisse inconnue.' })
  toAccount: PaymentMethod;

  @ApiProperty() @IsInt(amountRule) @Min(1, amountRule) @Max(1_000_000_000, amountRule)
  amountMinor: number;

  @ApiPropertyOptional() @IsOptional() @IsInt({ message: 'Frais : un nombre entier de F CFA.' }) @Min(0) @Max(1_000_000_000)
  feeMinor?: number;

  @ApiProperty({ example: '2026-12-19' }) @Matches(DATE_PATTERN, dateRule)
  date: string;

  @ApiPropertyOptional() @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(500)
  note?: string;
}

export class RecurringDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2, { message: 'Libellé : 2 caractères au moins.' }) @MaxLength(120)
  label: string;

  @ApiProperty({ enum: EXPENSE_CATEGORIES }) @IsIn(EXPENSE_CATEGORIES, { message: 'Catégorie de dépense inconnue.' })
  category: FinanceCategory;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod, { message: 'Caisse inconnue.' })
  account: PaymentMethod;

  @ApiProperty() @IsInt(amountRule) @Min(1, amountRule) @Max(1_000_000_000, amountRule)
  amountMinor: number;

  @ApiPropertyOptional() @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(120)
  supplier?: string;

  @ApiProperty({ minimum: 1, maximum: 28 }) @IsInt({ message: 'Jour : de 1 à 28.' }) @Min(1, { message: 'Jour : de 1 à 28.' }) @Max(28, { message: 'Jour : de 1 à 28.' })
  dayOfMonth: number;
}

export class SkipMonthDto {
  @ApiProperty({ example: '2026-12' }) @Matches(MONTH_PATTERN, { message: 'Mois : AAAA-MM.' })
  month: string;
}

const ENTRY_INCLUDE = { attachment: { select: { mime: true, size: true } } } as const;
type EntryRow = Prisma.FinanceEntryGetPayload<{ include: typeof ENTRY_INCLUDE }>;
type TransferRow = Prisma.FinanceTransferGetPayload<object>;

interface Proposal {
  recurringId: string;
  month: string;
  dueDate: string;
  label: string;
  category: FinanceCategory;
  account: PaymentMethod;
  amountMinor: number;
  supplier: string | null;
}

/** Spec 057 : finance de la plateforme. Tout se calcule à la lecture, comme le tableau de bord (spec 050). */
@Injectable()
export class PlatformFinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
  ) {}

  /** P1 : encaissé, dépensé, résultat, 12 mois, répartition, trésorerie et à encaisser. */
  async overview(periodKey: string, now = new Date()) {
    const period = parsePeriod(periodKey);
    const chart = parsePeriod(period.chartMonths[0]);
    const from = new Date(Math.min(period.start.getTime(), chart.start.getTime()));
    const [payments, entries, balances, receivables] = await Promise.all([
      this.prisma.subscriptionPayment.findMany({ where: { cancelledAt: null, createdAt: { gte: from, lt: period.end } }, select: { amountMinor: true, createdAt: true, eventPassId: true } }),
      this.prisma.financeEntry.findMany({ where: { cancelledAt: null, date: { gte: from, lt: period.end } }, select: { kind: true, category: true, amountMinor: true, date: true } }),
      this.balances(now),
      this.receivables(now),
    ]);
    const byMonth = new Map([...new Set([...period.months, ...period.chartMonths])].map((month) => [month, { subscriptionsMinor: 0, eventsMinor: 0, otherMinor: 0, spentMinor: 0 }]));
    const byCategory = new Map<FinanceCategory, number>();
    for (const payment of payments) {
      const row = byMonth.get(monthKey(payment.createdAt));
      if (row) row[payment.eventPassId ? 'eventsMinor' : 'subscriptionsMinor'] += payment.amountMinor;
    }
    for (const entry of entries) {
      const row = byMonth.get(monthKey(entry.date));
      if (!row) continue;
      if (entry.kind === 'expense') {
        row.spentMinor += entry.amountMinor;
        if (period.months.includes(monthKey(entry.date))) byCategory.set(entry.category, (byCategory.get(entry.category) ?? 0) + entry.amountMinor);
      } else if (entry.category !== 'contribution') {
        row.otherMinor += entry.amountMinor;
      }
    }
    const sum = (field: 'subscriptionsMinor' | 'eventsMinor' | 'otherMinor' | 'spentMinor') => period.months.reduce((total, month) => total + byMonth.get(month)![field], 0);
    const subscriptionsMinor = sum('subscriptionsMinor');
    const eventsMinor = sum('eventsMinor');
    const otherMinor = sum('otherMinor');
    const spentMinor = sum('spentMinor');
    const totalMinor = subscriptionsMinor + eventsMinor + otherMinor;
    return {
      period: period.key,
      collected: { subscriptionsMinor, eventsMinor, otherMinor, totalMinor },
      spentMinor,
      resultMinor: totalMinor - spentMinor,
      months: period.chartMonths.map((month) => {
        const row = byMonth.get(month)!;
        const collectedMinor = row.subscriptionsMinor + row.eventsMinor + row.otherMinor;
        return { month, collectedMinor, spentMinor: row.spentMinor, resultMinor: collectedMinor - row.spentMinor };
      }),
      byCategory: [...byCategory]
        .map(([category, amountMinor]) => ({ category, amountMinor, percent: Math.round((amountMinor / spentMinor) * 100) }))
        .sort((a, b) => b.amountMinor - a.amountMinor),
      treasuryMinor: balances.totalMinor,
      receivables: {
        upcomingMinor: receivables.upcomingMinor,
        upcomingCount: receivables.upcoming.length,
        overdueMinor: receivables.overdueMinor,
        overdueCount: receivables.overdue.length,
      },
    };
  }

  /** R15 : dépenses et autres entrées de la période, filtrées ; R10 : propositions à confirmer, quelle que soit la période. */
  async entries(query: EntriesQuery, now = new Date()) {
    const period = parsePeriod(query.period);
    const rows = await this.prisma.financeEntry.findMany({
      where: {
        date: { gte: period.start, lt: period.end },
        ...(query.kind && { kind: query.kind }),
        ...(query.account && { account: query.account }),
        ...(query.category && { category: query.category }),
      },
      include: ENTRY_INCLUDE,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    const authors = await this.adminNames(rows.map((row) => row.createdById));
    return {
      pending: await this.proposals(now),
      items: rows.map((row) => this.toEntryView(row, authors)),
      totalMinor: rows.filter((row) => !row.cancelledAt).reduce((total, row) => total + row.amountMinor, 0),
    };
  }

  /** R15 : paiements d'abonnement et de pass de la période ; chacun mène au compte et à son reçu. */
  async payments(query: PaymentsQuery) {
    const period = parsePeriod(query.period);
    const rows = await this.prisma.subscriptionPayment.findMany({
      where: { createdAt: { gte: period.start, lt: period.end }, ...(query.account && { method: query.account }) },
      include: RECEIPT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return {
      items: rows.map((row) => ({
        id: row.id,
        number: row.number,
        tenantId: row.tenantId,
        tenantName: row.tenant.name,
        amountMinor: row.amountMinor,
        account: row.method,
        plan: row.plan,
        months: row.months,
        eventPassName: row.eventPass?.name ?? null,
        createdAt: row.createdAt.toISOString(),
        cancelledAt: row.cancelledAt?.toISOString() ?? null,
        cancelReason: row.cancelReason,
      })),
      totalMinor: rows.filter((row) => !row.cancelledAt).reduce((total, row) => total + row.amountMinor, 0),
    };
  }

  /** P2, P7, R5, R6 bis, R10 : nouvelle dépense, autre entrée, ou confirmation d'une charge récurrente. */
  async createEntry(adminId: string, dto: CreateEntryDto, now = new Date()) {
    this.assertCategory(dto.kind, dto.category);
    this.assertNotFuture(dto.date, now);
    if (dto.recurringId || dto.recurringMonth) await this.assertProposal(dto, now);
    try {
      const entry = await this.prisma.$transaction(async (tx) => {
        const created = await tx.financeEntry.create({
          data: {
            kind: dto.kind, amountMinor: dto.amountMinor, date: fromDay(dto.date), category: dto.category, account: dto.account, label: dto.label,
            supplier: dto.supplier ?? null, note: dto.note ?? null, recurringId: dto.recurringId ?? null, recurringMonth: dto.recurringMonth ?? null, createdById: adminId,
          },
          include: ENTRY_INCLUDE,
        });
        await this.journal(tx, adminId, 'entry.created', null, null, this.snapshot(created));
        return created;
      });
      return this.toEntryView(entry, await this.adminNames([adminId]));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw conflict('RECURRING_ALREADY_CONFIRMED', 'Cette charge est déjà confirmée pour ce mois.');
      }
      throw error;
    }
  }

  /** P8, R7 : correction motivée, sur la version lue. */
  async updateEntry(adminId: string, id: string, dto: UpdateEntryDto, now = new Date()) {
    const before = await this.editableEntry(id);
    this.assertCategory(before.kind, dto.category);
    this.assertNotFuture(dto.date, now);
    const entry = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.financeEntry.updateMany({
        where: { id, version: dto.version, cancelledAt: null },
        data: {
          amountMinor: dto.amountMinor, date: fromDay(dto.date), category: dto.category, account: dto.account, label: dto.label,
          supplier: dto.supplier ?? null, note: dto.note ?? null, version: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw conflict('ENTRY_CHANGED', 'Cette ligne vient d’être modifiée par quelqu’un d’autre. Relisez-la avant de la corriger.');
      const after = await tx.financeEntry.findUniqueOrThrow({ where: { id }, include: ENTRY_INCLUDE });
      await this.journal(tx, adminId, 'entry.updated', dto.reason, this.snapshot(before), this.snapshot(after));
      return after;
    });
    return this.toEntryView(entry, await this.adminNames([entry.createdById]));
  }

  /** R8 : une ligne annulée reste, barrée, et ne compte plus. */
  async cancelEntry(adminId: string, id: string, reason: string) {
    const before = await this.editableEntry(id);
    const entry = await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.financeEntry.update({ where: { id }, data: { cancelledAt: new Date(), cancelReason: reason, version: { increment: 1 } }, include: ENTRY_INCLUDE });
      await this.journal(tx, adminId, 'entry.cancelled', reason, this.snapshot(before), this.snapshot(cancelled));
      return cancelled;
    });
    return this.toEntryView(entry, await this.adminNames([entry.createdById]));
  }

  /** R5 : justificatif d'au plus 5 Mo, type vérifié sur le contenu ; il remplace le précédent. */
  async setAttachment(adminId: string, id: string, mime: string, body: unknown) {
    const entry = await this.prisma.financeEntry.findUnique({ where: { id }, select: { id: true } });
    if (!entry) throw notFound('ENTRY_NOT_FOUND', 'Ligne introuvable.');
    const bytes = Buffer.isBuffer(body) ? body : null;
    const matches = ATTACHMENT_SIGNATURES[mime];
    if (!bytes || bytes.length === 0 || !matches || !matches(bytes)) {
      throw unprocessable('ATTACHMENT_TYPE_UNSUPPORTED', 'Justificatif : photo JPEG, PNG ou WebP, ou PDF.');
    }
    await this.prisma.$transaction(async (tx) => {
      const data = { mime, data: new Uint8Array(bytes), size: bytes.length, createdAt: new Date() };
      await tx.financeAttachment.upsert({ where: { entryId: id }, create: { entryId: id, ...data }, update: data });
      await this.journal(tx, adminId, 'entry.attachment_added', null, null, { entryId: id, mime, size: bytes.length });
    });
    return { mime, size: bytes.length };
  }

  async attachment(id: string) {
    const attachment = await this.prisma.financeAttachment.findUnique({ where: { entryId: id } });
    if (!attachment) throw notFound('ATTACHMENT_NOT_FOUND', 'Aucun justificatif.');
    return { mime: attachment.mime, data: Buffer.from(attachment.data) };
  }

  /** P4, R3, R4 : solde de chaque caisse et virements de la période. */
  async treasury(periodKey: string, now = new Date()) {
    const period = parsePeriod(periodKey);
    const [balances, transfers] = await Promise.all([
      this.balances(now),
      this.prisma.financeTransfer.findMany({ where: { date: { gte: period.start, lt: period.end } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] }),
    ]);
    const authors = await this.adminNames(transfers.map((transfer) => transfer.createdById));
    return { ...balances, transfers: transfers.map((transfer) => this.toTransferView(transfer, authors)) };
  }

  /** R3 : nouveau solde de départ, motivé et journalisé. */
  async setOpeningBalance(adminId: string, account: PaymentMethod, dto: OpeningBalanceDto, now = new Date()) {
    this.assertNotFuture(dto.date, now);
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.financeOpeningBalance.findUnique({ where: { account } });
      const data = { amountMinor: dto.amountMinor, date: fromDay(dto.date), updatedById: adminId, updatedAt: new Date() };
      const after = await tx.financeOpeningBalance.upsert({ where: { account }, create: { account, ...data }, update: data });
      const view = (row: typeof after | null) => row && { account: row.account, amountMinor: row.amountMinor, date: dayKey(row.date) };
      await this.journal(tx, adminId, 'opening_balance.updated', dto.reason, view(before), view(after));
    });
    return this.balances(now);
  }

  /** P4, R9 : les frais deviennent une dépense « Frais financiers » de la caisse de départ. */
  async createTransfer(adminId: string, dto: TransferDto, now = new Date()) {
    if (dto.fromAccount === dto.toAccount) throw unprocessable('SAME_ACCOUNT', 'Choisissez deux caisses différentes.');
    this.assertNotFuture(dto.date, now);
    const feeMinor = dto.feeMinor ?? 0;
    const transfer = await this.prisma.$transaction(async (tx) => {
      const created = await tx.financeTransfer.create({
        data: { fromAccount: dto.fromAccount, toAccount: dto.toAccount, amountMinor: dto.amountMinor, feeMinor, date: fromDay(dto.date), note: dto.note ?? null, createdById: adminId },
      });
      if (feeMinor > 0) {
        await tx.financeEntry.create({
          data: {
            kind: 'expense', amountMinor: feeMinor, date: created.date, category: 'fees', account: dto.fromAccount, transferId: created.id, createdById: adminId,
            label: `Frais de virement ${ACCOUNT_LABELS[dto.fromAccount]} → ${ACCOUNT_LABELS[dto.toAccount]}`,
          },
        });
      }
      await this.journal(tx, adminId, 'transfer.created', null, null, this.transferSnapshot(created));
      return created;
    });
    return this.toTransferView(transfer, await this.adminNames([adminId]));
  }

  /** R9 : annuler un virement annule ses frais. */
  async cancelTransfer(adminId: string, id: string, reason: string) {
    const before = await this.prisma.financeTransfer.findUnique({ where: { id } });
    if (!before) throw notFound('TRANSFER_NOT_FOUND', 'Virement introuvable.');
    if (before.cancelledAt) throw unprocessable('TRANSFER_CANCELLED', 'Ce virement est déjà annulé.');
    const transfer = await this.prisma.$transaction(async (tx) => {
      const cancelledAt = new Date();
      const cancelled = await tx.financeTransfer.update({ where: { id }, data: { cancelledAt, cancelReason: reason } });
      await tx.financeEntry.updateMany({ where: { transferId: id, cancelledAt: null }, data: { cancelledAt, cancelReason: reason, version: { increment: 1 } } });
      await this.journal(tx, adminId, 'transfer.cancelled', reason, this.transferSnapshot(before), this.transferSnapshot(cancelled));
      return cancelled;
    });
    return this.toTransferView(transfer, await this.adminNames([transfer.createdById]));
  }

  async recurring() {
    const rows = await this.prisma.financeRecurring.findMany({ orderBy: [{ stoppedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'asc' }] });
    return rows.map((row) => ({
      id: row.id, label: row.label, category: row.category, account: row.account, amountMinor: row.amountMinor, supplier: row.supplier,
      dayOfMonth: row.dayOfMonth, startMonth: row.startMonth, stoppedAt: row.stoppedAt?.toISOString() ?? null,
    }));
  }

  /** P3, R10 : proposée dès ce mois-ci, à partir du jour choisi. */
  async createRecurring(adminId: string, dto: RecurringDto, now = new Date()) {
    await this.prisma.$transaction(async (tx) => {
      const created = await tx.financeRecurring.create({
        data: { label: dto.label, category: dto.category, account: dto.account, amountMinor: dto.amountMinor, supplier: dto.supplier ?? null, dayOfMonth: dto.dayOfMonth, startMonth: monthKey(now), createdById: adminId },
      });
      await this.journal(tx, adminId, 'recurring.created', null, null, created);
    });
    return this.recurring();
  }

  /** R10 : « Ignorer ce mois » ne vaut que pour une proposition en attente. */
  async skipRecurring(adminId: string, id: string, month: string, now = new Date()) {
    const pending = await this.proposals(now);
    if (!pending.some((proposal) => proposal.recurringId === id && proposal.month === month)) {
      throw unprocessable('NO_PROPOSAL', 'Aucune proposition en attente pour ce mois.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.financeRecurring.update({ where: { id }, data: { skippedMonths: { push: month } } });
      await this.journal(tx, adminId, 'recurring.skipped', null, null, { recurringId: id, month });
    });
    return { pending: await this.proposals(now) };
  }

  /** R10 : plus aucune proposition ; les dépenses confirmées restent. */
  async stopRecurring(adminId: string, id: string, reason: string) {
    const before = await this.prisma.financeRecurring.findUnique({ where: { id } });
    if (!before) throw notFound('RECURRING_NOT_FOUND', 'Charge récurrente introuvable.');
    if (before.stoppedAt) throw unprocessable('RECURRING_STOPPED', 'Cette charge est déjà arrêtée.');
    await this.prisma.$transaction(async (tx) => {
      const stopped = await tx.financeRecurring.update({ where: { id }, data: { stoppedAt: new Date() } });
      await this.journal(tx, adminId, 'recurring.stopped', reason, before, stopped);
    });
    return this.recurring();
  }

  /** P5, R14 : à venir dans les 30 jours et en retard, au prix mensuel actuel de la formule. */
  async receivables(now = new Date()) {
    const [tenants, plans] = await Promise.all([
      this.prisma.tenant.findMany({
        where: {
          closedAt: null,
          erasedAt: null,
          OR: [
            { manuallySuspended: false, eventMode: false, paidUntil: { gte: now, lte: new Date(now.getTime() + RECEIVABLE_DAYS * DAY_MS) } },
            whereState('past_due', now),
          ],
        },
        select: { id: true, name: true, plan: true, paidUntil: true, manuallySuspended: true, payments: ANY_PAYMENT },
        orderBy: { paidUntil: 'asc' },
      }),
      this.catalog.all(),
    ]);
    const rows = tenants.map((tenant) => ({
      tenantId: tenant.id,
      name: tenant.name,
      state: accountStateFor(tenant.paidUntil, now, tenant.payments.length > 0, tenant.manuallySuspended),
      plan: tenant.plan,
      planName: plans[tenant.plan]?.name ?? tenant.plan,
      dueAt: tenant.paidUntil.toISOString(),
      expectedMinor: plans[tenant.plan]?.monthlyPriceMinor ?? 0,
      days: Math.floor(Math.abs(now.getTime() - tenant.paidUntil.getTime()) / DAY_MS),
    }));
    const upcoming = rows.filter((row) => row.state !== 'past_due');
    const overdue = rows.filter((row) => row.state === 'past_due');
    const total = (list: typeof rows) => list.reduce((sum, row) => sum + row.expectedMinor, 0);
    return { upcoming, overdue, upcomingMinor: total(upcoming), overdueMinor: total(overdue) };
  }

  /** P6, R16 : quatre feuilles pour le comptable. */
  async export(adminId: string, periodKey: string, now = new Date()) {
    const period = parsePeriod(periodKey);
    const inPeriod = { gte: period.start, lt: period.end };
    const [payments, entries, transfers, balances, overview] = await Promise.all([
      this.prisma.subscriptionPayment.findMany({ where: { createdAt: inPeriod }, include: { tenant: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
      this.prisma.financeEntry.findMany({ where: { date: inPeriod }, include: ENTRY_INCLUDE, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.financeTransfer.findMany({ where: { date: inPeriod }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] }),
      this.balances(period.end < now ? period.end : now),
      this.overview(periodKey, now),
    ]);
    const state = (cancelledAt: Date | null) => (cancelledAt ? 'Annulé' : 'Valide');
    const incomes = entries.filter((entry) => entry.kind === 'income');
    const expenses = entries.filter((entry) => entry.kind === 'expense');
    const recap = await this.monthlyRecap(period);
    const balanceDate = dayKey(new Date((period.end < now ? period.end : now).getTime() - 1));
    const body = xlsx(
      [
        {
          name: 'Encaissements',
          rows: [
            ['Date', 'Nature', 'Compte client ou libellé', 'Reçu', 'Caisse', 'Montant (F CFA)', 'État', 'Motif d’annulation'],
            ...payments.map((payment): Cell[] => [
              dayKey(payment.createdAt), payment.eventPassId ? 'Pass Événement' : 'Abonnement', payment.tenant.name, payment.number, ACCOUNT_LABELS[payment.method], payment.amountMinor, state(payment.cancelledAt), payment.cancelReason,
            ]),
            ...incomes.map((entry): Cell[] => [
              dayKey(entry.date), CATEGORY_LABELS[entry.category], entry.label, null, ACCOUNT_LABELS[entry.account], entry.amountMinor, state(entry.cancelledAt), entry.cancelReason,
            ]),
          ],
        },
        {
          name: 'Dépenses',
          rows: [
            ['Date', 'Catégorie', 'Libellé', 'Fournisseur', 'Caisse', 'Montant (F CFA)', 'État', 'Motif d’annulation', 'Justificatif', 'Note'],
            ...expenses.map((entry): Cell[] => [
              dayKey(entry.date), CATEGORY_LABELS[entry.category], entry.label, entry.supplier, ACCOUNT_LABELS[entry.account], entry.amountMinor,
              state(entry.cancelledAt), entry.cancelReason, entry.attachment ? 'Oui' : 'Non', entry.note,
            ]),
          ],
        },
        {
          name: 'Virements',
          rows: [
            ['Date', 'De', 'Vers', 'Montant (F CFA)', 'Frais (F CFA)', 'Note', 'État', 'Motif d’annulation'],
            ...transfers.map((transfer): Cell[] => [
              dayKey(transfer.date), ACCOUNT_LABELS[transfer.fromAccount], ACCOUNT_LABELS[transfer.toAccount], transfer.amountMinor, transfer.feeMinor,
              transfer.note, state(transfer.cancelledAt), transfer.cancelReason,
            ]),
          ],
        },
        {
          name: 'Récapitulatif',
          rows: [
            ['Mois', 'Abonnements', 'Pass Événement', 'Autres recettes', ...EXPENSE_CATEGORIES.map((category) => CATEGORY_LABELS[category]), 'Dépensé', 'Résultat'],
            ...recap,
            ['Total', overview.collected.subscriptionsMinor, overview.collected.eventsMinor, overview.collected.otherMinor, ...EXPENSE_CATEGORIES.map(() => null), overview.spentMinor, overview.resultMinor],
            [],
            [`Soldes des caisses au ${balanceDate}`],
            ...balances.accounts.map((row): Cell[] => [ACCOUNT_LABELS[row.account], row.balanceMinor]),
            ['Total', balances.totalMinor],
          ],
        },
      ],
      now,
    );
    await this.prisma.$transaction((tx) => this.journal(tx, adminId, 'exported', null, null, { period: period.key }));
    return { filename: `tabilo-finance-${period.key}.xlsx`, body };
  }

  private async monthlyRecap(period: Period): Promise<Cell[][]> {
    const inPeriod = { gte: period.start, lt: period.end };
    const [payments, entries] = await Promise.all([
      this.prisma.subscriptionPayment.findMany({ where: { cancelledAt: null, createdAt: inPeriod }, select: { amountMinor: true, createdAt: true, eventPassId: true } }),
      this.prisma.financeEntry.findMany({ where: { cancelledAt: null, date: inPeriod }, select: { kind: true, category: true, amountMinor: true, date: true } }),
    ]);
    return period.months.map((month) => {
      const monthPayments = payments.filter((payment) => monthKey(payment.createdAt) === month);
      const total = (rows: typeof payments) => rows.reduce((sum, payment) => sum + payment.amountMinor, 0);
      const subscriptions = total(monthPayments.filter((payment) => !payment.eventPassId));
      const events = total(monthPayments.filter((payment) => payment.eventPassId));
      const monthEntries = entries.filter((entry) => monthKey(entry.date) === month);
      const other = monthEntries.filter((entry) => entry.kind === 'income' && entry.category !== 'contribution').reduce((sum, entry) => sum + entry.amountMinor, 0);
      const spentBy = EXPENSE_CATEGORIES.map((category) =>
        monthEntries.filter((entry) => entry.kind === 'expense' && entry.category === category).reduce((sum, entry) => sum + entry.amountMinor, 0),
      );
      const spent = spentBy.reduce((sum, amount) => sum + amount, 0);
      return [month, subscriptions, events, other, ...spentBy, spent, subscriptions + events + other - spent];
    });
  }

  /** R3, R4 : solde de chaque caisse, de son solde de départ jusqu'à `until` (exclu). */
  private async balances(until: Date) {
    const openings = new Map((await this.prisma.financeOpeningBalance.findMany()).map((row) => [row.account, row]));
    const startOf = (account: PaymentMethod) => openings.get(account)?.date ?? fromDay(DEFAULT_OPENING_DATE);
    const earliest = new Date(Math.min(...ACCOUNTS.map((account) => startOf(account).getTime())));
    // Les dépenses et virements n'ont pas d'heure : la journée entamée compte en entier.
    const untilDay = new Date(Math.ceil(until.getTime() / DAY_MS) * DAY_MS);
    const [payments, entries, transfers] = await Promise.all([
      this.prisma.subscriptionPayment.findMany({ where: { cancelledAt: null, createdAt: { gte: earliest, lt: until } }, select: { method: true, amountMinor: true, createdAt: true } }),
      this.prisma.financeEntry.findMany({ where: { cancelledAt: null, date: { gte: earliest, lt: untilDay } }, select: { kind: true, account: true, amountMinor: true, date: true } }),
      this.prisma.financeTransfer.findMany({ where: { cancelledAt: null, date: { gte: earliest, lt: untilDay } }, select: { fromAccount: true, toAccount: true, amountMinor: true, date: true } }),
    ]);
    const balance = new Map(ACCOUNTS.map((account) => [account, openings.get(account)?.amountMinor ?? 0]));
    const add = (account: PaymentMethod, date: Date, amountMinor: number) => {
      if (date >= startOf(account)) balance.set(account, balance.get(account)! + amountMinor);
    };
    for (const payment of payments) add(payment.method, payment.createdAt, payment.amountMinor);
    for (const entry of entries) add(entry.account, entry.date, entry.kind === 'income' ? entry.amountMinor : -entry.amountMinor);
    for (const transfer of transfers) {
      add(transfer.fromAccount, transfer.date, -transfer.amountMinor);
      add(transfer.toAccount, transfer.date, transfer.amountMinor);
    }
    const accounts = ACCOUNTS.map((account) => {
      const opening = openings.get(account);
      return {
        account,
        balanceMinor: balance.get(account)!,
        opening: { amountMinor: opening?.amountMinor ?? 0, date: dayKey(startOf(account)), isDefault: !opening },
      };
    });
    return { accounts, totalMinor: accounts.reduce((sum, row) => sum + row.balanceMinor, 0) };
  }

  /** R10 : chaque mois depuis la création, une fois le jour atteint, sans confirmation ni mois ignoré. */
  private async proposals(now: Date): Promise<Proposal[]> {
    const recurring = await this.prisma.financeRecurring.findMany({
      where: { stoppedAt: null },
      include: { entries: { select: { recurringMonth: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const currentMonth = monthKey(now);
    const today = now.getUTCDate();
    const proposals: Proposal[] = [];
    for (const charge of recurring) {
      const done = new Set([...charge.skippedMonths, ...charge.entries.map((entry) => entry.recurringMonth)]);
      for (let month = charge.startMonth; month <= currentMonth; month = addMonths(month, 1)) {
        const reached = month < currentMonth || today >= charge.dayOfMonth;
        if (!reached || done.has(month)) continue;
        proposals.push({
          recurringId: charge.id, month, dueDate: `${month}-${String(charge.dayOfMonth).padStart(2, '0')}`, label: charge.label,
          category: charge.category, account: charge.account, amountMinor: charge.amountMinor, supplier: charge.supplier,
        });
      }
    }
    return proposals.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  }

  private async assertProposal(dto: CreateEntryDto, now: Date) {
    const pending = await this.proposals(now);
    const proposal = pending.find((item) => item.recurringId === dto.recurringId && item.month === dto.recurringMonth);
    if (!proposal) {
      const confirmed = dto.recurringId && dto.recurringMonth
        ? await this.prisma.financeEntry.count({ where: { recurringId: dto.recurringId, recurringMonth: dto.recurringMonth } })
        : 0;
      if (confirmed > 0) throw conflict('RECURRING_ALREADY_CONFIRMED', 'Cette charge est déjà confirmée pour ce mois.');
      throw unprocessable('NO_PROPOSAL', 'Aucune proposition en attente pour ce mois.');
    }
    if (dto.kind !== 'expense') throw unprocessable('CATEGORY_MISMATCH', 'Une charge récurrente est une dépense.');
  }

  private async editableEntry(id: string) {
    const entry = await this.prisma.financeEntry.findUnique({ where: { id }, include: ENTRY_INCLUDE });
    if (!entry) throw notFound('ENTRY_NOT_FOUND', 'Ligne introuvable.');
    if (entry.cancelledAt) throw unprocessable('ENTRY_CANCELLED', 'Cette ligne est annulée.');
    if (entry.transferId) throw unprocessable('TRANSFER_FEE', 'Ces frais suivent leur virement : annulez le virement.');
    return entry;
  }

  private assertCategory(kind: FinanceEntryKind, category: FinanceCategory) {
    const allowed = kind === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
    if (!allowed.includes(category)) {
      throw unprocessable('CATEGORY_MISMATCH', kind === 'expense' ? 'Choisissez une catégorie de dépense.' : 'Choisissez une catégorie d’entrée.');
    }
  }

  private assertNotFuture(day: string, now: Date) {
    if (Number.isNaN(fromDay(day).getTime()) || dayKey(fromDay(day)) !== day) throw unprocessable('DATE_INVALID', 'Date invalide.');
    if (day > dayKey(now)) throw unprocessable('DATE_IN_FUTURE', 'La date ne peut pas être dans le futur.');
  }

  private async adminNames(ids: string[]) {
    const admins = await this.prisma.platformAdmin.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true } });
    return new Map(admins.map((admin) => [admin.id, admin.name]));
  }

  private toEntryView(row: EntryRow, authors: Map<string, string>) {
    return {
      id: row.id,
      kind: row.kind,
      amountMinor: row.amountMinor,
      date: dayKey(row.date),
      category: row.category,
      account: row.account,
      label: row.label,
      supplier: row.supplier,
      note: row.note,
      transferId: row.transferId,
      recurringId: row.recurringId,
      version: row.version,
      createdBy: authors.get(row.createdById) ?? null,
      createdAt: row.createdAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      attachment: row.attachment,
    };
  }

  private toTransferView(row: TransferRow, authors: Map<string, string>) {
    return { ...this.transferSnapshot(row), id: row.id, createdBy: authors.get(row.createdById) ?? null, createdAt: row.createdAt.toISOString() };
  }

  private snapshot(row: EntryRow) {
    return {
      id: row.id, kind: row.kind, amountMinor: row.amountMinor, date: dayKey(row.date), category: row.category, account: row.account,
      label: row.label, supplier: row.supplier, note: row.note, cancelledAt: row.cancelledAt?.toISOString() ?? null,
    };
  }

  private transferSnapshot(row: TransferRow) {
    return {
      fromAccount: row.fromAccount, toAccount: row.toAccount, amountMinor: row.amountMinor, feeMinor: row.feeMinor, date: dayKey(row.date),
      note: row.note, cancelledAt: row.cancelledAt?.toISOString() ?? null, cancelReason: row.cancelReason,
    };
  }

  /** R17 : journal plateforme, sans compte client. */
  private journal(tx: Tx, adminId: string, action: string, reason: string | null, before: unknown, after: unknown) {
    const json = (value: unknown) => (value === null || value === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue));
    return tx.platformAuditLog.create({ data: { adminId, tenantId: null, action: `platform.finance.${action}`, reason, before: json(before), after: json(after) } });
  }
}

@ApiTags('Plateforme — finance')
@Public()
@UseGuards(PlatformGuard)
@Controller({ path: 'platform/finance', version: '1' })
export class PlatformFinanceController {
  constructor(private readonly finance: PlatformFinanceService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Spec 057, P1 : encaissé, dépensé, résultat, 12 mois, trésorerie, à encaisser' })
  overview(@Query() query: PeriodQuery) {
    return this.finance.overview(query.period);
  }

  @Get('entries')
  @ApiOperation({ summary: 'Spec 057, R15 : dépenses et autres entrées ; propositions des charges récurrentes' })
  entries(@Query() query: EntriesQuery) {
    return this.finance.entries(query);
  }

  @Post('entries')
  @ApiOperation({ summary: 'Spec 057, R5 et R6 bis : enregistrer une dépense ou une autre entrée' })
  createEntry(@Req() req: FastifyRequest, @Body() dto: CreateEntryDto) {
    return this.finance.createEntry(adminOf(req).id, dto);
  }

  @Put('entries/:id')
  @ApiOperation({ summary: 'Spec 057, R7 : corriger (motif et version obligatoires)' })
  updateEntry(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateEntryDto) {
    return this.finance.updateEntry(adminOf(req).id, id, dto);
  }

  @Post('entries/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Spec 057, R8 : annuler avec un motif' })
  cancelEntry(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FinanceReasonDto) {
    return this.finance.cancelEntry(adminOf(req).id, id, dto.reason);
  }

  @Put('entries/:id/attachment')
  @ApiOperation({ summary: 'Spec 057, R5 : justificatif en octets bruts (JPEG, PNG, WebP ou PDF, 5 Mo)' })
  setAttachment(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.finance.setAttachment(adminOf(req).id, id, String(req.headers['content-type'] ?? '').split(';')[0].trim(), req.body);
  }

  @Get('entries/:id/attachment')
  async attachment(@Param('id', ParseUUIDPipe) id: string, @Res() reply: FastifyReply): Promise<void> {
    const { mime, data } = await this.finance.attachment(id);
    void reply.header('content-type', mime).header('content-disposition', 'inline').header('x-content-type-options', 'nosniff').send(data);
  }

  @Get('payments')
  @ApiOperation({ summary: 'Spec 057, R15 : paiements d’abonnement de la période' })
  payments(@Query() query: PaymentsQuery) {
    return this.finance.payments(query);
  }

  @Get('treasury')
  @ApiOperation({ summary: 'Spec 057, R4 : soldes des caisses et virements de la période' })
  treasury(@Query() query: PeriodQuery) {
    return this.finance.treasury(query.period);
  }

  @Put('opening-balances/:account')
  @ApiOperation({ summary: 'Spec 057, R3 : solde de départ d’une caisse' })
  setOpeningBalance(@Req() req: FastifyRequest, @Param('account', new ParseEnumPipe(PaymentMethod)) account: PaymentMethod, @Body() dto: OpeningBalanceDto) {
    return this.finance.setOpeningBalance(adminOf(req).id, account, dto);
  }

  @Post('transfers')
  @ApiOperation({ summary: 'Spec 057, R9 : virement entre caisses, frais en dépense' })
  createTransfer(@Req() req: FastifyRequest, @Body() dto: TransferDto) {
    return this.finance.createTransfer(adminOf(req).id, dto);
  }

  @Post('transfers/:id/cancel')
  @HttpCode(200)
  cancelTransfer(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FinanceReasonDto) {
    return this.finance.cancelTransfer(adminOf(req).id, id, dto.reason);
  }

  @Get('recurring')
  recurring() {
    return this.finance.recurring();
  }

  @Post('recurring')
  @ApiOperation({ summary: 'Spec 057, R10 : charge récurrente' })
  createRecurring(@Req() req: FastifyRequest, @Body() dto: RecurringDto) {
    return this.finance.createRecurring(adminOf(req).id, dto);
  }

  @Post('recurring/:id/skip')
  @HttpCode(200)
  skipRecurring(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SkipMonthDto) {
    return this.finance.skipRecurring(adminOf(req).id, id, dto.month);
  }

  @Post('recurring/:id/stop')
  @HttpCode(200)
  stopRecurring(@Req() req: FastifyRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FinanceReasonDto) {
    return this.finance.stopRecurring(adminOf(req).id, id, dto.reason);
  }

  @Get('receivables')
  @ApiOperation({ summary: 'Spec 057, R14 : à encaisser dans 30 jours et en retard' })
  receivables() {
    return this.finance.receivables();
  }

  @Get('export.xlsx')
  @ApiOperation({ summary: 'Spec 057, R16 : classeur pour le comptable' })
  async export(@Req() req: FastifyRequest, @Query() query: PeriodQuery, @Res() reply: FastifyReply): Promise<void> {
    const { filename, body } = await this.finance.export(adminOf(req).id, query.period);
    void reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .send(body);
  }
}
