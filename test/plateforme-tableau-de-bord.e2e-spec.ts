import { createPlatformAdmin } from '../src/resources/platform/platform';
import { SubscriptionService } from '../src/resources/subscription/subscription';
import { Account, createTable, openSession, registerTenant, startApp, TestApp, unique } from './helpers';

interface Dashboard {
  revenue: {
    mrrMinor: number;
    monthToDateMinor: number;
    previousMonthToDateMinor: number;
    months: { month: string; amountMinor: number }[];
    byMethod: { method: string; amountMinor: number }[];
  };
  accounts: {
    byState: Record<string, number>;
    byPlan: { plan: string; count: number }[];
    newThisMonth: number;
    lostThisMonth: number;
    conversion: { ended: number; converted: number };
  };
  todo: { tenantId: string; reason: string; days: number; phone: string | null; limit?: { kind: string; used: number; max: number } }[];
  usage: { ordersByDay: { day: string; count: number }[]; activeAccounts7d: number; topAccounts: { tenantId: string; orders: number }[] };
}

/**
 * Spec 050 — tableau de bord de la plateforme. Chaque test cite le critère couvert.
 * La base de test est partagée entre les suites : les chiffres globaux se comparent avant et après.
 */
describe('Spec 050 — tableau de bord de la plateforme', () => {
  let t: TestApp;
  let cookie: string;
  const DAY = 86_400_000;

  beforeAll(async () => {
    t = await startApp();
    const email = `${unique('admin')}@tabilo.test`;
    await createPlatformAdmin(t.prisma, email, 'Francis', 'mot-de-passe-plateforme-1');
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: 'mot-de-passe-plateforme-1' }).expect(200);
    cookie = (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  });
  afterAll(() => t.close());

  const platform = (method: 'get' | 'post', path: string) => t.http[method](`/api/v1/platform${path}`).set('Cookie', cookie);
  const dashboard = async () => (await platform('get', '/dashboard').expect(200)).body as Dashboard;
  const tenantIdOf = async (account: Account) => (await t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: account.userId } } } })).id;
  const setTenant = async (account: Account, data: { plan?: 'essentiel' | 'pro' | 'premium'; manuallySuspended?: boolean; paidUntil?: Date }) => {
    const id = await tenantIdOf(account);
    await t.prisma.tenant.update({ where: { id }, data });
    return id;
  };
  const pay = (tenantId: string, amountMinor: number, method = 'wave') =>
    platform('post', `/tenants/${tenantId}/payments`).send({ listAmountMinor: amountMinor, method, months: 1, plan: 'pro' }).expect(201);
  const payingTenant = async (name: string, data: Parameters<typeof setTenant>[1]) => {
    const owner = await registerTenant(t, name);
    await pay(await tenantIdOf(owner), 35_000);
    return setTenant(owner, data);
  };
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

  async function placeOrder(owner: Account): Promise<string> {
    const category = await t.http.post(`${owner.base}/menu/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201);
    const item = await t.http.post(`${owner.base}/menu/items`).set(owner.auth).send({ categoryId: category.body.id, name: 'Attiéké', priceMinor: 2000 }).expect(201);
    const guest = await openSession(t, (await createTable(t, owner)).code);
    const res = await t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items: [{ menuItemId: item.body.id, quantity: 1 }] }).expect(200);
    return res.body.request.id as string;
  }

  it('CA-050-01 — le revenu mensuel récurrent compte les comptes actifs et en retard', async () => {
    const before = await dashboard();
    await payingTenant('Mrr actif', { plan: 'pro' });
    await payingTenant('Mrr retard', { plan: 'essentiel', paidUntil: new Date(Date.now() - DAY) });
    await setTenant(await registerTenant(t, 'Mrr essai'), { plan: 'premium' });
    await payingTenant('Mrr suspendu', { plan: 'pro', manuallySuspended: true });
    const after = await dashboard();
    const price = async (key: 'pro' | 'essentiel') => (await t.prisma.planDefinition.findUniqueOrThrow({ where: { key } })).monthlyPriceMinor;
    expect(after.revenue.mrrMinor - before.revenue.mrrMinor).toBe((await price('pro')) + (await price('essentiel')));
  });

  it('CA-050-02 — l’encaissé du mois ignore les paiements annulés et se compare au mois précédent', async () => {
    const tenantId = await tenantIdOf(await registerTenant(t, 'Encaisse'));
    const before = await dashboard();
    await pay(tenantId, 35_000);
    const cancelled = (await pay(tenantId, 15_000)).body as { id: string };
    await platform('post', `/payments/${cancelled.id}/cancel`).send({ reason: 'Saisie en double' }).expect(200);
    const previous = (await pay(tenantId, 20_000)).body as { id: string };
    const now = new Date();
    await t.prisma.subscriptionPayment.update({ where: { id: previous.id }, data: { createdAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)) } });
    const after = await dashboard();
    expect(after.revenue.monthToDateMinor - before.revenue.monthToDateMinor).toBe(35_000);
    expect(after.revenue.previousMonthToDateMinor - before.revenue.previousMonthToDateMinor).toBe(20_000);
  });

  it('CA-050-03 — douze mois, à 0 sans paiement ; la répartition par moyen totalise le mois', async () => {
    const tenantId = await tenantIdOf(await registerTenant(t, 'Moyens'));
    await pay(tenantId, 15_000, 'cash');
    await pay(tenantId, 35_000, 'orange_money');
    const { revenue } = await dashboard();
    expect(revenue.months).toHaveLength(12);
    expect(revenue.months[11].month).toBe(new Date().toISOString().slice(0, 7));
    expect(revenue.months.every((row) => row.amountMinor >= 0)).toBe(true);
    expect(sum(revenue.byMethod.map((row) => row.amountMinor))).toBe(revenue.monthToDateMinor);
    expect(revenue.byMethod.map((row) => row.method)).toEqual(expect.arrayContaining(['cash', 'orange_money']));
  });

  it('CA-050-04 — un compte fermé n’entre dans aucune répartition, les totaux sont égaux', async () => {
    const owner = await registerTenant(t, 'Ferme');
    const tenantId = await tenantIdOf(owner);
    const before = await dashboard();
    const { name } = await t.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    await platform('post', `/tenants/${tenantId}/close`).send({ confirmName: name, reason: 'Demande du client' }).expect(200);
    const after = await dashboard();
    expect(sum(Object.values(before.accounts.byState)) - sum(Object.values(after.accounts.byState))).toBe(1);
    expect(sum(Object.values(after.accounts.byState))).toBe(sum(after.accounts.byPlan.map((row) => row.count)));
  });

  it('CA-050-05 — nouveaux comptes, comptes perdus et conversion des essais', async () => {
    let before = await dashboard();
    const created = await tenantIdOf(await registerTenant(t, 'Nouveau'));
    const lost = await tenantIdOf(await registerTenant(t, 'Perdu'));
    const back = await tenantIdOf(await registerTenant(t, 'Revenu'));
    await platform('post', `/tenants/${lost}/suspend`).send({ reason: 'Impayé constaté' }).expect(200);
    await platform('post', `/tenants/${back}/suspend`).send({ reason: 'Impayé constaté' }).expect(200);
    await platform('post', `/tenants/${back}/reactivate`).send({ reason: 'Accord trouvé' }).expect(200);
    let after = await dashboard();
    expect(created).toBeDefined();
    expect(after.accounts.newThisMonth - before.accounts.newThisMonth).toBe(3);
    expect(after.accounts.lostThisMonth - before.accounts.lostThisMonth).toBe(1);

    // Des comptes échus d'autres suites passeraient d'état pendant la mesure.
    await t.app.get(SubscriptionService).sweep();
    before = await dashboard();
    const trials = await Promise.all(['Essai 1', 'Essai 2', 'Essai 3', 'Essai 4'].map(async (name) => tenantIdOf(await registerTenant(t, name))));
    for (const tenantId of trials.slice(0, 3)) await pay(tenantId, 35_000);
    await t.prisma.tenant.update({ where: { id: trials[3] }, data: { paidUntil: new Date(Date.now() - DAY) } });
    await t.app.get(SubscriptionService).sweep();
    after = await dashboard();
    const ended = after.accounts.conversion.ended - before.accounts.conversion.ended;
    const converted = after.accounts.conversion.converted - before.accounts.conversion.converted;
    expect({ ended, converted }).toEqual({ ended: 4, converted: 3 });
  });

  it('CA-050-06 — « À traiter » : retard d’abord, essai, inactivité, limite ; jamais un compte suspendu', async () => {
    const late = await payingTenant('En retard', { paidUntil: new Date(Date.now() - 3 * DAY) });
    const ending = await setTenant(await registerTenant(t, 'Fin essai'), { paidUntil: new Date(Date.now() + 3 * DAY) });
    const sleepyOwner = await registerTenant(t, 'Endormi');
    const order = await placeOrder(sleepyOwner);
    await t.prisma.serviceRequest.update({ where: { id: order }, data: { createdAt: new Date(Date.now() - 15 * DAY) } });
    const sleepy = await tenantIdOf(sleepyOwner);
    const fullOwner = await registerTenant(t, 'Presque plein');
    const full = await setTenant(fullOwner, { plan: 'essentiel' });
    for (let index = 0; index < 12; index += 1) await createTable(t, fullOwner);
    const suspended = await setTenant(await registerTenant(t, 'Suspendu'), { manuallySuspended: true, paidUntil: new Date(Date.now() - 3 * DAY) });

    const { todo } = await dashboard();
    const mine = todo.filter((item) => [late, ending, sleepy, full, suspended].includes(item.tenantId));
    expect(mine.find((item) => item.tenantId === late && item.reason === 'past_due')).toMatchObject({ reason: 'past_due', days: 3, daysBeforeSuspension: 4 });
    expect(mine.find((item) => item.tenantId === ending && item.reason === 'trial_ending')).toMatchObject({ reason: 'trial_ending', days: 3 });
    expect(mine.find((item) => item.tenantId === sleepy && item.reason === 'inactive')).toMatchObject({ reason: 'inactive', days: 15 });
    expect(mine.find((item) => item.tenantId === full && item.reason === 'near_limit')).toMatchObject({ reason: 'near_limit', limit: { kind: 'tables', used: 12, max: 15 } });
    expect(mine.some((item) => item.tenantId === suspended)).toBe(false);
    expect(mine[0].tenantId).toBe(late);
  });

  it('CA-050-07 — sans téléphone du responsable, celui de l’établissement sert au contact ; absent sans numéro', async () => {
    const withPhone = await registerTenant(t, 'Avec numero');
    await t.http.patch(withPhone.base).set(withPhone.auth).send({ phone: '07 07 07 07 07' }).expect(200);
    const a = await setTenant(withPhone, { paidUntil: new Date(Date.now() + 2 * DAY) });
    const b = await setTenant(await registerTenant(t, 'Sans numero'), { paidUntil: new Date(Date.now() + 2 * DAY) });
    await t.prisma.user.updateMany({ where: { tenantId: { in: [a, b] } }, data: { phone: null } });
    const { todo } = await dashboard();
    expect(todo.find((item) => item.tenantId === a)?.phone).toBe('07 07 07 07 07');
    expect(todo.find((item) => item.tenantId === b)?.phone).toBeNull();
  });

  it('CA-050-08 — l’usage ne contient que des totaux, aucune donnée métier', async () => {
    const owner = await registerTenant(t, 'Usage');
    const before = await dashboard();
    const order = await placeOrder(owner);
    const response = await platform('get', '/dashboard').expect(200);
    const after = response.body as Dashboard;
    const today = new Date().toISOString().slice(0, 10);
    const count = (body: Dashboard) => body.usage.ordersByDay.find((row) => row.day === today)?.count ?? 0;
    expect(after.usage.ordersByDay).toHaveLength(30);
    expect(count(after) - count(before)).toBe(1);
    const raw = JSON.stringify(response.body);
    expect(raw).not.toContain(order);
    expect(raw).not.toMatch(/menuItem|sessionId|lines|"items"/);
  });

  it('CA-050-09 — un propriétaire ou un visiteur reçoit 404', async () => {
    const owner = await registerTenant(t, 'Curieux');
    await t.http.get('/api/v1/platform/dashboard').set(owner.auth).expect(404);
    await t.http.get('/api/v1/platform/dashboard').expect(404);
  });
});
