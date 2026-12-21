/**
 * Jamais en production.
 *
 *   DEMO_PASSWORD='un-mot-de-passe-solide' pnpm seed:demo
 *
 * Relancer le script remplace chaque maquis de démonstration par un neuf : ses QR codes changent,
 * ceux déjà imprimés ne marchent plus.
 */
import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { SYSTEM_ROLES } from '../src/commons/constants/permissions';
import { DemoBrand, LE_MAQUIS_DEMO, MAQUIS_INTERNAT } from './demo-brands';
import { demoPhoto } from './demo-images';

const prisma = new PrismaClient();
const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)];

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Le jeu de démonstration est interdit en production.');
  const password = process.env.DEMO_PASSWORD;
  if (!password || password.length < 10) throw new Error('Définissez DEMO_PASSWORD (10 caractères au minimum).');

  // Rôles système (mêmes définitions que l'application).
  for (const definition of SYSTEM_ROLES) {
    const existing = await prisma.role.findFirst({ where: { tenantId: null, key: definition.key } });
    const data = { name: definition.name, permissions: definition.permissions, isSystem: true };
    if (existing) await prisma.role.update({ where: { id: existing.id }, data });
    else await prisma.role.create({ data: { ...data, key: definition.key } });
  }
  const roles = Object.fromEntries((await prisma.role.findMany({ where: { tenantId: null } })).map((r) => [r.key, r.id]));
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

  for (const brand of [MAQUIS_INTERNAT, LE_MAQUIS_DEMO]) await seedBrand(brand, roles, passwordHash);
}

async function seedBrand(brand: DemoBrand, roles: Record<string, string>, passwordHash: string): Promise<void> {
  // Remplace l'ancien tenant de démonstration. Les journaux append-only refusent toute
  // suppression : la base de démonstration se réinitialise donc en recréant un tenant neuf.
  const previous = await prisma.tenant.findFirst({ where: { name: brand.tenant } });
  if (previous) {
    await prisma.user.updateMany({
      where: { tenantId: previous.id },
      data: { status: 'disabled' },
    });
    await prisma.$executeRaw`UPDATE "User" SET email = 'archive-' || id || '@demo.invalid' WHERE "tenantId" = ${previous.id}::uuid`;
    await prisma.tenant.update({ where: { id: previous.id }, data: { name: `${brand.tenant} (archivé)`, status: 'suspended' } });
  }

  const tenant = await prisma.tenant.create({ data: { name: brand.tenant, plan: 'pro' } });
  const establishment = await prisma.establishment.create({
    data: { tenantId: tenant.id, name: brand.establishment, timezone: 'Africa/Abidjan', address: brand.address, requestCooldownSeconds: 5 },
  });
  const scoped = { tenantId: tenant.id, establishmentId: establishment.id };

  const people = brand.people.map((person) => ({ ...person, email: `${person.key}@${brand.domain}` }));
  for (const person of people) {
    const user = await prisma.user.create({
      data: { tenantId: tenant.id, email: person.email, firstName: person.firstName, lastName: person.lastName, passwordHash },
    });
    await prisma.membership.create({ data: { ...scoped, userId: user.id, roleId: roles[person.role] } });
  }

  const typeDefs = [
    { label: 'Appeler un serveur', icon: 'bell', slaSeconds: 180, priority: 'normal' as const },
    { label: "De l'eau", icon: 'droplet', slaSeconds: 180, priority: 'normal' as const },
    { label: "L'addition", icon: 'receipt', slaSeconds: 240, priority: 'normal' as const },
    { label: 'Assistance', icon: 'life-buoy', slaSeconds: 120, priority: 'high' as const },
    { label: 'Autre demande', icon: 'message-circle', slaSeconds: 240, priority: 'normal' as const },
  ];
  for (const [position, def] of typeDefs.entries()) {
    await prisma.requestType.create({ data: { ...scoped, ...def, position } });
  }
  // Type « Commande » : un seul par établissement, utilisé par la carte (spec 001, R5).
  await prisma.requestType.create({
    data: { ...scoped, label: 'Commande', kind: 'order', icon: 'utensils', slaSeconds: 300, position: 100 },
  });

  const photo = async (name: string) => {
    const data = demoPhoto(name);
    return data ? (await prisma.menuImage.create({ data: { ...scoped, mime: 'image/jpeg', data } })).id : null;
  };
  for (const [position, [name, icon, items]] of brand.menu.entries()) {
    const category = await prisma.menuCategory.create({ data: { ...scoped, name, icon, position, imageId: await photo(name) } });
    for (const [itemPosition, [itemName, description, priceMinor, isAvailable = true]] of items.entries()) {
      await prisma.menuItem.create({
        data: { ...scoped, categoryId: category.id, name: itemName, description, priceMinor, isAvailable, position: itemPosition, imageId: await photo(itemName) },
      });
    }
  }

  await prisma.escalationRule.createMany({
    data: [
      { ...scoped, name: 'Non prise en charge après 5 min', trigger: 'not_accepted', afterSeconds: 300 },
      { ...scoped, name: 'Non résolue après 15 min', trigger: 'not_resolved', afterSeconds: 900 },
    ],
  });

  const layout: [string, string[]][] = [
    ['Salle', ['1', '2', '3', '4', '5', '6', '7', '8']],
    ['Terrasse', ['T1', 'T2', 'T3', 'T4', 'T5']],
    ['Étage', ['E1', 'E2', 'E3']],
  ];
  for (const [position, [name, labels]] of layout.entries()) {
    const area = await prisma.diningArea.create({ data: { ...scoped, name, position } });
    for (const label of labels) {
      const table = await prisma.diningTable.create({ data: { ...scoped, areaId: area.id, label, seats: pick([2, 4, 4, 6]) } });
      await prisma.qrCode.create({ data: { ...scoped, tableId: table.id, code: randomBytes(18).toString('base64url') } });
    }
  }

  console.log(`${brand.establishment} : ${people.map((p) => p.email).join(', ')} (mot de passe : celui de DEMO_PASSWORD).`);
}

main()
  .catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
