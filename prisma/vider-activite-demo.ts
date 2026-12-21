/**
 * Vide l'activité des maquis de démonstration sans toucher à leur carte, leurs tables ni leurs QR codes imprimés.
 *
 *   pnpm demo:vider-activite              affiche ce qui serait supprimé
 *   pnpm demo:vider-activite --confirmer  supprime
 *
 * Irréversible : sauvegarder la base avant.
 */
import { PrismaClient } from '@prisma/client';
import { LE_MAQUIS_DEMO, MAQUIS_INTERNAT } from './demo-brands';

const prisma = new PrismaClient();
const confirmed = process.argv.includes('--confirmer');

// Ordre imposé par les clés étrangères : ce qui référence une demande, une session ou une carte part avant elle.
const ACTIVITY_TABLES = [
  'OrderReceipt', 'LoyaltyGift', 'LoyaltyRedemption', 'LoyaltyStamp', 'LoyaltyPrizeDraw',
  'ServiceRequestEvent', 'ServiceRequestItemOffer', 'ServiceRequestItem', 'ServiceAssignment', 'Notification', 'UnpaidAlert', 'OutboxEvent',
  'ServiceRequest', 'TableSession', 'LoyaltyCard',
] as const;

async function main(): Promise<void> {
  const tenants = await prisma.tenant.findMany({ where: { name: { in: [MAQUIS_INTERNAT.tenant, LE_MAQUIS_DEMO.tenant] } }, select: { id: true, name: true } });
  if (tenants.length === 0) throw new Error('Aucun compte de démonstration dans cette base.');

  for (const tenant of tenants) {
    console.log(`${tenant.name} :`);
    for (const table of ACTIVITY_TABLES) {
      const [{ count }] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`SELECT count(*) FROM "${table}" WHERE "tenantId" = $1::uuid`, tenant.id);
      if (count > 0n) console.log(`  ${table} : ${count}`);
    }
    if (!confirmed) continue;

    await prisma.$transaction(
      async (tx) => {
        // Reçus et journaux sont protégés en base : seule la variable de la migration `effacement` lève la protection, dans cette transaction.
        await tx.$executeRaw`SELECT set_config('tabilo.allow_erasure', 'on', true)`;
        await tx.$executeRaw`DELETE FROM "OrderReceiptLink" WHERE "receiptId" IN (SELECT id FROM "OrderReceipt" WHERE "tenantId" = ${tenant.id}::uuid)`;
        await tx.$executeRaw`DELETE FROM "OrderReceiptCounter" WHERE "establishmentId" IN (SELECT id FROM "Establishment" WHERE "tenantId" = ${tenant.id}::uuid)`;
        for (const table of ACTIVITY_TABLES) {
          await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" = $1::uuid`, tenant.id);
        }
      },
      { timeout: 120_000 },
    );
    console.log('  → supprimé');
  }
  if (!confirmed) console.log('\nRien n’a été supprimé. Relancer avec --confirmer, après une sauvegarde de la base.');
}

main()
  .catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
