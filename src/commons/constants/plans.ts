import type { PlanKey } from '@prisma/client';

/** Spec 034, R1 : modules réservables à une formule. Le catalogue lui-même est en base (spec 051). */
export type PlanFeature = 'bundles' | 'promotions' | 'yearly_stats' | 'custom_roles' | 'options' | 'exports' | 'loyalty';

export interface PlanDefinition {
  key: PlanKey;
  name: string;
  /** Prix mensuel en XOF (unité mineure = F CFA). */
  monthlyPriceMinor: number;
  /** `null` = illimité. */
  limits: { establishments: number | null; tablesPerEstablishment: number | null; staffPerEstablishment: number | null };
  features: PlanFeature[];
}

export type PlanCatalog = Record<PlanKey, PlanDefinition>;

export const PLAN_ORDER: PlanKey[] = ['essentiel', 'pro', 'premium'];

export const FEATURE_LABELS: Record<PlanFeature, string> = {
  bundles: 'Les formules (packs)',
  promotions: 'Les promotions et le geste « Offert »',
  yearly_stats: 'Les ventes de l’année',
  custom_roles: 'Les rôles personnalisés et les permissions par employé',
  options: 'Les options et suppléments des plats',
  exports: 'L’export des ventes (CSV et récapitulatif)',
  loyalty: 'La carte de fidélité',
};

/** Spec 035, R2 et R3 (décisions du porteur, 2026-11-26). */
export const TRIAL_DAYS = 7;
export const GRACE_DAYS = 7;
export const WARNING_DAYS = 7;

/** Spec 035, Q3 : WhatsApp Business de TABILO, affiché dans les bandeaux d'échéance. */
export const TABILO_WHATSAPP = '+225 05 84 77 73 67';
