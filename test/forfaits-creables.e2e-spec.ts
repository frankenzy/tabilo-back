import type { PlanKey } from '../src/commons/constants/plans';
import { PlanCatalogService } from '../src/commons/services/plan-catalog.service';
import { createPlatformAdmin } from '../src/resources/platform/platform';
import { slugify } from '../src/resources/platform/platform-plans';
import { createTable, registerTenant, startApp, TestApp, unique } from './helpers';

interface PlanView {
  key: PlanKey;
  name: string;
  monthlyPriceMinor: number;
  isTrial: boolean;
  deletable: boolean;
  accounts: number;
  createdAt: string | null;
  createdBy: string | null;
}

const ORIGINAL: PlanKey[] = ['essentiel', 'pro', 'premium'];
const STARTER = {
  name: 'Starter',
  monthlyPriceMinor: 10_000,
  maxEstablishments: 1,
  maxTablesPerEstablishment: 2,
  maxStaffPerEstablishment: 3,
  features: [] as string[],
  reason: 'Offre petits maquis',
};

/**
 * Spec 053 — créer un forfait depuis la console. Chaque test cite le critère couvert.
 * Le catalogue est partagé par toutes les suites : chaque test retire ce qu'il a créé et rend l'essai à Pro.
 */
describe('Spec 053 — créer un forfait', () => {
  let t: TestApp;
  let cookie: string;

  beforeAll(async () => {
    t = await startApp();
    const email = `${unique('admin')}@tabilo.test`;
    await createPlatformAdmin(t.prisma, email, 'Francis Konan', 'mot-de-passe-plateforme-1');
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: 'mot-de-passe-plateforme-1' }).expect(200);
    cookie = (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  });
  afterEach(async () => {
    const extra = { plan: { notIn: ORIGINAL } };
    await t.prisma.planDefinition.updateMany({ data: { isTrial: false } });
    await t.prisma.planDefinition.update({ where: { key: 'pro' }, data: { isTrial: true } });
    await t.prisma.subscriptionPayment.deleteMany({ where: extra });
    await t.prisma.tenant.updateMany({ where: extra, data: { plan: 'pro' } });
    await t.prisma.planDefinition.deleteMany({ where: { key: { notIn: ORIGINAL } } });
    t.app.get(PlanCatalogService).invalidate();
  });
  afterAll(() => t.close());

  const api = (path: string) => `/api/v1/platform${path}`;
  const plans = async () => (await t.http.get(api('/plans')).set('Cookie', cookie).expect(200)).body.plans as PlanView[];
  const create = (body: Record<string, unknown>, status: number) => t.http.post(api('/plans')).set('Cookie', cookie).send(body).expect(status);
  const tenantOf = async (userId: string) => t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: userId } } } });

  it('CA-053-01 — après la migration, les trois forfaits d’origine sont là et Pro est la formule d’essai', async () => {
    const rows = await plans();
    expect(rows.map((row) => row.key)).toEqual(['essentiel', 'pro', 'premium']);
    expect(rows.filter((row) => row.isTrial).map((row) => row.key)).toEqual(['pro']);
    expect(rows.every((row) => row.createdAt === null)).toBe(true);
  });

  it('CA-053-02 et CA-053-07 — un forfait créé prend sa clé dans le nom et sa place selon le prix', async () => {
    const rows = (await create(STARTER, 201)).body.plans as PlanView[];
    expect(rows.map((row) => row.key)).toEqual(['starter', 'essentiel', 'pro', 'premium']);
    expect(rows[0]).toMatchObject({ name: 'Starter', accounts: 0, isTrial: false, deletable: true, createdBy: 'Francis Konan' });
    expect(slugify('Équipe+')).toBe('equipe');
    const owner = await registerTenant(t, 'Catalogue client');
    const catalog = (await t.http.get(`${owner.base}/subscription`).set(owner.auth).expect(200)).body.catalog as { key: string }[];
    expect(catalog.map((plan) => plan.key)).toEqual(['starter', 'essentiel', 'pro', 'premium']);
  });

  it('CA-053-03 — un nom déjà pris est refusé, quelle que soit la casse', async () => {
    expect((await create({ ...STARTER, name: 'PREMIUM' }, 422)).body.code).toBe('PLAN_NAME_TAKEN');
    expect((await plans()).length).toBe(3);
  });

  it('CA-053-04 — une clé déjà prise reçoit un suffixe', async () => {
    await create(STARTER, 201);
    await t.prisma.planDefinition.update({ where: { key: 'starter' }, data: { name: 'Petit' } });
    const rows = (await create(STARTER, 201)).body.plans as PlanView[];
    expect(rows.map((row) => row.key)).toContain('starter-2');
  });

  it('CA-053-05 — une saisie invalide ou une clé envoyée par le client est refusée', async () => {
    await create({ ...STARTER, reason: '' }, 400);
    await create({ ...STARTER, monthlyPriceMinor: 0 }, 400);
    await create({ ...STARTER, maxTablesPerEstablishment: 0 }, 400);
    await create({ ...STARTER, features: ['teleportation'] }, 400);
    await create({ ...STARTER, key: 'admin' }, 400);
    expect((await create({ ...STARTER, name: '++' }, 422)).body.code).toBe('PLAN_NAME_INVALID');
    expect((await plans()).length).toBe(3);
  });

  it('CA-053-06 — au-delà de 6 forfaits, la création est refusée', async () => {
    for (const name of ['Un', 'Deux', 'Trois']) await create({ ...STARTER, name }, 201);
    expect((await create({ ...STARTER, name: 'Quatre' }, 422)).body.code).toBe('PLAN_COUNT_LIMIT');
  });

  it('CA-053-08 — un compte passé en Starter paie en Starter et reçoit ses limites', async () => {
    await create(STARTER, 201);
    await create({ ...STARTER, name: 'Mini', monthlyPriceMinor: 12_000 }, 201);
    const owner = await registerTenant(t, 'Maquis Starter');
    const tenant = await tenantOf(owner.userId);
    await t.http.post(api(`/tenants/${tenant.id}/plan`)).set('Cookie', cookie).send({ plan: 'starter' }).expect(200);
    const receipt = await t.http.post(api(`/tenants/${tenant.id}/payments`)).set('Cookie', cookie).send({ listAmountMinor: 10_000, method: 'wave', months: 1, plan: 'starter' }).expect(201);
    expect(receipt.body.planName).toBe('Starter');
    await createTable(t, owner);
    await createTable(t, owner);
    const area = await t.prisma.diningArea.findFirstOrThrow({ where: { establishmentId: owner.establishmentId } });
    const refused = await t.http.post(`${owner.base}/tables`).set(owner.auth).send({ areaId: area.id, label: 'T3', seats: 4 }).expect(403);
    expect(refused.body.code).toBe('PLAN_LIMIT_REACHED');
    expect(refused.body.message).toContain('Passez à Essentiel');
    await t.http.post(api(`/tenants/${tenant.id}/plan`)).set('Cookie', cookie).send({ plan: 'inconnu' }).expect(404);
  });

  it('CA-053-09 et CA-053-11 — un forfait inutilisé se supprime, création et suppression sont au journal', async () => {
    await create(STARTER, 201);
    const rows = (await t.http.delete(api('/plans/starter')).set('Cookie', cookie).send({ reason: 'Créé par erreur' }).expect(200)).body.plans as PlanView[];
    expect(rows.map((row) => row.key)).toEqual(['essentiel', 'pro', 'premium']);
    const log = await t.prisma.platformAuditLog.findMany({ where: { action: { in: ['platform.plan_definition_created', 'platform.plan_definition_deleted'] } }, orderBy: { createdAt: 'desc' }, take: 2 });
    expect(log.map((entry) => entry.action).sort()).toEqual(['platform.plan_definition_created', 'platform.plan_definition_deleted']);
    expect(log.map((entry) => entry.reason).sort()).toEqual(['Créé par erreur', 'Offre petits maquis']);
  });

  it('CA-053-10 — un forfait utilisé ou la formule d’essai ne se suppriment pas, et la base refuse aussi', async () => {
    await create(STARTER, 201);
    const owner = await registerTenant(t, 'Maquis attaché');
    await t.prisma.tenant.update({ where: { id: (await tenantOf(owner.userId)).id }, data: { plan: 'starter' } });
    expect((await plans()).find((row) => row.key === 'starter')).toMatchObject({ deletable: false });
    expect((await t.http.delete(api('/plans/starter')).set('Cookie', cookie).send({ reason: 'Essai' }).expect(409)).body.code).toBe('PLAN_IN_USE');
    expect((await t.http.delete(api('/plans/pro')).set('Cookie', cookie).send({ reason: 'Essai' }).expect(409)).body.code).toBe('PLAN_IS_TRIAL');
    await expect(t.prisma.planDefinition.delete({ where: { key: 'starter' } })).rejects.toThrow();
  });

  it('CA-053-12 — deux créations simultanées du même nom : une seule réussit', async () => {
    const [first, second] = await Promise.all([t.http.post(api('/plans')).set('Cookie', cookie).send(STARTER), t.http.post(api('/plans')).set('Cookie', cookie).send(STARTER)]);
    expect([first.status, second.status].sort()).toEqual([201, 422]);
    expect((await plans()).filter((row) => row.name === 'Starter')).toHaveLength(1);
  });

  it('CA-053-13 — un propriétaire reçoit 404 sur la création et la suppression', async () => {
    const owner = await registerTenant(t, 'Forfait curieux');
    await t.http.post(api('/plans')).set(owner.auth).send(STARTER).expect(404);
    await t.http.delete(api('/plans/pro')).set(owner.auth).send({ reason: 'Essai' }).expect(404);
    await t.http.post(api('/plans/premium/trial')).set(owner.auth).send({ reason: 'Essai' }).expect(404);
  });

  it('CA-053-15 — la formule d’essai change pour les inscriptions suivantes seulement', async () => {
    const before = await registerTenant(t, 'Essai avant');
    await t.http.post(api('/plans/premium/trial')).set('Cookie', cookie).send({ reason: 'Montrer tout le produit' }).expect(200);
    const rows = await plans();
    expect(rows.filter((row) => row.isTrial).map((row) => row.key)).toEqual(['premium']);
    const after = await registerTenant(t, 'Essai après');
    expect((await tenantOf(after.userId)).plan).toBe('premium');
    expect((await tenantOf(before.userId)).plan).toBe('pro');
    const entry = await t.prisma.platformAuditLog.findFirstOrThrow({ where: { action: 'platform.trial_plan_changed' }, orderBy: { createdAt: 'desc' } });
    expect(entry.reason).toBe('Montrer tout le produit');
    expect((await t.http.post(api('/plans/premium/trial')).set('Cookie', cookie).send({ reason: 'Encore' }).expect(409)).body.code).toBe('PLAN_ALREADY_TRIAL');
  });
});
