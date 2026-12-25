import * as argon2 from 'argon2';
import type { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { unprocessable } from '../../commons/utils/errors';
import { assertStrongPassword } from '../../commons/utils/password-strength';

/** Spec 036, R7 : mot de passe d'un compte de la console. */
export const PLATFORM_PASSWORD_MIN = 14;

/**
 * Spec 036, R1 : crée un compte de la console, jamais par l'interface (commande `pnpm platform:create-admin`).
 * Sans dépendance vers les modules Nest : la commande ne charge que ce fichier.
 */
/** Spec 052, R6 : désactive un compte de la console et coupe ses sessions ; rend son identifiant, `null` si inconnu. */
export async function disablePlatformAdmin(prisma: PrismaService | Tx, email: string): Promise<string | null> {
  const admin = await prisma.platformAdmin.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!admin) return null;
  const now = new Date();
  await prisma.platformAdmin.update({ where: { id: admin.id }, data: { disabledAt: now } });
  await prisma.platformSession.updateMany({ where: { adminId: admin.id, revokedAt: null }, data: { revokedAt: now } });
  await prisma.platformAuditLog.create({ data: { adminId: admin.id, action: 'platform.admin_disabled' } });
  return admin.id;
}

export async function createPlatformAdmin(prisma: PrismaService | Tx, email: string, name: string, password: string): Promise<string> {
  if (password.length < PLATFORM_PASSWORD_MIN) throw unprocessable('PASSWORD_TOO_SHORT', `Au moins ${PLATFORM_PASSWORD_MIN} caractères.`);
  assertStrongPassword(password, [email]);
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const admin = await prisma.platformAdmin.create({ data: { email: email.trim().toLowerCase(), name, passwordHash } });
  return admin.id;
}

/** Spec 059, R16 : un seul compte propriétaire ; en désigner un autre retire le précédent. Rend `false` si le compte est inconnu ou désactivé. */
export async function setPlatformOwner(prisma: PrismaService, email: string): Promise<boolean> {
  const admin = await prisma.platformAdmin.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!admin || admin.disabledAt) return false;
  await prisma.$transaction([
    prisma.platformAdmin.updateMany({ where: { isOwner: true }, data: { isOwner: false } }),
    prisma.platformAdmin.update({ where: { id: admin.id }, data: { isOwner: true } }),
    prisma.platformAuditLog.create({ data: { adminId: admin.id, action: 'platform.owner_set' } }),
  ]);
  return true;
}
