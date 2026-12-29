import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPlatformAdmin } from '../src/resources/platform/platform-admin';
import { PrivacyService } from '../src/resources/privacy/privacy';
import { Account, addStaff, createTable, guestRequest, openSession, PASSWORD, registerTenant, startApp, TestApp, unique, uniquePhone } from './helpers';

const LIMIT = 10;

/** Spec 070 — essai limité à 10 commandes, un par téléphone. */
describe('Spec 070 — essai limité', () => {
  let t: TestApp;
  let cookie: string;

  beforeAll(async () => {
    t = await startApp();
    const email = `${unique('admin')}@example.test`;
    await createPlatformAdmin(t.prisma, email, 'Francis', 'mot-de-passe-plateforme-1');
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: 'mot-de-passe-plateforme-1' }).expect(200);
    cookie = (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  });
  afterAll(() => t.close());

  const platform = (path: string) => t.http.post(`/api/v1/platform${path}`).set('Cookie', cookie);
  const tenantOf = (account: Account) => t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: account.userId } } } });
  const trialOf = async (account: Account) => (await t.http.get('/api/v1/auth/me').set(account.auth).expect(200)).body.account.trialOrders;
  const alertsOf = (account: Account) => t.prisma.notification.count({ where: { userId: account.userId, type: 'trial.orders_reached' } });

  /** Un restaurant en essai, comme après une vraie inscription, avec un plat et une table. */
  async function trialShop(name: string) {
    const owner = await registerTenant(t, name);
    const { id: tenantId } = await tenantOf(owner);
    await t.prisma.tenant.update({ where: { id: tenantId }, data: { trialOrderLimit: LIMIT } });
    await t.prisma.establishment.update({ where: { id: owner.establishmentId }, data: { maxActiveRequestsPerTable: 50, maxRequestsPerSession: 100 } });
    const category = await t.http.post(`${owner.base}/menu/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201);
    const item = await t.http.post(`${owner.base}/menu/items`).set(owner.auth).send({ categoryId: category.body.id, name: 'Garba', priceMinor: 1500 }).expect(201);
    const floor = await createTable(t, owner);
    const order = async () => {
      const guest = await openSession(t, floor.code);
      return t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items: [{ menuItemId: item.body.id, quantity: 1 }] });
    };
    const orders = async (count: number) => {
      const ids: string[] = [];
      for (let done = 0; done < count; done += 1) {
        const res = await order();
        expect(res.status).toBe(200);
        ids.push(res.body.request.id as string);
      }
      return ids;
    };
    return { owner, tenantId, floor, order, orders };
  }

  const signup = (phone: string) => {
    const email = `${unique('essai')}@example.test`;
    return t.http.post('/api/v1/auth/register').send({
      organizationName: 'Fêtes SARL', establishmentName: 'Kermesse', firstName: 'Awa', lastName: 'Koné', phone, email, password: PASSWORD, acceptTerms: true,
    });
  };
  const accountOf = async (token: string) => (await t.http.get('/api/v1/auth/me').set({ Authorization: `Bearer ${token}` }).expect(200)).body;

  it('CA-070-01 et 03 — dix commandes, la onzième refusée ; le service en cours continue', async () => {
    const { owner, floor, order, orders } = await trialShop('Dix');
    const manager = await addStaff(t, owner, 'manager');
    const waiter = await addStaff(t, owner, 'waiter');
    const [first] = await orders(LIMIT - 1);
    expect(await trialOf(owner)).toEqual({ used: LIMIT - 1, max: LIMIT });
    expect(await alertsOf(owner)).toBe(0);
    await orders(1);

    expect((await order()).body.code).toBe('TRIAL_ORDERS_REACHED');
    expect((await order()).status).toBe(403);
    await guestRequest(t, await openSession(t, floor.code));
    await t.http.post(`${owner.base}/requests/${first}/prepare`).set(owner.auth).send({}).expect(200);
    await t.http.post(`${owner.base}/requests/${first}/resolve`).set(owner.auth).send({}).expect(200);
    expect(await Promise.all([owner, manager, waiter].map(alertsOf))).toEqual([1, 1, 0]);
  });

  it('CA-070-01 — une commande annulée compte', async () => {
    const { owner, tenantId, orders } = await trialShop('Annulée');
    const [id] = await orders(1);
    await t.prisma.serviceRequest.update({ where: { id }, data: { status: 'cancelled' } });
    expect((await tenantOf(owner)).id).toBe(tenantId);
    expect(await trialOf(owner)).toEqual({ used: 1, max: LIMIT });
  });

  it('CA-070-02 — deux commandes simultanées : une seule prend la dernière place', async () => {
    const { order, orders } = await trialShop('Simultanées');
    await orders(LIMIT - 1);
    const statuses = (await Promise.all([order(), order()])).map((res) => res.status);
    expect(statuses.sort()).toEqual([200, 403]);
  });

  it('CA-070-04 — un paiement d’abonnement ou une prolongation rouvre les commandes', async () => {
    const paid = await trialShop('Payé');
    await paid.orders(LIMIT);
    await platform(`/tenants/${paid.tenantId}/payments`).send({ listAmountMinor: 15_000, method: 'wave', months: 1, plan: 'essentiel' }).expect(201);
    await paid.orders(1);
    expect(await trialOf(paid.owner)).toBeNull();

    const extended = await trialShop('Prolongé');
    await extended.orders(LIMIT);
    await platform(`/tenants/${extended.tenantId}/extend`).send({ days: 3 }).expect((res) => expect(res.status).toBeLessThan(300));
    await extended.orders(1);
  });

  it('CA-070-05 — un pass Événement sert plus de dix commandes', async () => {
    const { owner, orders } = await trialShop('Mariage');
    await orders(LIMIT);
    await t.http.post(`${owner.base}/event-pass`).set(owner.auth).send({ offerKey: 'EVENEMENT_25', desiredStartAt: new Date(Date.now() + 3_600_000).toISOString() }).expect(201);
    const pass = await t.prisma.eventPass.findFirstOrThrow({ where: { establishmentId: owner.establishmentId } });
    await platform(`/event-passes/${pass.id}/confirm`).send({ startsAt: new Date().toISOString(), method: 'wave' }).expect(200);
    await orders(2);
    expect(await trialOf(owner)).toBeNull();
  });

  it('CA-070-06 — même numéro écrit autrement : compte sans essai, qui peut demander un pass', async () => {
    const digits = uniquePhone();
    const first = await accountOf((await signup(digits).expect(201)).body.accessToken);
    expect(first.account).toMatchObject({ state: 'trial', trialOrders: { used: 0, max: LIMIT } });

    const token = (await signup(`+225 ${digits.replace(/(..)/g, '$1 ').trim()}`).expect(201)).body.accessToken as string;
    const second = await accountOf(token);
    expect(second.account).toMatchObject({ state: 'suspended', trialOrders: { used: 0, max: 0 } });
    const base = `/api/v1/establishments/${second.memberships[0].establishment.id}`;
    const auth = { Authorization: `Bearer ${token}` };
    expect((await t.http.get(`${base}/requests`).set(auth).expect(403)).body.code).toBe('ACCOUNT_SUSPENDED');
    await t.http.post(`${base}/event-pass`).set(auth).send({ offerKey: 'EVENEMENT_25', desiredStartAt: new Date(Date.now() + 3_600_000).toISOString() }).expect(201);
    await t.http.get(`${base}/requests`).set(auth).expect(200);
  });

  it('CA-070-06 — changer son numéro après l’inscription ne rend pas l’essai', async () => {
    const digits = uniquePhone();
    const { accessToken } = (await signup(digits).expect(201)).body;
    await t.http.patch('/api/v1/auth/me').set({ Authorization: `Bearer ${accessToken}` }).send({ phone: uniquePhone() }).expect(200);
    const again = await accountOf((await signup(digits).expect(201)).body.accessToken);
    expect(again.account.state).toBe('suspended');
  });

  it('CA-070-07 — deux inscriptions simultanées : un seul essai', async () => {
    const digits = uniquePhone();
    const responses = await Promise.all([signup(digits), signup(digits)]);
    expect(responses.map((res) => res.status)).toEqual([201, 201]);
    const states = await Promise.all(responses.map(async (res) => (await accountOf(res.body.accessToken)).account.state));
    expect(states.sort()).toEqual(['suspended', 'trial']);
  });

  it('CA-070-08 — comptes d’avant : aucune limite, numéro repris du propriétaire le plus ancien', async () => {
    const shop = await trialShop('Ancien');
    await t.prisma.tenant.update({ where: { id: shop.tenantId }, data: { trialOrderLimit: null, trialPhone: null } });
    await shop.orders(LIMIT + 1);
    expect(await trialOf(shop.owner)).toBeNull();

    const { phone } = await t.prisma.user.findUniqueOrThrow({ where: { id: shop.owner.userId } });
    const migration = readFileSync(join(__dirname, '../prisma/migrations/20261229100000_essai_limite/migration.sql'), 'utf8');
    const backfill = migration.slice(migration.indexOf('UPDATE "Tenant"')).replace(/;\s*$/, ` AND t.id = '${shop.tenantId}'`);
    await t.prisma.$executeRawUnsafe(backfill);
    expect((await tenantOf(shop.owner)).trialPhone).toBe(phone);
  });

  it('CA-070-10 — le numéro disparaît avec le compte effacé', async () => {
    const { tenantId } = await trialShop('Effacé');
    await t.prisma.tenant.update({ where: { id: tenantId }, data: { closedAt: new Date(), deleteAfter: new Date(Date.now() - 1000) } });
    await t.app.get(PrivacyService).eraseDue();
    expect((await t.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } })).trialPhone).toBeNull();
  });
});
