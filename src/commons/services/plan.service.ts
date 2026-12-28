import { Injectable } from '@nestjs/common';
import { FEATURE_LABELS, type PlanFeature } from '../constants/plans';
import { EventAccessService } from './event-access.service';
import { PlanCatalogService } from './plan-catalog.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { forbidden } from '../utils/errors';

type Limit = 'establishments' | 'tablesPerEstablishment' | 'staffPerEstablishment';

/**
 * Spec 034 : contrôle des modules et des limites de la formule, côté API (R3, R4).
 * Le client à table n'est jamais concerné (R5) : seules les routes de gestion appellent ce service.
 */
@Injectable()
export class PlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
    private readonly events: EventAccessService,
  ) {}

  private async planOf(db: Pick<Tx, 'tenant'>, tenantId: string) {
    const { plan, eventMode } = await db.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { plan: true, eventMode: true } });
    const definition = await this.catalog.get(plan);
    // Spec 069, R2 : un pass n'ouvre aucun module.
    return { ...definition, features: eventMode ? [] : definition.features, eventMode };
  }

  async hasFeature(tenantId: string, feature: PlanFeature, db: Pick<Tx, 'tenant'> = this.prisma): Promise<boolean> {
    return (await this.planOf(db, tenantId)).features.includes(feature);
  }

  /** R4 : `PLAN_FEATURE_LOCKED` si le module n'est pas compris dans la formule. */
  async assertFeature(tenantId: string, feature: PlanFeature, db: Pick<Tx, 'tenant'> = this.prisma): Promise<void> {
    const plan = await this.planOf(db, tenantId);
    if (plan.features.includes(feature)) return;
    const moduleName = `${FEATURE_LABELS[feature].charAt(0).toLowerCase()}${FEATURE_LABELS[feature].slice(1)}`;
    const holder = await this.catalog.smallestWith(feature);
    throw forbidden('PLAN_FEATURE_LOCKED', holder ? `Module compris dans la formule ${holder.name} : ${moduleName}.` : `Module non compris dans votre formule : ${moduleName}.`);
  }

  /**
   * R3 : `PLAN_LIMIT_REACHED` si créer un élément de plus dépasserait la limite. Les éléments archivés ne comptent pas.
   * `establishmentId` est requis pour les limites par établissement. À appeler dans la transaction qui crée l'élément :
   * la ligne du compte y est verrouillée, pour que deux créations simultanées ne comptent pas la même valeur.
   */
  async assertLimit(tx: Tx, tenantId: string, limit: Limit, establishmentId?: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;
    const plan = await this.planOf(tx, tenantId);
    if (plan.eventMode) return this.assertEventLimit(tx, limit, establishmentId!);
    const max = plan.limits[limit];
    if (max === null) return;
    let count: number;
    let label: string;
    if (limit === 'establishments') {
      count = await tx.establishment.count({ where: { tenantId, archivedAt: null } });
      label = `${max} établissement${max > 1 ? 's' : ''}`;
    } else if (limit === 'tablesPerEstablishment') {
      count = await tx.diningTable.count({ where: { tenantId, establishmentId, archivedAt: null } });
      label = `${max} tables`;
    } else {
      count = await tx.membership.count({ where: { tenantId, establishmentId, user: { status: 'active' } } });
      label = `${max} membres d’équipe`;
    }
    if (count < max) return;
    // Spec 053 : un forfait plus cher n'a pas forcément une limite plus haute ; on propose le premier qui en a une.
    const ordered = await this.catalog.ordered();
    const next = ordered.find((candidate) => candidate.monthlyPriceMinor > plan.monthlyPriceMinor && (candidate.limits[limit] === null || candidate.limits[limit]! > max));
    const upgrade = next ? ` Passez à ${next.name} pour en ajouter.` : '';
    throw forbidden('PLAN_LIMIT_REACHED', `Votre formule ${plan.name} compte ${label}.${upgrade}`);
  }

  /** Spec 069, R1 : l'ouverture d'un second établissement est déjà refusée avant d'arriver ici. */
  private async assertEventLimit(tx: Tx, limit: Limit, establishmentId: string): Promise<void> {
    const { pass } = await this.events.current(establishmentId, tx);
    if (!pass) throw forbidden('EVENT_PAUSED', 'Votre établissement est en pause. Reprenez un pass pour le rouvrir.');
    const tables = limit === 'tablesPerEstablishment';
    const max = tables ? pass.maxTables : pass.maxStaff;
    const count = tables
      ? await tx.diningTable.count({ where: { establishmentId, archivedAt: null } })
      : await tx.membership.count({ where: { establishmentId, user: { status: 'active' } } });
    if (count >= max) throw forbidden('PLAN_LIMIT_REACHED', `Votre pass ${pass.name} compte ${max} ${tables ? 'tables' : 'membres d’équipe'}.`);
  }
}
