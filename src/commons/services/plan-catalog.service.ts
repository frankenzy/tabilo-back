import { Injectable } from '@nestjs/common';
import type { PlanDefinition as PlanRow, PlanKey } from '@prisma/client';
import { PLAN_ORDER, type PlanCatalog, type PlanDefinition, type PlanFeature } from '../constants/plans';
import { PrismaService } from '../prisma/prisma.service';

/** Spec 051, R9 : une modification atteint toutes les instances dans la minute. */
const CACHE_MS = 30_000;

export function toPlanDefinition(row: PlanRow): PlanDefinition {
  return {
    key: row.key,
    name: row.name,
    monthlyPriceMinor: row.monthlyPriceMinor,
    limits: {
      establishments: row.maxEstablishments,
      tablesPerEstablishment: row.maxTablesPerEstablishment,
      staffPerEstablishment: row.maxStaffPerEstablishment,
    },
    features: row.features as PlanFeature[],
  };
}

/** Spec 051, R1 : toute l'application lit les formules ici, jamais directement en base. */
@Injectable()
export class PlanCatalogService {
  private cache: { plans: PlanCatalog; loadedAt: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async all(): Promise<PlanCatalog> {
    if (this.cache && Date.now() - this.cache.loadedAt < CACHE_MS) return this.cache.plans;
    const rows = await this.prisma.planDefinition.findMany();
    const plans = Object.fromEntries(rows.map((row) => [row.key, toPlanDefinition(row)])) as PlanCatalog;
    this.cache = { plans, loadedAt: Date.now() };
    return plans;
  }

  async get(key: PlanKey): Promise<PlanDefinition> {
    return (await this.all())[key];
  }

  async ordered(): Promise<PlanDefinition[]> {
    const plans = await this.all();
    return PLAN_ORDER.map((key) => plans[key]);
  }

  /** La plus petite formule qui comprend un module (pour le message « Avec Pro »), `null` si aucune. */
  async smallestWith(feature: PlanFeature): Promise<PlanDefinition | null> {
    return (await this.ordered()).find((plan) => plan.features.includes(feature)) ?? null;
  }

  /** Après une modification, cette instance relit le catalogue tout de suite. */
  invalidate(): void {
    this.cache = null;
  }
}
