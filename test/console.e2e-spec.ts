import { createPlatformAdmin } from '../src/resources/platform/platform';
import { SubscriptionService } from '../src/resources/subscription/subscription';
import { Account, createTable, registerTenant, startApp, TestApp, unique } from './helpers';

interface Row {
  id: string;
  accountState: string;
}
interface Dashboard {
  revenue: { mrrMinor: number };
  accounts: { byState: Record<string, number>; paying: number; payingLate: number };
  todo: { tenantId: string; reason: string; expectedMinor?: number; daysBeforeSuspension?: number; phone: string | null }[];
  payoutsToApprove: { count: number; netMinor: number; month: string } | null;
  recentActivity: unknown[];
}
interface Detail extends Row {
  paidUntil: string;
  usage: { establishments: number; maxTables: number; maxStaff: number };
  payments: { id: string; number: string; paidUntilIfCancelled: string | null }[];
}

/** Spec 065 — console. La base de test est partagée : les chiffres globaux se comparent avant et après. */
describe('Spec 065 — console de la plateforme', () => {
  let t: TestApp;
  let cookie: string;
  const DAY = 86_400_000;
  const MINUTE = 60_000;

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
  const list = async (query: object) => (await platform('get', '/tenants').query(query).expect(200)).body as Row[];
  const detail = async (id: string) => (await platform('get', `/tenants/${id}`).expect(200)).body as Detail;
  const tenantIdOf = async (owner: Account) => (await t.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } })).tenantId;
  const dueAt = (id: string, paidUntil: Date) => t.prisma.tenant.update({ where: { id }, data: { paidUntil } });
  const pay = async (id: string, months = 1) =>
    (await platform('post', `/tenants/${id}/payments`).send({ listAmountMinor: 35_000 * months, method: 'wave', months, plan: 'pro' }).expect(201)).body as { id: string; number: string };

  it('CA-065-04 — en retard dès l’échéance, partout, sans la tâche horaire', async () => {
    const id = await tenantIdOf(await registerTenant(t, 'Echu'));
    await pay(id);
    const before = await dashboard();
    await dueAt(id, new Date(Date.now() - MINUTE));
    const after = await dashboard();

    expect((await t.prisma.tenant.findUniqueOrThrow({ where: { id } })).accountState).toBe('active');
    expect(after.todo.find((item) => item.tenantId === id && item.reason === 'past_due')).toMatchObject({ expectedMinor: 35_000 });
    expect(after.accounts.byState.past_due - before.accounts.byState.past_due).toBe(1);
    expect((await list({ state: 'past_due' })).some((row) => row.id === id)).toBe(true);
    expect((await list({ state: 'active' })).some((row) => row.id === id)).toBe(false);
    expect((await detail(id)).accountState).toBe('past_due');
    const receivables = (await platform('get', '/finance/receivables').expect(200)).body as { overdue: { tenantId: string }[]; upcoming: { tenantId: string }[] };
    expect(receivables.overdue.some((row) => row.tenantId === id)).toBe(true);
    expect(receivables.upcoming.some((row) => row.tenantId === id)).toBe(false);
  });

  it('CA-065-04 — les filtres suivent la même règle que l’état enregistré par la tâche horaire', async () => {
    const day = (days: number) => new Date(Date.now() + days * DAY);
    const cases = { trial: day(2), active: day(10), past_due: day(-2), suspended: day(-8) };
    for (const [state, due] of Object.entries(cases)) {
      const id = await tenantIdOf(await registerTenant(t, `Etat ${state}`));
      if (state === 'active') await pay(id);
      await dueAt(id, due);
      const found = await Promise.all(Object.keys(cases).map(async (filter) => ((await list({ state: filter })).some((row) => row.id === id) ? filter : null)));
      expect(found.filter(Boolean)).toEqual([state]);
      await t.prisma.$transaction((tx) => t.app.get(SubscriptionService).refreshState(tx, id));
      expect((await t.prisma.tenant.findUniqueOrThrow({ where: { id } })).accountState).toBe(state);
    }
  });

  it('CA-065-05 — un essai terminé sans paiement valable n’est pas un compte payant', async () => {
    const never = await tenantIdOf(await registerTenant(t, 'Jamais paye'));
    const cancelled = await tenantIdOf(await registerTenant(t, 'Paiement annule'));
    const payment = await pay(cancelled);
    await platform('post', `/payments/${payment.id}/cancel`).send({ reason: 'Saisi par erreur' }).expect(200);
    const before = await dashboard();
    const plansBefore = (await platform('get', '/plans').expect(200)).body as { plans: { mrrMinor: number }[] };
    for (const id of [never, cancelled]) await dueAt(id, new Date(Date.now() - MINUTE));
    const after = await dashboard();
    const plansAfter = (await platform('get', '/plans').expect(200)).body as { plans: { mrrMinor: number }[] };

    for (const id of [never, cancelled]) expect(after.todo.find((item) => item.tenantId === id)).toMatchObject({ reason: 'trial_expired', expectedMinor: 35_000 });
    expect(after.accounts.paying).toBe(before.accounts.paying);
    expect(after.accounts.payingLate).toBe(before.accounts.payingLate);
    expect(after.revenue.mrrMinor).toBe(before.revenue.mrrMinor);
    const total = ({ plans }: typeof plansAfter) => plans.reduce((sum, plan) => sum + plan.mrrMinor, 0);
    expect(total(plansAfter)).toBe(total(plansBefore));
    expect(total(plansAfter)).toBe(after.revenue.mrrMinor);
  });

  it('CA-065-06 — le téléphone du propriétaire passe avant celui de l’établissement', async () => {
    const owner = await registerTenant(t, 'Deux numeros');
    const id = await tenantIdOf(owner);
    await t.http.patch(owner.base).set(owner.auth).send({ phone: '01 02 03 04 05' }).expect(200);
    await t.prisma.user.update({ where: { id: owner.userId }, data: { phone: '0707070707' } });
    await dueAt(id, new Date(Date.now() + 2 * DAY));
    const phone = async () => (await dashboard()).todo.find((item) => item.tenantId === id)?.phone;
    expect(await phone()).toBe('0707070707');
    await t.prisma.user.update({ where: { id: owner.userId }, data: { phone: null } });
    expect(await phone()).toBe('01 02 03 04 05');
  });

  it('CA-065-08 — les versements à valider se comptent, avec leur total et le mois du plus ancien', async () => {
    const before = (await dashboard()).payoutsToApprove;
    const influencer = await t.prisma.influencer.create({
      data: { fullName: 'Awa Koné', displayName: 'Awa', phone: '0708000001', payoutOperator: 'wave', payoutPhone: '0708000001', payoutName: 'Awa Koné' },
    });
    const draft = (period: string, netMinor: number) => ({
      influencerId: influencer.id, period, grossMinor: netMinor, withholdingRateBps: 0, withholdingMinor: 0, netMinor, operator: 'wave' as const, phone: '0708000001', accountName: 'Awa Koné',
    });
    await t.prisma.payout.createMany({ data: [draft('2020-02', 6_000), draft('2020-01', 4_000)] });
    const after = (await dashboard()).payoutsToApprove!;
    expect({ count: after.count - (before?.count ?? 0), netMinor: after.netMinor - (before?.netMinor ?? 0), month: after.month }).toEqual({ count: 2, netMinor: 10_000, month: '2020-01' });
    await t.prisma.payout.deleteMany({ where: { influencerId: influencer.id } });
  });

  it('CA-065-09 — un compte se retrouve par nom, propriétaire, téléphone ou reçu', async () => {
    const owner = await registerTenant(t, unique('Recherche'));
    const id = await tenantIdOf(owner);
    await registerTenant(t, 'Voisin');
    const digits = String(Date.now()).slice(-8);
    const phone = `07${digits}`;
    const spaced = phone.match(/../g)!.join(' ');
    const lastName = `Zadi${digits}`;
    await t.prisma.user.update({ where: { id: owner.userId }, data: { phone, firstName: 'Mariam', lastName } });
    const { name } = await t.prisma.tenant.findUniqueOrThrow({ where: { id } });
    const { number } = await pay(id);
    for (const q of [name, `mariam ${lastName.toLowerCase()}`, owner.email, phone, spaced, `+225 ${spaced}`, `00225${phone}`, number]) {
      expect({ q, ids: (await list({ q })).map((row) => row.id) }).toEqual({ q, ids: [id] });
    }
    expect(await list({ q: '%' })).toEqual([]);
    await t.http.get('/api/v1/platform/tenants').query({ q: phone }).set(owner.auth).expect(404);
  });

  it('CA-065-09 — un employé ne fait pas ressortir le compte de son patron', async () => {
    const owner = await registerTenant(t, 'Avec employe');
    const role = await t.prisma.role.findFirstOrThrow({ where: { key: 'waiter', tenantId: null } });
    const email = `${unique('serveur')}@example.test`;
    await t.http.post(`${owner.base}/staff`).set(owner.auth).send({ email, firstName: 'Koffi', lastName: 'Yao', roleId: role.id, password: 'Motdepasse-solide-1' }).expect(201);
    expect(await list({ q: email })).toEqual([]);
  });

  it('CA-065-12 — l’échéance annoncée avant une annulation est celle qui s’applique', async () => {
    const id = await tenantIdOf(await registerTenant(t, 'Annulations'));
    await pay(id, 3);
    await pay(id, 1);
    const cancelAndCheck = async (index: number) => {
      const payment = (await detail(id)).payments[index];
      await platform('post', `/payments/${payment.id}/cancel`).send({ reason: 'Saisi par erreur' }).expect(200);
      const after = await detail(id);
      expect(after.paidUntil).toBe(payment.paidUntilIfCancelled);
      expect(after.payments[index].paidUntilIfCancelled).toBeNull();
    };
    await cancelAndCheck(1);
    await cancelAndCheck(0);
  });

  it('CA-065-13 — la fiche donne l’usage à comparer aux limites d’une autre formule', async () => {
    const owner = await registerTenant(t, 'Usage');
    for (let index = 0; index < 3; index += 1) await createTable(t, owner);
    expect((await detail(await tenantIdOf(owner))).usage).toEqual({ establishments: 1, maxTables: 3, maxStaff: 1 });
  });

  it('R4 — cinq actions récentes au plus', async () => {
    const id = await tenantIdOf(await registerTenant(t, 'Actif au journal'));
    for (let index = 0; index < 6; index += 1) await platform('post', `/tenants/${id}/extend`).send({ days: 1 }).expect(200);
    expect((await dashboard()).recentActivity).toHaveLength(5);
  });
});
