/** Spec 034, R1 : modules réservables à une formule. Le catalogue lui-même est en base (spec 051). */
export type PlanFeature = 'bundles' | 'promotions' | 'yearly_stats' | 'custom_roles' | 'options' | 'exports' | 'loyalty';

/** Spec 053, R3 : clé tirée du nom à la création (`starter`, `starter-2`). */
export type PlanKey = string;
export const PLAN_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Spec 053, R8. */
export const MAX_PLANS = 6;

export interface PlanDefinition {
  key: PlanKey;
  name: string;
  /** Prix mensuel en XOF (unité mineure = F CFA). */
  monthlyPriceMinor: number;
  /** `null` = illimité. */
  limits: { establishments: number | null; tablesPerEstablishment: number | null; staffPerEstablishment: number | null };
  features: PlanFeature[];
  /** Spec 053, R12 : formule avec laquelle un compte qui s'inscrit démarre son essai. */
  isTrial: boolean;
}

export type PlanCatalog = Record<PlanKey, PlanDefinition>;

export const FEATURE_LABELS: Record<PlanFeature, string> = {
  bundles: 'Les formules (packs)',
  promotions: 'Les promotions et le geste « Offert »',
  yearly_stats: 'Les ventes de l’année',
  custom_roles: 'Les rôles personnalisés et les permissions par employé',
  options: 'Les options et suppléments des plats',
  exports: 'L’export des ventes (CSV et récapitulatif)',
  loyalty: 'La carte de fidélité',
};

/** Spec 056, R1 (essai) et spec 035, R3 (grâce). */
export const TRIAL_DAYS = 3;
/** Spec 070, R1. */
export const TRIAL_ORDERS = 10;
export const GRACE_DAYS = 7;
export const WARNING_DAYS = 7;

/** Spec 035, Q3 : WhatsApp Business de TABILO, affiché dans les bandeaux d'échéance. */
export const TABILO_WHATSAPP = '+225 05 84 77 73 67';
