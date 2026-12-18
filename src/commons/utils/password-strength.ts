import { unprocessable } from './errors';

const SEQUENCES = ['01234567890', '09876543210', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba', 'azertyuiopqsdfghjklmwxcvbn', 'qwertyuiopasdfghjklzxcvbnm'];

const COMMON = new Set([
  'motdepasse', 'motdepasse1', 'motdepasse12', 'motdepasse123', 'motdepasse1234', 'password12', 'password123', 'password1234',
  'passw0rd123', 'azerty1234', 'azerty12345', 'azerty123456', 'azertyuiop1', 'qwerty1234', 'qwerty12345', 'qwerty123456',
  '1234567891', '12345678910', '1234512345', '1122334455', '1212121212', '1231231231', 'abc1234567', 'abcd123456',
  'iloveyou12', 'iloveyou123', 'jetaime123', 'jetaime1234', 'bonjour123', 'bonjour1234', 'soleil1234', 'doudou1234',
  'chocolat123', 'princesse1', 'princesse123', 'football123', 'welcome123', 'bienvenue1', 'bienvenue123', 'admin12345',
  'admin123456', 'administrateur', 'administrator', 'abidjan123', 'abidjan2024', 'abidjan2025', 'abidjan2026', 'cotedivoire',
  'cotedivoire225', 'restaurant1', 'restaurant123', 'maquis1234', 'tabilo1234', 'tabilo2025', 'tabilo2026',
]);

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '');
}

/** Spec 052, R1 : `personal` porte l'adresse e-mail et les noms du compte ou de l'établissement. */
export function isGuessablePassword(password: string, personal: (string | null | undefined)[]): boolean {
  const candidate = normalize(password);
  if (/^(.)\1*$/.test(candidate)) return true;
  if (SEQUENCES.some((sequence) => sequence.includes(candidate))) return true;
  if (COMMON.has(candidate)) return true;
  const words = personal
    .filter((value): value is string => Boolean(value))
    .map((value) => normalize(value.split('@')[0]))
    .filter((word) => word.length >= 4);
  return words.some((word) => candidate.includes(word));
}

export function assertStrongPassword(password: string, personal: (string | null | undefined)[]): void {
  if (isGuessablePassword(password, personal)) {
    throw unprocessable('PASSWORD_TOO_WEAK', 'Ce mot de passe est trop facile à deviner.');
  }
}
