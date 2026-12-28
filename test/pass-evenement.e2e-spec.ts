import { createPlatformAdmin } from '../src/resources/platform/platform';
import { EventPassesService } from '../src/resources/event-passes/event-passes';
import { Account, addStaff, createTable, Floor, guestRequest, openSession, PASSWORD, registerTenant, startApp, TestApp, unique } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();

interface PassRow {
  id: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  receiptNumber: string | null;
  priceMinor: number;
}

/** Spec 069 — Pass Événement. Le temps avance en déplaçant les dates du pass en base ; aucune tâche planifiée ne tourne. */
describe('Spec 069 — Pass Événement', () => {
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

  const platform = (method: 'get' | 'post' | 'put', path: string) => t.http[method](`/api/v1/platform${path}`).set('Cookie', cookie);
  const tenantOf = (account: Account) => t.prisma.tenant.findFirstOrThrow({ where: { users: { some: { id: account.userId } } } });
  const ask = (account: Account, offerKey = 'EVENEMENT_25', desiredStartAt = inFuture(HOUR)) =>
    t.http.post(`${account.base}/event-pass`).set(account.auth).send({ offerKey, desiredStartAt });
  const latest = (account: Account) => t.prisma.eventPass.findFirstOrThrow({ where: { establishmentId: account.establishmentId }, orderBy: { createdAt: 'desc' } });
  const confirm = (passId: string, startsAt = inFuture(0)) => platform('post', `/event-passes/${passId}/confirm`).send({ startsAt, method: 'wave' });
  const cancel = (passId: string) => platform('post', `/event-passes/${passId}/cancel`).send({ reason: 'Fête annulée' });
  const rowOf = (body: { passes: PassRow[] }, id: string) => body.passes.find((pass) => pass.id === id)!;
  const scan = (floor: Floor) => t.http.post('/api/v1/guest/sessions').send({ code: floor.code });

  async function activePass(account: Account, offerKey = 'EVENEMENT_25') {
    await ask(account, offerKey).expect(201);
    const pass = await latest(account);
    await confirm(pass.id).expect(200);
    return latest(account);
  }
  /** Le pass s'est terminé il y a `sinceEnd` ms. */
  const endPass = (passId: string, sinceEnd: number) =>
    t.prisma.eventPass.update({ where: { id: passId }, data: { startsAt: new Date(Date.now() - 48 * HOUR - sinceEnd), endsAt: new Date(Date.now() - sinceEnd) } });
  const newTable = (account: Account, areaId: string, label: string) => t.http.post(`${account.base}/tables`).set(account.auth).send({ areaId, label, seats: 4 });
  const fillTables = async (account: Account, floor: Floor, total: number) => {
    const { tenantId } = await t.prisma.diningTable.findUniqueOrThrow({ where: { id: floor.tableId } });
    await t.prisma.diningTable.createMany({
      data: Array.from({ length: total - 1 }, (_, index) => ({
        tenantId, establishmentId: account.establishmentId, areaId: floor.areaId, label: `R${index + 2}`, createdAt: new Date(Date.now() + (index + 1) * 1000),
      })),
    });
  };

  it('CA-069-01 — demande : paiement attendu, préparation ouverte, commandes refusées', async () => {
    const owner = await registerTenant(t, 'Mariage');
    const floor = await createTable(t, owner);
    const res = await ask(owner).expect(201);
    expect(res.body).toMatchObject({ phase: 'preparing', passes: [{ status: 'pending_payment', priceMinor: 5000, startsAt: null }], refusal: { code: 'EVENT_PASS_PENDING' } });
    await newTable(owner, floor.areaId, 'Tente').expect(201);
    expect((await scan(floor).expect(403)).body.code).toBe('EVENT_CLOSED');
    const me = await t.http.get('/api/v1/auth/me').set(owner.auth).expect(200);
    expect(me.body.account).toMatchObject({ eventMode: true, features: [], planName: 'Pass Événement' });
    expect((await ask(owner).expect(403)).body.code).toBe('EVENT_PASS_PENDING');
  });

  it('CA-069-01 — deux demandes simultanées ne font qu’un pass', async () => {
    const owner = await registerTenant(t, 'Double demande');
    const responses = await Promise.all([ask(owner), ask(owner)]);
    expect(responses.map((res) => res.status).sort()).toEqual([201, 403]);
  });

  it('CA-069-02 — confirmation : reçu, fin à +48 h, commandes seulement au début', async () => {
    const owner = await registerTenant(t, 'Concert');
    const floor = await createTable(t, owner);
    await ask(owner).expect(201);
    const { id } = await latest(owner);
    const startsAt = inFuture(3 * HOUR);
    const row = rowOf((await confirm(id, startsAt).expect(200)).body, id);
    expect(row).toMatchObject({ status: 'scheduled', startsAt, endsAt: new Date(Date.parse(startsAt) + 48 * HOUR).toISOString() });
    expect(row.receiptNumber).toMatch(/^\d{4}-\d{4,}$/);
    expect((await scan(floor).expect(403)).body.code).toBe('EVENT_CLOSED');

    const earlier = rowOf((await platform('post', `/event-passes/${id}/reschedule`).send({ startsAt: inFuture(0), reason: 'Avancé par le client' }).expect(200)).body, id);
    expect(earlier.status).toBe('active');
    const guest = await openSession(t, floor.code);
    await guestRequest(t, guest);
    expect((await platform('post', `/event-passes/${id}/reschedule`).send({ startsAt: inFuture(DAY), reason: 'Trop tard' }).expect(409)).body.code).toBe('PASS_NOT_SCHEDULED');
    const receipts = await t.http.get(`${owner.base}/subscription`).set(owner.auth).expect(200);
    expect(receipts.body.payments).toMatchObject([{ planName: 'Pass Événement 25', isEventPass: true, amountMinor: 5000 }]);
  });

  it.each([['EVENEMENT_25', 25], ['EVENEMENT_100', 100]])('CA-069-03 — %s : une table de plus que %i est refusée', async (offer, max) => {
    const owner = await registerTenant(t, offer);
    const floor = await createTable(t, owner);
    await activePass(owner, offer);
    await fillTables(owner, floor, max - 1);
    await newTable(owner, floor.areaId, 'Dernière').expect(201);
    const refused = await newTable(owner, floor.areaId, 'De trop').expect(403);
    expect(refused.body).toMatchObject({ code: 'PLAN_LIMIT_REACHED', message: expect.stringContaining(`${max} tables`) });
  });

  it('CA-069-04 — la 6e personne est refusée, propriétaire compris', async () => {
    const owner = await registerTenant(t, 'Équipe');
    await activePass(owner);
    for (let index = 0; index < 4; index += 1) await addStaff(t, owner, 'waiter');
    const roles = await t.http.get(`${owner.base}/roles`).set(owner.auth).expect(200);
    const roleId = (roles.body as { id: string; key: string }[]).find((role) => role.key === 'waiter')!.id;
    const refused = await t.http.post(`${owner.base}/staff`).set(owner.auth).send({ email: `${unique('w')}@example.test`, firstName: 'Six', lastName: 'Test', roleId, password: PASSWORD }).expect(403);
    expect(refused.body.code).toBe('PLAN_LIMIT_REACHED');
  });

  it('CA-069-05, CA-069-06 et CA-069-07 — fin, clôture, pause, puis mêmes QR codes', async () => {
    const owner = await registerTenant(t, 'Kermesse');
    const floor = await createTable(t, owner);
    const pass = await activePass(owner);
    const guest = await openSession(t, floor.code);
    const requestId = await guestRequest(t, guest);

    await endPass(pass.id, 1000);
    expect((await scan(floor).expect(403)).body.code).toBe('EVENT_CLOSED');
    const blocked = await t.http.post('/api/v1/guest/requests').set(guest.headers).send({ requestTypeId: guest.typeIds[0] }).expect(403);
    expect(blocked.body).toMatchObject({ code: 'EVENT_CLOSED', message: 'Ce service n’est pas ouvert pour le moment.' });
    await t.http.get('/api/v1/guest/requests').set(guest.headers).expect(200);
    await t.http.post(`${owner.base}/requests/${requestId}/accept`).set(owner.auth).send({}).expect(200);

    await endPass(pass.id, 2 * HOUR + 1000);
    expect((await t.http.get('/api/v1/guest/requests').set(guest.headers).expect(403)).body.code).toBe('EVENT_CLOSED');
    await t.http.get(`${owner.base}/requests`).set(owner.auth).expect(200);
    expect((await newTable(owner, floor.areaId, 'Pause').expect(403)).body.code).toBe('EVENT_PAUSED');
    expect((await t.http.get(`${owner.base}/event-pass/status`).set(owner.auth).expect(200)).body).toEqual({ phase: 'paused', pass: null });

    await activePass(owner);
    await openSession(t, floor.code);
    expect(await t.prisma.serviceRequest.count({ where: { establishmentId: owner.establishmentId } })).toBe(1);
  });

  it('CA-069-08 — deux confirmations simultanées : un seul reçu', async () => {
    const owner = await registerTenant(t, 'Double');
    await ask(owner).expect(201);
    const { id } = await latest(owner);
    const responses = await Promise.all([confirm(id), confirm(id)]);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(responses.find((res) => res.status === 409)!.body.code).toBe('ALREADY_CONFIRMED');
    expect(await t.prisma.subscriptionPayment.count({ where: { eventPassId: id } })).toBe(1);
  });

  it('CA-069-09 — le quatrième pass en 30 jours est refusé', async () => {
    const owner = await registerTenant(t, 'Habitué');
    for (const daysAgo of [20, 12, 4]) {
      const pass = await activePass(owner);
      await endPass(pass.id, daysAgo * DAY);
    }
    const refused = await ask(owner).expect(422);
    expect(refused.body).toMatchObject({ code: 'EVENT_LIMIT_REACHED', message: expect.stringContaining('forfait mensuel') });
    await ask(owner, 'EVENEMENT_25', inFuture(12 * DAY)).expect(201);
    expect((await confirm((await latest(owner)).id).expect(422)).body.code).toBe('EVENT_LIMIT_REACHED');
  });

  it('CA-069-10 — permissions et cloisonnement', async () => {
    const owner = await registerTenant(t, 'Droits');
    const manager = await addStaff(t, owner, 'manager');
    const waiter = await addStaff(t, owner, 'waiter');
    const other = await registerTenant(t, 'Voisin');
    await ask(waiter).expect(403);
    await t.http.get(`${waiter.base}/event-pass`).set(waiter.auth).expect(403);
    await t.http.get(`${owner.base}/event-pass`).set(other.auth).expect(404);
    await ask(manager).expect(201);
    await t.http.get(`${waiter.base}/event-pass/status`).set(waiter.auth).expect(200);
    const { id } = await latest(owner);
    await t.http.post(`/api/v1/platform/event-passes/${id}/confirm`).set(owner.auth).send({ startsAt: inFuture(0), method: 'wave' }).expect(404);
    await t.http.post(`/api/v1/platform/event-passes/${id}/cancel`).set(owner.auth).send({ reason: 'Tentative' }).expect(404);
    const foreign = await createTable(t, other);
    const choice = await t.http.put(`${owner.base}/event-pass/selection`).set(owner.auth).send({ tableIds: [foreign.tableId], userIds: [] }).expect(404);
    expect(choice.body.code).toBe('SELECTION_UNKNOWN');
  });

  it('CA-069-11 — un forfait mensuel actif refuse le pass, sans rien changer au compte', async () => {
    const owner = await registerTenant(t, 'Mensuel');
    const tenant = await tenantOf(owner);
    await platform('post', `/tenants/${tenant.id}/payments`).send({ listAmountMinor: 15_000, method: 'wave', months: 1, plan: tenant.plan }).expect(201);
    expect((await ask(owner).expect(403)).body.code).toBe('MONTHLY_PLAN_ACTIVE');
    expect(await tenantOf(owner)).toMatchObject({ eventMode: false, accountState: 'active' });
  });

  it('CA-069-12 — de 100 à 25 tables : rien n’est supprimé, seules les tables gardées répondent', async () => {
    const owner = await registerTenant(t, 'Grand puis petit');
    const first = await createTable(t, owner);
    const large = await activePass(owner, 'EVENEMENT_100');
    await fillTables(owner, first, 29);
    const last = await newTable(owner, first.areaId, 'VIP').expect(201);
    const vip = { ...first, tableId: last.body.id as string, code: (await t.prisma.qrCode.findFirstOrThrow({ where: { tableId: last.body.id } })).code };
    await t.prisma.diningTable.update({ where: { id: vip.tableId }, data: { createdAt: new Date(Date.now() + DAY) } });
    await endPass(large.id, 3 * HOUR);

    await activePass(owner, 'EVENEMENT_25');
    expect(await t.prisma.diningTable.count({ where: { establishmentId: owner.establishmentId, archivedAt: null } })).toBe(30);
    await scan(first).expect(201);
    expect((await scan(vip).expect(403)).body.code).toBe('EVENT_CLOSED');

    const { selection } = (await t.http.get(`${owner.base}/event-pass`).set(owner.auth).expect(200)).body as { selection: { tables: { id: string }[] } };
    const kept = selection.tables.slice(-25).map((table) => table.id);
    const save = (tableIds: string[]) => t.http.put(`${owner.base}/event-pass/selection`).set(owner.auth).send({ tableIds, userIds: [] });
    expect((await save(kept.slice(1)).expect(422)).body.code).toBe('SELECTION_SIZE');
    await save(kept).expect(200);
    await scan(vip).expect(201);
    await scan(first).expect(403);
  });

  it('CA-069-13 — équipe : la personne non gardée est refusée pendant le pass, jamais le propriétaire', async () => {
    const owner = await registerTenant(t, 'Équipe réduite');
    const large = await activePass(owner, 'EVENEMENT_100');
    const staff: Account[] = [];
    for (let index = 0; index < 6; index += 1) staff.push(await addStaff(t, owner, 'waiter'));
    await endPass(large.id, 3 * HOUR);
    await activePass(owner, 'EVENEMENT_25');
    const read = (account: Account) => t.http.get(`${account.base}/requests`).set(account.auth);
    await read(staff[0]).expect(200);
    expect((await read(staff[5]).expect(403)).body.code).toBe('EVENT_STAFF_INACTIVE');
    const userIds = staff.slice(2).map((member) => member.userId);
    await t.http.put(`${owner.base}/event-pass/selection`).set(owner.auth).send({ tableIds: [], userIds }).expect(200);
    await read(staff[5]).expect(200);
    await read(staff[0]).expect(403);
    await read(owner).expect(200);
  });

  it('CA-069-14 — annuler avant le début rend l’essai ; pendant, met en pause', async () => {
    const owner = await registerTenant(t, 'Pluie');
    const floor = await createTable(t, owner);
    const { paidUntil } = await tenantOf(owner);
    await ask(owner).expect(201);
    const { id } = await latest(owner);
    await confirm(id, inFuture(DAY)).expect(200);
    await cancel(id).expect(200);
    expect(await tenantOf(owner)).toMatchObject({ eventMode: false, accountState: 'trial', paidUntil });
    expect((await t.prisma.subscriptionPayment.findUniqueOrThrow({ where: { eventPassId: id } })).cancelReason).toBe('Fête annulée');
    await scan(floor).expect(201);
    expect((await confirm(id).expect(409)).body.code).toBe('PASS_CANCELLED');

    const running = await activePass(owner);
    await cancel(running.id).expect(200);
    expect((await scan(floor).expect(403)).body.code).toBe('EVENT_CLOSED');
    expect((await t.http.get(`${owner.base}/event-pass/status`).set(owner.auth).expect(200)).body.phase).toBe('paused');
  });

  it('CA-069-15 — un paiement mensuel met fin au pass et rouvre le compte', async () => {
    const owner = await registerTenant(t, 'Conquis');
    const floor = await createTable(t, owner);
    const pass = await activePass(owner);
    const tenant = await tenantOf(owner);
    expect((await platform('post', `/tenants/${tenant.id}/extend`).send({ days: 5 }).expect(409)).body.code).toBe('EVENT_MODE');
    await platform('post', `/tenants/${tenant.id}/payments`).send({ listAmountMinor: 15_000, method: 'wave', months: 1, plan: tenant.plan }).expect(201);
    expect(await tenantOf(owner)).toMatchObject({ eventMode: false, accountState: 'active' });
    expect((await latest(owner)).cancelReason).toBe('Passage à un forfait mensuel');
    expect((await t.prisma.subscriptionPayment.findUniqueOrThrow({ where: { eventPassId: pass.id } })).cancelledAt).toBeNull();
    await scan(floor).expect(201);
  });

  it('CA-069-16 — le pass compte dans l’encaissé, pas dans le revenu mensuel récurrent', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const finance = async () => (await platform('get', `/finance/overview?period=${month}`).expect(200)).body.collected;
    const mrr = async () => (await platform('get', '/dashboard').expect(200)).body.revenue.mrrMinor;
    const before = { collected: await finance(), mrr: await mrr() };
    const owner = await registerTenant(t, 'Finance');
    const pass = await activePass(owner, 'EVENEMENT_100');
    const after = await finance();
    expect(after.eventsMinor - before.collected.eventsMinor).toBe(19_500);
    expect(after.subscriptionsMinor).toBe(before.collected.subscriptionsMinor);
    expect(after.totalMinor - before.collected.totalMinor).toBe(19_500);
    expect(await mrr()).toBe(before.mrr);
    const payment = await t.prisma.subscriptionPayment.findUniqueOrThrow({ where: { eventPassId: pass.id } });
    expect((await platform('post', `/payments/${payment.id}/cancel`).send({ reason: 'Erreur' }).expect(409)).body.code).toBe('EVENT_PAYMENT');
  });

  it('CA-069-17 — une seule alerte, 6 h avant la fin, au propriétaire et au gérant', async () => {
    const owner = await registerTenant(t, 'Alerte');
    const manager = await addStaff(t, owner, 'manager');
    const waiter = await addStaff(t, owner, 'waiter');
    const pass = await activePass(owner);
    const service = t.app.get(EventPassesService);
    const alerted = async () => (await t.prisma.notification.findMany({ where: { establishmentId: owner.establishmentId, type: 'event_pass.ending' } })).map((row) => row.userId).sort();
    await service.sendEndingAlerts(new Date(pass.endsAt!.getTime() - 6 * HOUR - 1000));
    expect(await alerted()).toEqual([]);
    const due = new Date(pass.endsAt!.getTime() - 6 * HOUR);
    await Promise.all([service.sendEndingAlerts(due), service.sendEndingAlerts(due)]);
    await service.sendEndingAlerts(due);
    expect(await alerted()).toEqual([owner.userId, manager.userId].sort());
    expect(await alerted()).not.toContain(waiter.userId);
  });

  it('CA-069-18 — un nouveau prix ne touche pas les demandes déjà faites', async () => {
    const early = await registerTenant(t, 'Avant');
    await ask(early).expect(201);
    const catalog = (await platform('get', '/event-passes').expect(200)).body as { offers: { key: string; version: number }[] };
    const offer = catalog.offers.find((row) => row.key === 'EVENEMENT_25')!;
    const values = { name: 'Événement 25', priceMinor: 6000, maxTables: 30, maxStaff: 6, durationHours: 24, reason: 'Essai de prix', version: offer.version };
    await platform('put', '/event-passes/offers/EVENEMENT_25').send(values).expect(200);
    expect((await platform('put', '/event-passes/offers/EVENEMENT_25').send(values).expect(409)).body.code).toBe('OFFER_CHANGED');
    const late = await registerTenant(t, 'Après');
    await activePass(late);
    expect(await latest(early)).toMatchObject({ priceMinor: 5000, maxTables: 25 });
    const pass = await latest(late);
    expect(pass).toMatchObject({ priceMinor: 6000, maxTables: 30 });
    expect(pass.endsAt!.getTime() - pass.startsAt!.getTime()).toBe(24 * HOUR);
    await platform('put', '/event-passes/offers/EVENEMENT_25').send({ ...values, priceMinor: 5000, maxTables: 25, maxStaff: 5, durationHours: 48, version: offer.version + 1 }).expect(200);
    await platform('put', '/event-passes/settings').send({ maxPasses: 1, windowDays: 30, reason: 'Test' }).expect(200);
    await endPass(pass.id, 3 * HOUR);
    expect((await ask(late).expect(422)).body.code).toBe('EVENT_LIMIT_REACHED');
    await platform('put', '/event-passes/settings').send({ maxPasses: 3, windowDays: 30, reason: 'Test' }).expect(200);
  });

  it('CA-069-21 — les offres se lisent sans compte, sans version ni auteur', async () => {
    const { body } = await t.http.get('/api/v1/event-offers').expect(200);
    expect(body).toEqual([
      { key: 'EVENEMENT_25', name: 'Événement 25', priceMinor: 5000, maxTables: 25, maxStaff: 5, durationHours: 48 },
      { key: 'EVENEMENT_100', name: 'Événement 100', priceMinor: 19_500, maxTables: 100, maxStaff: 20, durationHours: 48 },
    ]);
  });

  it('CA-069-19 — aucun module de forfait, même en formule premium', async () => {
    const owner = await registerTenant(t, 'Modules');
    await t.prisma.tenant.update({ where: { id: (await tenantOf(owner)).id }, data: { plan: 'premium' } });
    await activePass(owner);
    const refused = await t.http.get(`${owner.base}/analytics/sales?period=year`).set(owner.auth).expect(403);
    expect(refused.body.code).toBe('PLAN_FEATURE_LOCKED');
  });
});
