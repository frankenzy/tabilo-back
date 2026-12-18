/**
 * Spec 052, R6 : désactive un compte de la console de la plateforme.
 *
 *   pnpm platform:disable-admin admin@exemple.ci
 */
import { PrismaClient } from '@prisma/client';
import { disablePlatformAdmin } from '../src/resources/platform/platform-admin';

async function main(): Promise<void> {
  const [email] = process.argv.slice(2);
  if (!email) throw new Error('Usage : pnpm platform:disable-admin <e-mail>');
  const prisma = new PrismaClient();
  try {
    const id = await disablePlatformAdmin(prisma as never, email);
    if (!id) throw new Error(`Aucun compte plateforme pour ${email}`);
    console.log(`Compte plateforme désactivé : ${email} (${id})`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
