import { addStaff, createTable, registerTenant, startApp, type Account, type Floor, type TestApp } from './helpers';

describe('Spec 054 — retrait de la saisie de demande par le personnel', () => {
  let t: TestApp;
  let owner: Account;
  let floor: Floor;

  beforeAll(async () => {
    t = await startApp();
    owner = await registerTenant(t, 'Sans saisie');
    floor = await createTable(t, owner);
  });
  afterAll(() => t.close());

  it('CA-054-02 — la création de demande par le personnel n’existe plus', async () => {
    const types = await t.http.get(`${owner.base}/request-types`).set(owner.auth).expect(200);
    await t.http.post(`${owner.base}/requests`).set(owner.auth).send({ tableId: floor.tableId, requestTypeId: types.body[0].id }).expect(404);
    expect(await t.prisma.serviceRequest.count({ where: { tableId: floor.tableId } })).toBe(0);
  });

  it('CA-054-03 — la permission ne figure plus au catalogue ni dans les rôles', async () => {
    const catalog = await t.http.get(`${owner.base}/roles/permissions`).set(owner.auth).expect(200);
    expect(JSON.stringify(catalog.body)).not.toContain('requests.create');
    const waiter = await addStaff(t, owner, 'waiter');
    const membership = await t.prisma.membership.findFirstOrThrow({ where: { userId: waiter.userId }, include: { role: true } });
    expect(membership.role.permissions).not.toContain('requests.create');
    expect(await t.prisma.role.count({ where: { permissions: { has: 'requests.create' } } })).toBe(0);
  });
});
