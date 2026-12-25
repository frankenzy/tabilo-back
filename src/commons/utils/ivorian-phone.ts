import type { TransformFnParams } from 'class-transformer';

/** Spec 055, R2 et R3 : saisie ivoirienne tolérante, enregistrée « +225 » suivi de 10 chiffres. */
export const ivorianPhone = ({ value }: Pick<TransformFnParams, 'value'>): unknown => {
  if (typeof value !== 'string') return value;
  const localDigits = value.replace(/[\s.-]/g, '').replace(/^(\+|00)225/, '');
  return /^\d{10}$/.test(localDigits) ? `+225${localDigits}` : value;
};
export const IVORIAN_PHONE = /^\+225\d{10}$/;
export const IVORIAN_PHONE_MESSAGE = 'Numéro ivoirien à 10 chiffres.';
