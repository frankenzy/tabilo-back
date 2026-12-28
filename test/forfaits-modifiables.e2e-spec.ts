import type { PlanKey } from '../src/commons/constants/plans';
import { PlanCatalogService } from '../src/commons/services/plan-catalog.service';
import { createPlatformAdmin } from '../src/resources/platform/platform';
import { Account, createTable, openSession, registerTenant, startApp, TestApp, unique } from './helpers';

interface PlanView {
  key: PlanKey;
  name: string;
  monthlyPriceMinor: number;
  limits: { establishments: number | null; tablesPerEstablishment: number | null; staffPerEstablishment: number | null };
  features: string[];
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  accounts: number;
  mrrMinor: number;
}

const ALL = ['bundles', 'promotions', 'yearly_stats', 'custom_roles', 'options', 'exports', 'loyalty'];
const INITIAL = {
  essentiel: { name: 'Essentiel', monthlyPriceMinor: 15_000, maxEstablishments: 1, maxTablesPerEstablishment: 15, maxStaffPerEstablishment: 5, features: [] as string[] },
  pro: { name: 'Pro', monthlyPriceMinor: 35_000, maxEstablishments: 3, maxTablesPerEstablishment: 50, maxStaffPerEstablishment: 20, features: ALL },
  premium: { name: 'Premium', monthlyPriceMinor: 75_000, maxEstablishments: null, maxTablesPerEstablishment: null, maxStaffPerEstablishment: null, features: ALL },
};

/**
 * Spec 051 — forfaits modifiables depuis la console. Chaque test cite le critère couvert.
 * Le catalogue est partagé par toutes les suites : chaque test remet les valeurs de départ.
 */
describe('Spec 051 — forfaits modifiables', () => {
  let t: TestApp;
  let cookie: string;
  let secondCookie: string;

  const login = async (name: string) => {
    const email = `${unique('admin')}@tabilo.test`;
    await createPlatformAdmin(t.prisma, email, name, 'mot-de-passe-plateforme-1');
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: 'mot-de-passe-plateforme-1' }).expect(200);
    return (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  };

  beforeAll(async () => {
    t = await startApp();
    cookie = await login('Francis');
    secondCookie = await login('Awa');
  });
  afterEach(async () => {
    for (const [key, values] of Object.entries(INITIAL)) await t.prisma.planDefinition.update({ where: { key: key as PlanKey }, data: values });
    t.app.get(PlanCatalogService).invalidate();
  });
  afterAll(() => t.close());

  const plans = async () => (await t.http.get('/api/v1/platform/plans').set('Cookie', cookie).expect(200)).body.plans as PlanView[];
  const plan = async (key: PlanKey) => (await plans()).find((row) => row.key === key)!;
  const valuesOf = (row: PlanView) => ({
    name: row.name,
    monthlyPriceMinor: row.monthlyPriceMinor,
    maxEstablishments: row.limits.establishments,
    maxTablesPerEstablishment: row.limits.tablesPerEstablishment,
    maxStaffPerEstablishment: row.limits.staffPerEstablishment,
    features: row.features,
  });
  const update = async (key: PlanKey, patch: Record<string, unknown>, status = 200) => {
    const row = await plan(key);
    return t.http.put(`/api/v1/platform/plans/${key}`).set('Cookie', cookie).send({ ...valuesOf(row), reason: 'Offre de lancement', version: row.version, ...patch }).expect(status);
  };
  const preview = async (key: PlanKey, patch: Record<string, unknown>) =>
    (await t.http.post(`/api/v1/platform/plans/${key}/preview`).set('Cookie', cookie).send({ ...valuesOf(await plan(key)), ...patch }).expect(200)).body as {
      accounts: number;
      overLimit: { kind: string; max: number; accounts: number }[];
      featuresAdded: string[];
      featuresRemoved: string[];
    };
  const setPlan = (account: Account, key: PlanKey) => t.prisma.tenant.updateMany({ where: { users: { some: { id: account.userId } } }, data: { plan: key } });

  it('CA-051-01 — les valeurs de départ sont celles de la spec 034', async () => {
    const rows = await plans();
    expect(rows.map(valuesOf)).toEqual([INITIAL.essentiel, INITIAL.pro, INITIAL.premium]);
  });

  it('CA-051-02 — chaque formule affiche ses comptes, son revenu et sa dernière modification', async () => {
    const owner = await registerTenant(t, 'Forfait compte');
    await setPlan(owner, 'essentiel');
    const { tenantId } = await t.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    await t.http.post(`/api/v1/platform/tenants/${tenantId}/payments`).set('Cookie', cookie).send({ listAmountMinor: 15_000, method: 'wave', months: 1, plan: 'essentiel' }).expect(201);
    const essentiel = await plan('essentiel');
    expect(essentiel.accounts).toBeGreaterThanOrEqual(1);
    expect(essentiel.mrrMinor % 15_000).toBe(0);
    expect(essentiel.mrrMinor).toBeGreaterThanOrEqual(15_000);
    expect(essentiel.updatedAt).toBeNull();
    await update('essentiel', { monthlyPriceMinor: 16_000 });
    expect(await plan('essentiel')).toMatchObject({ updatedBy: 'Francis', monthlyPriceMinor: 16_000 });
    expect((await plan('essentiel')).updatedAt).not.toBeNull();
  });

  it('CA-051-03 — ajouter la fidélité à l’Essentiel l’ouvre aux comptes Essentiel', async () => {
    const owner = await registerTenant(t, 'Forfait fidelite');
    await setPlan(owner, 'essentiel');
    const category = await t.http.post(`${owner.base}/menu/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201);
    const item = await t.http.post(`${owner.base}/menu/items`).set(owner.auth).send({ categoryId: category.body.id, name: 'Garba', priceMinor: 1000 }).expect(201);
    const body = { stampsRequired: 10, minOrderMinor: 2000, rewardItemId: item.body.id };
    expect((await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send(body).expect(403)).body.code).toBe('PLAN_FEATURE_LOCKED');
    await update('essentiel', { features: ['loyalty'] });
    await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send(body).expect(200);
    const account = (await t.http.get('/api/v1/auth/me').set(owner.auth).expect(200)).body.account;
    expect(account.features).toEqual(['loyalty']);
    expect(account.featurePlans).toMatchObject({ loyalty: 'Essentiel', promotions: 'Pro' });
  });

  it('CA-051-04 — retirer les promotions de Pro ferme leur gestion, la promotion en cours reste visible', async () => {
    const owner = await registerTenant(t, 'Forfait promo');
    const menu = `${owner.base}/menu`;
    const category = await t.http.post(`${menu}/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201);
    const poulet = await t.http.post(`${menu}/items`).set(owner.auth).send({ categoryId: category.body.id, name: 'Poulet', priceMinor: 3500 }).expect(201);
    const coca = await t.http.post(`${menu}/items`).set(owner.auth).send({ categoryId: category.body.id, name: 'Coca', priceMinor: 500 }).expect(201);
    await t.http.patch(`${menu}/items/${poulet.body.id}`).set(owner.auth).send({ promoPriceMinor: 3000 }).expect(200);
    await update('pro', { features: ALL.filter((feature) => feature !== 'promotions') });
    const locked = await t.http.patch(`${menu}/items/${coca.body.id}`).set(owner.auth).send({ promoPriceMinor: 400 }).expect(403);
    expect(locked.body.code).toBe('PLAN_FEATURE_LOCKED');
    const guest = await openSession(t, (await createTable(t, owner)).code);
    const menuSeen = (await t.http.get('/api/v1/guest/session').set(guest.headers).expect(200)).body.menu as { items: { id: string; promoPriceMinor: number | null }[] }[];
    expect(menuSeen.flatMap((section) => section.items).find((row) => row.id === poulet.body.id)?.promoPriceMinor).toBe(3000);
  });

  it('CA-051-05 — hausser la limite de tables permet une 16e table', async () => {
    const owner = await registerTenant(t, 'Forfait tables');
    await setPlan(owner, 'essentiel');
    for (let index = 0; index < 15; index += 1) await createTable(t, owner);
    const area = await t.http.post(`${owner.base}/areas`).set(owner.auth).send({ name: 'Terrasse' }).expect(201);
    const sixteenth = { areaId: area.body.id, label: 'T16', seats: 4 };
    expect((await t.http.post(`${owner.base}/tables`).set(owner.auth).send(sixteenth).expect(403)).body.code).toBe('PLAN_LIMIT_REACHED');
    await update('essentiel', { maxTablesPerEstablishment: 20 });
    await t.http.post(`${owner.base}/tables`).set(owner.auth).send(sixteenth).expect(201);
  });

  it('CA-051-06 — baisser une limite : l’aperçu compte les comptes au-delà, rien n’est supprimé', async () => {
    const owner = await registerTenant(t, 'Forfait etablissements');
    await t.http.post('/api/v1/establishments').set(owner.auth).send({ name: 'Deuxième maquis' }).expect(201);
    const before = await preview('pro', { maxEstablishments: 2 });
    await t.http.post('/api/v1/establishments').set(owner.auth).send({ name: 'Troisième maquis' }).expect(201);
    const after = await preview('pro', { maxEstablishments: 2 });
    const over = (body: typeof after) => body.overLimit.find((row) => row.kind === 'establishments')!.accounts;
    expect(over(after) - over(before)).toBe(1);
    await update('pro', { maxEstablishments: 2 });
    const tenantId = (await t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: owner.userId } } } })).id;
    expect(await t.prisma.establishment.count({ where: { tenantId, archivedAt: null } })).toBe(3);
    const fourth = await t.http.post('/api/v1/establishments').set(owner.auth).send({ name: 'Quatrième maquis' }).expect(403);
    expect(fourth.body.code).toBe('PLAN_LIMIT_REACHED');
  });

  it('CA-051-07 — un nouveau prix ne touche pas les reçus déjà émis', async () => {
    const owner = await registerTenant(t, 'Forfait prix');
    const tenantId = (await t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: owner.userId } } } })).id;
    const receipt = (await t.http.post(`/api/v1/platform/tenants/${tenantId}/payments`).set('Cookie', cookie)
      .send({ listAmountMinor: 35_000, method: 'wave', months: 1, plan: 'pro' }).expect(201)).body as { id: string };
    await update('pro', { monthlyPriceMinor: 40_000 });
    expect((await t.prisma.subscriptionPayment.findUniqueOrThrow({ where: { id: receipt.id } })).amountMinor).toBe(35_000);
    expect((await plan('pro')).monthlyPriceMinor).toBe(40_000);
    const overview = (await t.http.get(`${owner.base}/subscription`).set(owner.auth).expect(200)).body as { catalog: { key: string; monthlyPriceMinor: number }[] };
    expect(overview.catalog.find((row) => row.key === 'pro')?.monthlyPriceMinor).toBe(40_000);
  });

  it('CA-051-08 — saisie refusée : motif, prix, limite, nom d’une autre formule', async () => {
    const res = (patch: Record<string, unknown>, status: number) => update('essentiel', patch, status);
    expect((await res({ reason: '' }, 400)).body.details).toEqual(expect.arrayContaining([expect.stringContaining('Motif')]));
    expect((await res({ monthlyPriceMinor: 0 }, 400)).body.details).toEqual(expect.arrayContaining([expect.stringContaining('Prix mensuel')]));
    expect((await res({ maxTablesPerEstablishment: 0 }, 400)).body.details).toEqual(expect.arrayContaining([expect.stringContaining('Tables')]));
    const taken = await res({ name: 'pro' }, 422);
    expect(taken.body).toMatchObject({ code: 'PLAN_NAME_TAKEN' });
    expect(valuesOf(await plan('essentiel'))).toEqual(INITIAL.essentiel);
  });

  it('CA-051-09 — la modification est inscrite au journal plateforme, avant et après', async () => {
    await update('premium', { monthlyPriceMinor: 80_000, reason: 'Hausse 2027' });
    const entry = await t.prisma.platformAuditLog.findFirstOrThrow({ where: { action: 'platform.plan_definition_updated' }, orderBy: { createdAt: 'desc' } });
    expect(entry).toMatchObject({ reason: 'Hausse 2027', tenantId: null, before: expect.objectContaining({ key: 'premium', monthlyPriceMinor: 75_000 }), after: expect.objectContaining({ monthlyPriceMinor: 80_000 }) });
    expect(await t.prisma.auditLog.count({ where: { action: 'platform.plan_definition_updated' } })).toBe(0);
  });

  it('CA-051-10 — un propriétaire connecté voit le module sans se reconnecter', async () => {
    const owner = await registerTenant(t, 'Forfait connecte');
    await setPlan(owner, 'essentiel');
    expect((await t.http.get('/api/v1/auth/me').set(owner.auth).expect(200)).body.account.features).toEqual([]);
    await update('essentiel', { features: ['exports'] });
    expect((await t.http.get('/api/v1/auth/me').set(owner.auth).expect(200)).body.account.features).toEqual(['exports']);
  });

  it('CA-051-11 — le second enregistrement sur la même version est refusé', async () => {
    const row = await plan('pro');
    const body = { ...valuesOf(row), reason: 'Ajustement', version: row.version };
    await t.http.put('/api/v1/platform/plans/pro').set('Cookie', cookie).send({ ...body, monthlyPriceMinor: 36_000 }).expect(200);
    const second = await t.http.put('/api/v1/platform/plans/pro').set('Cookie', secondCookie).send({ ...body, monthlyPriceMinor: 37_000 }).expect(409);
    expect(second.body.code).toBe('PLAN_VERSION_CONFLICT');
    expect((await plan('pro')).monthlyPriceMinor).toBe(36_000);
  });

  it('CA-051-12 — un propriétaire reçoit 404 sur les routes des forfaits', async () => {
    const owner = await registerTenant(t, 'Forfait curieux');
    await t.http.get('/api/v1/platform/plans').set(owner.auth).expect(404);
    await t.http.put('/api/v1/platform/plans/pro').set(owner.auth).send({}).expect(404);
  });
});
