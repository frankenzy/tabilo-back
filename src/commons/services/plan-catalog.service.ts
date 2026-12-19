import { Injectable } from '@nestjs/common';
import type { PlanDefinition as PlanRow } from '@prisma/client';
import type { PlanCatalog, PlanDefinition, PlanFeature, PlanKey } from '../constants/plans';
import { PrismaService } from '../prisma/prisma.service';
import { notFound } from '../utils/errors';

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
    isTrial: row.isTrial,
  };
}

export function byPrice<T extends { key: string; monthlyPriceMinor: number }>(plans: T[]): T[] {
  return [...plans].sort((a, b) => a.monthlyPriceMinor - b.monthlyPriceMinor || a.key.localeCompare(b.key));
}

/** Spec 051, R1 : toute l'application lit les formules ici, jamais directement en base. */
@Injectable()
export class PlanCatalogService {
  private cache: { plans: PlanCatalog; loadedAt: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * `needed` : les clés que l'appelant va lire. Une formule créée sur une autre instance manque au cache ;
   * on relit alors la base une fois plutôt que d'attendre son expiration.
   */
  async all(needed: PlanKey[] = []): Promise<PlanCatalog> {
    const fresh = this.cache && Date.now() - this.cache.loadedAt < CACHE_MS;
    if (fresh && needed.every((key) => key in this.cache!.plans)) return this.cache!.plans;
    const rows = await this.prisma.planDefinition.findMany();
    const plans = Object.fromEntries(rows.map((row) => [row.key, toPlanDefinition(row)])) as PlanCatalog;
    this.cache = { plans, loadedAt: Date.now() };
    return plans;
  }

  async get(key: PlanKey): Promise<PlanDefinition> {
    const plan = (await this.all([key]))[key];
    if (!plan) throw notFound('PLAN_NOT_FOUND', 'Formule introuvable.');
    return plan;
  }

  /** Spec 053, R4 : du moins cher au plus cher. */
  async ordered(): Promise<PlanDefinition[]> {
    return byPrice(Object.values(await this.all()));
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
