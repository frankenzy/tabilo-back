import { Injectable } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayUnique, IsArray, IsIn, IsInt, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { FEATURE_LABELS, MAX_PLANS, type PlanDefinition, type PlanFeature, type PlanKey } from '../../commons/constants/plans';
import { PrismaService, type Tx } from '../../commons/prisma/prisma.service';
import { byPrice, PlanCatalogService, toPlanDefinition } from '../../commons/services/plan-catalog.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
import { wherePaying } from '../subscription/subscription';
import { limitUsage, type LimitUsage } from './platform-dashboard';

const FEATURES = Object.keys(FEATURE_LABELS) as PlanFeature[];
const MAX_LIMIT = 10_000;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const limitMessage = (what: string) => ({ message: `${what} : un nombre entier de 1 à ${MAX_LIMIT}, ou illimité.` });

/** Spec 051, R2 : les valeurs modifiables d'une formule ; une limite à `null` est illimitée. */
export class PlanValuesDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2, { message: 'Nom : 2 caractères au moins.' }) @MaxLength(30, { message: 'Nom : 30 caractères au plus.' })
  name: string;

  @ApiProperty({ minimum: 1, maximum: 10_000_000 })
  @IsInt({ message: 'Prix mensuel : un nombre entier de F CFA.' })
  @Min(1, { message: 'Prix mensuel : 1 F CFA au moins.' })
  @Max(10_000_000, { message: 'Prix mensuel : 10 000 000 F CFA au plus.' })
  monthlyPriceMinor: number;

  @ApiProperty({ nullable: true, type: Number }) @ValidateIf((_, value) => value !== null)
  @IsInt(limitMessage('Établissements')) @Min(1, limitMessage('Établissements')) @Max(MAX_LIMIT, limitMessage('Établissements'))
  maxEstablishments: number | null;

  @ApiProperty({ nullable: true, type: Number }) @ValidateIf((_, value) => value !== null)
  @IsInt(limitMessage('Tables par établissement')) @Min(1, limitMessage('Tables par établissement')) @Max(MAX_LIMIT, limitMessage('Tables par établissement'))
  maxTablesPerEstablishment: number | null;

  @ApiProperty({ nullable: true, type: Number }) @ValidateIf((_, value) => value !== null)
  @IsInt(limitMessage('Membres de l’équipe')) @Min(1, limitMessage('Membres de l’équipe')) @Max(MAX_LIMIT, limitMessage('Membres de l’équipe'))
  maxStaffPerEstablishment: number | null;

  @ApiProperty({ enum: FEATURES, isArray: true }) @IsArray() @ArrayUnique() @IsIn(FEATURES, { each: true, message: 'Module inconnu.' })
  features: PlanFeature[];
}

const REASON_RULE = { message: 'Motif : 3 caractères au moins.' };

export class PlanReasonDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, REASON_RULE) @MaxLength(200)
  reason: string;
}

/** Spec 053 : la clé n'est jamais reçue ; le serveur la tire du nom (R3). */
export class CreatePlanDto extends PlanValuesDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, REASON_RULE) @MaxLength(200)
  reason: string;
}

export class UpdatePlanDto extends PlanValuesDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, REASON_RULE) @MaxLength(200)
  reason: string;

  @ApiProperty({ description: 'Version lue (R11)' }) @IsInt() @Min(1)
  version: number;
}

interface LimitCheck {
  kind: 'establishments' | 'tables' | 'staff';
  field: keyof LimitUsage;
  before: number | null;
  after: number | null;
}

const accountsOf = (groups: { plan: PlanKey; _count: { _all: number } }[], plan: PlanKey) => groups.find((group) => group.plan === plan)?._count._all ?? 0;

/** Spec 051 : consulter et modifier le catalogue des formules depuis la console. */
@Injectable()
export class PlatformPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
  ) {}

  /** P1, CA-051-02 : chaque formule, ses comptes, sa part du revenu mensuel récurrent, sa dernière modification. */
  async list() {
    const [rows, open, paying, everyTenant, everyPayment] = await Promise.all([
      this.prisma.planDefinition.findMany(),
      this.prisma.tenant.groupBy({ by: ['plan'], where: { closedAt: null, erasedAt: null }, _count: { _all: true } }),
      this.prisma.tenant.groupBy({ by: ['plan'], where: wherePaying(new Date()), _count: { _all: true } }),
      this.prisma.tenant.groupBy({ by: ['plan'], _count: { _all: true } }),
      this.prisma.subscriptionPayment.groupBy({ by: ['plan'], _count: { _all: true } }),
    ]);
    const referenced = new Set([...everyTenant, ...everyPayment].map((group) => group.plan));
    const editors = await this.prisma.platformAdmin.findMany({
      where: { id: { in: rows.flatMap((row) => [row.updatedById, row.createdById].filter((id): id is string => id !== null)) } },
      select: { id: true, name: true },
    });
    const editorName = new Map(editors.map((admin) => [admin.id, admin.name]));
    const plans = byPrice(rows).map((row) => {
      return {
        ...toPlanDefinition(row),
        version: row.version,
        updatedAt: row.version > 1 ? row.updatedAt.toISOString() : null,
        updatedBy: row.updatedById ? (editorName.get(row.updatedById) ?? null) : null,
        createdAt: row.createdById ? row.createdAt.toISOString() : null,
        createdBy: row.createdById ? (editorName.get(row.createdById) ?? null) : null,
        // Spec 053, R7 : comptes fermés et paiements annulés compris, comme le refus de `remove`.
        deletable: !row.isTrial && !referenced.has(row.key),
        accounts: accountsOf(open, row.key),
        mrrMinor: accountsOf(paying, row.key) * row.monthlyPriceMinor,
      };
    });
    return { plans, features: FEATURES.map((key) => ({ key, label: FEATURE_LABELS[key] })) };
  }

  /** R8 : l'effet du changement, avant de l'enregistrer. */
  async preview(key: PlanKey, values: PlanValuesDto) {
    const current = await this.current(key);
    const usage = await limitUsage(this.prisma, { plan: key });
    const checks: LimitCheck[] = [
      { kind: 'establishments', field: 'establishments', before: current.limits.establishments, after: values.maxEstablishments },
      { kind: 'tables', field: 'maxTables', before: current.limits.tablesPerEstablishment, after: values.maxTablesPerEstablishment },
      { kind: 'staff', field: 'maxStaff', before: current.limits.staffPerEstablishment, after: values.maxStaffPerEstablishment },
    ];
    const lowered = checks.filter((check) => check.after !== null && (check.before === null || check.after < check.before));
    return {
      accounts: usage.size,
      price: { before: current.monthlyPriceMinor, after: values.monthlyPriceMinor },
      overLimit: lowered.map((check) => ({
        kind: check.kind,
        max: check.after!,
        accounts: [...usage.values()].filter((row) => row[check.field] > check.after!).length,
      })),
      featuresAdded: values.features.filter((feature) => !current.features.includes(feature)),
      featuresRemoved: current.features.filter((feature) => !values.features.includes(feature)),
    };
  }

  /** R3, R10, R11 : modification versionnée, inscrite au journal plateforme dans la même transaction. */
  async update(adminId: string, key: PlanKey, dto: UpdatePlanDto) {
    const { reason, version, ...values } = dto;
    await this.prisma.$transaction(async (tx) => {
      await lockCatalog(tx);
      const before = await tx.planDefinition.findUnique({ where: { key } });
      if (!before) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
      await assertNameFree(tx, values.name, key);
      const updated = await tx.planDefinition.updateMany({
        where: { key, version },
        data: { ...values, version: { increment: 1 }, updatedAt: new Date(), updatedById: adminId },
      });
      if (updated.count === 0) {
        throw conflict('PLAN_VERSION_CONFLICT', 'Cette formule vient d’être modifiée par un autre administrateur. Rechargez-la avant de recommencer.');
      }
      const after = await tx.planDefinition.findUniqueOrThrow({ where: { key } });
      await this.journal(tx, adminId, 'platform.plan_definition_updated', reason, toPlanDefinition(before), toPlanDefinition(after));
    });
    this.catalog.invalidate();
    return this.list();
  }

  /** Spec 053, P1 : R1 à R3, R8, R10, R11. */
  async create(adminId: string, dto: CreatePlanDto) {
    const { reason, ...values } = dto;
    const base = slugify(values.name);
    if (!base) throw unprocessable('PLAN_NAME_INVALID', 'Nom : une lettre ou un chiffre au moins.');
    await this.prisma.$transaction(async (tx) => {
      await lockCatalog(tx);
      if ((await tx.planDefinition.count()) >= MAX_PLANS) {
        throw unprocessable('PLAN_COUNT_LIMIT', `Il y a déjà ${MAX_PLANS} forfaits, le maximum.`);
      }
      await assertNameFree(tx, values.name);
      const taken = new Set((await tx.planDefinition.findMany({ where: { key: { startsWith: base } }, select: { key: true } })).map((row) => row.key));
      let key = base;
      for (let suffix = 2; taken.has(key); suffix += 1) key = `${base}-${suffix}`;
      const created = await tx.planDefinition.create({ data: { key, ...values, createdById: adminId } });
      await this.journal(tx, adminId, 'platform.plan_definition_created', reason, null, toPlanDefinition(created));
    });
    this.catalog.invalidate();
    return this.list();
  }

  /** Spec 053, R7 : la base refuse aussi la suppression d'une formule référencée par un compte ou un reçu. */
  async remove(adminId: string, key: PlanKey, reason: string) {
    const inUse = () => conflict('PLAN_IN_USE', 'Ce forfait a des comptes ou des paiements : il ne peut pas être supprimé.');
    await this.prisma.$transaction(async (tx) => {
      await lockCatalog(tx);
      const plan = await tx.planDefinition.findUnique({ where: { key } });
      if (!plan) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
      if (plan.isTrial) throw conflict('PLAN_IS_TRIAL', 'C’est la formule d’essai : choisissez-en une autre avant de la supprimer.');
      const [tenants, payments] = await Promise.all([tx.tenant.count({ where: { plan: key } }), tx.subscriptionPayment.count({ where: { plan: key } })]);
      if (tenants + payments > 0) throw inUse();
      await tx.planDefinition.delete({ where: { key } });
      await this.journal(tx, adminId, 'platform.plan_definition_deleted', reason, toPlanDefinition(plan), null);
    }).catch((error: unknown) => {
      // Un compte passé dans ce forfait entre le décompte et la suppression : la clé étrangère refuse.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw inUse();
      throw error;
    });
    this.catalog.invalidate();
    return this.list();
  }

  /** Spec 053, R12 : les comptes déjà en essai gardent leur formule. */
  async makeTrial(adminId: string, key: PlanKey, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockCatalog(tx);
      const plan = await tx.planDefinition.findUnique({ where: { key } });
      if (!plan) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
      if (plan.isTrial) throw conflict('PLAN_ALREADY_TRIAL', 'C’est déjà la formule d’essai.');
      const previous = await tx.planDefinition.findFirst({ where: { isTrial: true } });
      await tx.planDefinition.updateMany({ where: { isTrial: true }, data: { isTrial: false } });
      await tx.planDefinition.update({ where: { key }, data: { isTrial: true } });
      await this.journal(tx, adminId, 'platform.trial_plan_changed', reason, { trialPlan: previous?.key ?? null }, { trialPlan: key });
    });
    this.catalog.invalidate();
    return this.list();
  }

  private journal(tx: Tx, adminId: string, action: string, reason: string, before: object | null, after: object | null) {
    return tx.platformAuditLog.create({
      data: {
        adminId,
        action,
        reason,
        before: (before ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        after: (after ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      },
    });
  }

  private async current(key: PlanKey): Promise<PlanDefinition> {
    const row = await this.prisma.planDefinition.findUnique({ where: { key } });
    if (!row) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
    return toPlanDefinition(row);
  }
}

/** Spec 053, R3 : « Équipe+ » donne `equipe` ; vide si le nom n'a ni lettre ni chiffre. */
export function slugify(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 30)
    .replace(/^-+|-+$/g, '');
}

/** Spec 053, R11 : création, modification et suppression passent l'une après l'autre. */
async function lockCatalog(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('plan_definition', 53))`;
}

async function assertNameFree(tx: Tx, name: string, exceptKey?: PlanKey) {
  const homonym = await tx.planDefinition.findFirst({ where: { key: exceptKey ? { not: exceptKey } : undefined, name: { equals: name, mode: 'insensitive' } } });
  if (homonym) throw unprocessable('PLAN_NAME_TAKEN', `Nom : « ${homonym.name} » est déjà le nom d’une autre formule.`);
}
