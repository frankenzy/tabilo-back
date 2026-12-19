// NUL et caractères de contrôle : PostgreSQL refuse NUL (erreur 500) ; les autres n'ont rien à faire dans un texte.
// Contrôles de direction (U+202A à U+202E, U+2066 à U+2069) : ils retournent l'affichage d'une note pour tromper le personnel.
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/;

export function containsForbiddenCharacters(value: unknown): boolean {
  if (typeof value === 'string') return FORBIDDEN.test(value);
  if (Buffer.isBuffer(value)) return false;
  if (Array.isArray(value)) return value.some(containsForbiddenCharacters);
  if (value !== null && typeof value === 'object') return Object.values(value).some(containsForbiddenCharacters);
  return false;
}
