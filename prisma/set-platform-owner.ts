/**
 * Spec 059, R16 : désigne le seul compte de la console autorisé à valider les versements.
 *
 *   pnpm platform:set-owner admin@exemple.ci
 */
import { PrismaClient } from '@prisma/client';
import { setPlatformOwner } from '../src/resources/platform/platform-admin';

async function main(): Promise<void> {
  const [email] = process.argv.slice(2);
  if (!email) throw new Error('Usage : pnpm platform:set-owner <e-mail>');
  const prisma = new PrismaClient();
  try {
    if (!(await setPlatformOwner(prisma as never, email))) throw new Error(`Aucun compte plateforme actif pour ${email}`);
    console.log(`Compte propriétaire : ${email}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
