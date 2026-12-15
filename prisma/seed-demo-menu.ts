/**
 * Ajoute aux établissements de démonstration déjà en base les rubriques et articles de demo-brands.ts
 * qu'ils n'ont pas encore, avec leur photo, sans rien recréer : comptes, tables et QR codes imprimés restent intacts.
 * Un nom déjà présent, même archivé, n'est jamais rajouté. Jamais en production.
 *
 *   pnpm seed:demo-menu
 */
import { PrismaClient } from '@prisma/client';
import { DemoBrand, LE_MAQUIS_DEMO, MAQUIS_INTERNAT } from './demo-brands';
import { demoPhoto } from './demo-images';

const prisma = new PrismaClient();

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Le menu de démonstration est interdit en production.');
  for (const brand of [MAQUIS_INTERNAT, LE_MAQUIS_DEMO]) await completeMenu(brand);
}

async function completeMenu(brand: DemoBrand): Promise<void> {
  const establishment = await prisma.establishment.findFirst({
    where: { name: brand.establishment },
    select: { id: true, tenantId: true },
  });
  if (!establishment) {
    console.log(`${brand.establishment} : introuvable.`);
    return;
  }
  const scoped = { tenantId: establishment.tenantId, establishmentId: establishment.id };
  const photo = async (name: string) => {
    const data = demoPhoto(name);
    return data
      ? (await prisma.menuImage.create({ data: { ...scoped, mime: 'image/jpeg', data } })).id
      : null;
  };

  const categories = await prisma.menuCategory.findMany({
    where: { establishmentId: establishment.id },
  });
  const existingItemNames = new Set(
    (
      await prisma.menuItem.findMany({
        where: { establishmentId: establishment.id },
        select: { name: true },
      })
    ).map((item) => item.name),
  );
  let nextCategoryPosition = Math.max(-1, ...categories.map((category) => category.position)) + 1;
  let addedCategories = 0;
  let addedItems = 0;

  for (const [name, icon, items] of brand.menu) {
    let category = categories.find((existing) => existing.name === name);
    if (!category) {
      category = await prisma.menuCategory.create({
        data: { ...scoped, name, icon, position: nextCategoryPosition, imageId: await photo(name) },
      });
      nextCategoryPosition += 1;
      addedCategories += 1;
    }
    for (const [
      position,
      [itemName, description, priceMinor, isAvailable = true],
    ] of items.entries()) {
      if (existingItemNames.has(itemName)) continue;
      await prisma.menuItem.create({
        data: {
          ...scoped,
          categoryId: category.id,
          name: itemName,
          description,
          priceMinor,
          isAvailable,
          position,
          imageId: await photo(itemName),
        },
      });
      addedItems += 1;
    }
  }
  console.log(
    `${brand.establishment} : ${addedCategories} rubrique(s) et ${addedItems} article(s) ajouté(s).`,
  );
}

main()
  .catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
