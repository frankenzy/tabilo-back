import { Injectable } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { PlanKey, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayUnique, IsArray, IsIn, IsInt, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { FEATURE_LABELS, PLAN_ORDER, type PlanDefinition, type PlanFeature } from '../../commons/constants/plans';
import { PrismaService } from '../../commons/prisma/prisma.service';
import { PlanCatalogService, toPlanDefinition } from '../../commons/services/plan-catalog.service';
import { conflict, notFound, unprocessable } from '../../commons/utils/errors';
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

export class UpdatePlanDto extends PlanValuesDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3, { message: 'Motif : 3 caractères au moins.' }) @MaxLength(200)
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

/** Spec 051 : consulter et modifier le catalogue des formules depuis la console. */
@Injectable()
export class PlatformPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
  ) {}

  /** P1, CA-051-02 : chaque formule, ses comptes, sa part du revenu mensuel récurrent, sa dernière modification. */
  async list() {
    const [rows, counts] = await Promise.all([
      this.prisma.planDefinition.findMany(),
      this.prisma.tenant.groupBy({ by: ['plan', 'accountState'], where: { closedAt: null, erasedAt: null }, _count: { _all: true } }),
    ]);
    const editors = await this.prisma.platformAdmin.findMany({
      where: { id: { in: rows.flatMap((row) => (row.updatedById ? [row.updatedById] : [])) } },
      select: { id: true, name: true },
    });
    const editorName = new Map(editors.map((admin) => [admin.id, admin.name]));
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const plans = PLAN_ORDER.map((key) => {
      const row = byKey.get(key)!;
      const mine = counts.filter((count) => count.plan === key);
      const paying = mine.filter((count) => count.accountState === 'active' || count.accountState === 'past_due').reduce((sum, count) => sum + count._count._all, 0);
      return {
        ...toPlanDefinition(row),
        version: row.version,
        updatedAt: row.version > 1 ? row.updatedAt.toISOString() : null,
        updatedBy: row.updatedById ? (editorName.get(row.updatedById) ?? null) : null,
        accounts: mine.reduce((sum, count) => sum + count._count._all, 0),
        mrrMinor: paying * row.monthlyPriceMinor,
      };
    });
    return { plans, features: FEATURES.map((key) => ({ key, label: FEATURE_LABELS[key] })) };
  }

  /** R8 : l'effet du changement, avant de l'enregistrer. */
  async preview(key: PlanKey, values: PlanValuesDto) {
    const current = await this.current(key);
    const usage = await limitUsage(this.prisma, key);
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
      const before = await tx.planDefinition.findUnique({ where: { key } });
      if (!before) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
      const homonym = await tx.planDefinition.findFirst({ where: { key: { not: key }, name: { equals: values.name, mode: 'insensitive' } } });
      if (homonym) throw unprocessable('PLAN_NAME_TAKEN', `Nom : « ${homonym.name} » est déjà le nom d’une autre formule.`);
      const updated = await tx.planDefinition.updateMany({
        where: { key, version },
        data: { ...values, version: { increment: 1 }, updatedAt: new Date(), updatedById: adminId },
      });
      if (updated.count === 0) {
        throw conflict('PLAN_VERSION_CONFLICT', 'Cette formule vient d’être modifiée par un autre administrateur. Rechargez-la avant de recommencer.');
      }
      const after = await tx.planDefinition.findUniqueOrThrow({ where: { key } });
      await tx.platformAuditLog.create({
        data: {
          adminId,
          action: 'platform.plan_definition_updated',
          reason,
          before: toPlanDefinition(before) as unknown as Prisma.InputJsonValue,
          after: toPlanDefinition(after) as unknown as Prisma.InputJsonValue,
        },
      });
    });
    this.catalog.invalidate();
    return this.list();
  }

  private async current(key: PlanKey): Promise<PlanDefinition> {
    const row = await this.prisma.planDefinition.findUnique({ where: { key } });
    if (!row) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
    return toPlanDefinition(row);
  }
}
