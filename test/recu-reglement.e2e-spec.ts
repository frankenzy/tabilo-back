import { Account, createTable, Floor, Guest, openSession, registerTenant, startApp, TestApp } from './helpers';

/**
 * Spec 049 — Le reçu de règlement.
 * Chaque test cite le critère couvert (specs/049-recu-reglement/spec.md).
 */
describe('Spec 049 — reçu de règlement', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await startApp();
  });
  afterAll(() => t.close());

  interface Receipt {
    id: string;
    number: string;
    amountMinor: number;
    tableLabel: string;
    servedBy: string | null;
    requestIds: string[];
    showTabiloMention: boolean;
    establishment: { name: string };
    lines: { name: string; quantity: number; totalMinor: number; offered: boolean; listPriceMinor: number | null }[];
  }

  async function shop(name: string) {
    const owner = await registerTenant(t, name);
    await t.http.patch(owner.base).set(owner.auth).send({ maxActiveRequestsPerTable: 20, maxRequestsPerSession: 200 }).expect(200);
    const menu = `${owner.base}/menu`;
    const category = (await t.http.post(`${menu}/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201)).body.id as string;
    const item = async (label: string, priceMinor: number) =>
      (await t.http.post(`${menu}/items`).set(owner.auth).send({ categoryId: category, name: label, priceMinor }).expect(201)).body.id as string;
    const poulet = await item('Poulet braisé', 4000);
    const attieke = await item('Attiéké poisson', 3500);
    const coca = await item('Coca', 500);
    const table = await createTable(t, owner, '5');
    const act = (id: string, action: string) => t.http.post(`${owner.base}/requests/${id}/${action}`).set(owner.auth).send({});

    /** Commande servie d'un client, prête à régler. */
    async function served(guest: Guest, lines: { menuItemId: string; quantity: number }[]) {
      const res = await t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items: lines }).expect(200);
      const id = res.body.request.id as string;
      await act(id, 'prepare').expect(200);
      await act(id, 'resolve').expect(200);
      return { id, items: res.body.request.items as { id: string; name: string }[] };
    }
    return { owner, menu, poulet, attieke, coca, table, act, served };
  }

  const guestReceipts = async (guest: Guest) => (await t.http.get('/api/v1/guest/receipts').set(guest.headers).expect(200)).body as Receipt[];
  const settleTable = (owner: Account, table: Floor) => t.http.post(`${owner.base}/requests/settle-table`).set(owner.auth).send({ tableId: table.tableId });
  const nextSequence = (number: string) => Number(number.split('-')[1]);
  const year = String(new Date().getFullYear());

  it('CA-049-01 — régler une commande crée un reçu, renvoyé au personnel avec le numéro suivant', async () => {
    const { owner, poulet, attieke, table, act, served } = await shop('Reçu simple');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: poulet, quantity: 1 }, { menuItemId: attieke, quantity: 1 }]);

    const res = await act(order.id, 'settle').expect(200);
    const [receipt] = res.body.receipts as Receipt[];
    expect(res.body.receipts).toHaveLength(1);
    expect(receipt).toMatchObject({ number: `${year}-0001`, amountMinor: 7500, tableLabel: '5', servedBy: 'Awa', requestIds: [order.id] });
    expect(receipt.establishment.name).toBe('Reçu simple');
    expect(receipt.lines.map((line) => [line.name, line.quantity, line.totalMinor])).toEqual([
      ['Attiéké poisson', 1, 3500],
      ['Poulet braisé', 1, 4000],
    ]);
    const log = await t.prisma.auditLog.findFirstOrThrow({ where: { establishmentId: owner.establishmentId, action: 'receipt.created' } });
    expect(log.metadata).toMatchObject({ number: `${year}-0001`, amountMinor: 7500 });
  });

  it('CA-049-02 — numéros consécutifs par établissement, sans doublon, même en simultané', async () => {
    const a = await shop('Reçus A');
    const b = await shop('Reçus B');
    const guests = await Promise.all([openSession(t, a.table.code), openSession(t, a.table.code), openSession(t, a.table.code)]);
    const orders = [];
    for (const guest of guests) orders.push(await a.served(guest, [{ menuItemId: a.coca, quantity: 1 }]));
    const results = await Promise.all(orders.map((order) => a.act(order.id, 'settle')));
    const numbers = results.map((res) => (res.body.receipts as Receipt[])[0].number).sort();
    expect(numbers).toEqual([`${year}-0001`, `${year}-0002`, `${year}-0003`]);

    const guestB = await openSession(t, b.table.code);
    const orderB = await b.served(guestB, [{ menuItemId: b.coca, quantity: 1 }]);
    expect(((await b.act(orderB.id, 'settle').expect(200)).body.receipts as Receipt[])[0].number).toBe(`${year}-0001`);
  });

  it('CA-049-04 — régler la table : un reçu par session, chaque client ne voit que le sien', async () => {
    const { owner, poulet, coca, table, served } = await shop('Reçus par session');
    const aya = await openSession(t, table.code);
    const kofi = await openSession(t, table.code);
    const ayaOrder = await served(aya, [{ menuItemId: coca, quantity: 6 }]);
    const kofiOrder = await served(kofi, [{ menuItemId: poulet, quantity: 1 }, { menuItemId: coca, quantity: 1 }]);

    const res = await settleTable(owner, table).expect(200);
    const receipts = res.body.receipts as Receipt[];
    expect(receipts.map((receipt) => receipt.amountMinor).sort((x, y) => x - y)).toEqual([3000, 4500]);
    expect(receipts.map((receipt) => nextSequence(receipt.number)).sort()).toEqual([1, 2]);

    const ayaSees = await guestReceipts(aya);
    const kofiSees = await guestReceipts(kofi);
    expect(ayaSees.map((receipt) => receipt.requestIds)).toEqual([[ayaOrder.id]]);
    expect(kofiSees.map((receipt) => receipt.requestIds)).toEqual([[kofiOrder.id]]);
  });

  it('CA-049-05 — le client réglé voit son reçu (session terminée acceptée)', async () => {
    const { coca, table, act, served } = await shop('Reçu client');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 2 }]);
    await act(order.id, 'settle').expect(200);
    // Spec 027, R4 : la session est réglée ; la route reste ouverte au téléphone.
    expect((await t.http.get('/api/v1/guest/session').set(guest.headers)).status).toBe(401);
    const [receipt] = await guestReceipts(guest);
    expect(receipt).toMatchObject({ amountMinor: 1000, requestIds: [order.id] });
  });

  it('CA-049-06 — le reçu garde le prix du règlement', async () => {
    const { owner, menu, poulet, table, act, served } = await shop('Reçu figé');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: poulet, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    await t.http.patch(`${menu}/items/${poulet}`).set(owner.auth).send({ priceMinor: 4500 }).expect(200);
    const again = (await t.http.get(`${owner.base}/receipts`).query({ number: receipt.number }).set(owner.auth).expect(200)).body as Receipt;
    expect(again.lines[0].totalMinor).toBe(4000);
    expect(again.amountMinor).toBe(4000);
  });

  it('CA-049-07 — ligne offerte à 0 F et prix promotionnel', async () => {
    const { owner, menu, poulet, coca, table, act } = await shop('Reçu bonus');
    await t.http.patch(`${menu}/items/${poulet}`).set(owner.auth).send({ promoPriceMinor: 3000 }).expect(200);
    const guest = await openSession(t, table.code);
    const res = await t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items: [{ menuItemId: poulet, quantity: 1 }, { menuItemId: coca, quantity: 1 }] }).expect(200);
    const id = res.body.request.id as string;
    const cocaLine = (res.body.request.items as { id: string; name: string }[]).find((line) => line.name === 'Coca')!;
    await t.http.post(`${owner.base}/requests/${id}/items/${cocaLine.id}/offer`).set(owner.auth).send({}).expect(200);
    await act(id, 'prepare').expect(200);
    await act(id, 'resolve').expect(200);
    const [receipt] = (await act(id, 'settle').expect(200)).body.receipts as Receipt[];
    const byName = Object.fromEntries(receipt.lines.map((line) => [line.name, line]));
    expect(byName['Coca']).toMatchObject({ offered: true, totalMinor: 0 });
    expect(byName['Poulet braisé']).toMatchObject({ offered: false, totalMinor: 3000, listPriceMinor: 4000 });
    expect(receipt.amountMinor).toBe(3000);
  });

  it('CA-049-10 — lien public : le reçu sans connexion ; un lien modifié est introuvable', async () => {
    const { coca, table, act, served } = await shop('Reçu lien');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    const link = (await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).expect(200)).body as { token: string };
    const shown = (await t.http.get(`/api/v1/receipts/public/${link.token}`).expect(200)).body as Receipt;
    expect(shown.number).toBe(receipt.number);
    const tampered = `${link.token.slice(0, -2)}${link.token.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await t.http.get(`/api/v1/receipts/public/${tampered}`).expect(404)).body.code).toBe('RECEIPT_NOT_FOUND');
  });

  it('CA-049-11 — cloisonnement : autre session, autre établissement → 404', async () => {
    const { coca, table, act, served } = await shop('Reçu cloison');
    const other = await shop('Reçu voisin');
    const aya = await openSession(t, table.code);
    const kofi = await openSession(t, table.code);
    const order = await served(aya, [{ menuItemId: coca, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];

    expect(await guestReceipts(kofi)).toEqual([]);
    expect((await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(kofi.headers).expect(404)).body.code).toBe('RECEIPT_NOT_FOUND');
    await t.http.get(`${other.owner.base}/receipts`).query({ number: receipt.number }).set(other.owner.auth).expect(404);
    await t.http.get(`${other.owner.base}/receipts/by-request/${order.id}`).set(other.owner.auth).expect(404);
    await t.http.post(`${other.owner.base}/receipts/${receipt.id}/link`).set(other.owner.auth).send({}).expect(404);
  });

  it('CA-049-12 — retrouver un reçu par son numéro ou par la commande', async () => {
    const { owner, coca, table, act, served } = await shop('Reçu recherche');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 3 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    expect((await t.http.get(`${owner.base}/receipts`).query({ number: receipt.number }).set(owner.auth).expect(200)).body.id).toBe(receipt.id);
    expect((await t.http.get(`${owner.base}/receipts/by-request/${order.id}`).set(owner.auth).expect(200)).body.id).toBe(receipt.id);
    expect((await t.http.get(`${owner.base}/receipts`).query({ number: `${year}-9999` }).set(owner.auth).expect(404)).body.code).toBe('RECEIPT_NOT_FOUND');
    await t.http.get(`${owner.base}/receipts`).query({ number: 'abc' }).set(owner.auth).expect(400);
  });

  it('CA-049-13 — après 60 minutes, le client et le lien ne voient plus le reçu', async () => {
    const { coca, table, act, served } = await shop('Reçu expiré');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    const link = (await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).expect(200)).body as { token: string };

    // Le règlement date d'il y a 61 minutes ; le lien émis avec lui a expiré.
    const past = new Date(Date.now() - 61 * 60_000);
    await t.prisma.orderReceipt.update({ where: { id: receipt.id }, data: { createdAt: past, publicExpiresAt: new Date(past.getTime() + 60 * 60_000) } });

    expect(await guestReceipts(guest)).toEqual([]);
    expect((await t.http.get(`/api/v1/receipts/public/${link.token}`).expect(410)).body.code).toBe('RECEIPT_EXPIRED');
    expect((await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).expect(410)).body.code).toBe('RECEIPT_EXPIRED');
  });

  it('CA-049-14 — le personnel retrouve et repartage un vieux reçu (nouveau lien de 60 minutes)', async () => {
    const { owner, coca, table, act, served } = await shop('Reçu conservé');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    await t.prisma.orderReceipt.update({ where: { id: receipt.id }, data: { createdAt: new Date(Date.now() - 90 * 24 * 3600_000) } });

    expect((await t.http.get(`${owner.base}/receipts/by-request/${order.id}`).set(owner.auth).expect(200)).body.number).toBe(receipt.number);
    const link = (await t.http.post(`${owner.base}/receipts/${receipt.id}/link`).set(owner.auth).send({}).expect(200)).body as { token: string; expiresAt: string };
    expect(new Date(link.expiresAt).getTime() - Date.now()).toBeGreaterThan(59 * 60_000);
    expect((await t.http.get(`/api/v1/receipts/public/${link.token}`).expect(200)).body.id).toBe(receipt.id);
  });

  it('CA-049-15 — mention TABILO : présente en Pro, absente en Premium', async () => {
    const pro = await shop('Reçu Pro');
    const premium = await shop('Reçu Premium');
    const establishment = await t.prisma.establishment.findUniqueOrThrow({ where: { id: premium.owner.establishmentId }, select: { tenantId: true } });
    await t.prisma.tenant.update({ where: { id: establishment.tenantId }, data: { plan: 'premium' } });

    for (const [shopOf, expected] of [[pro, true], [premium, false]] as const) {
      const guest = await openSession(t, shopOf.table.code);
      const order = await shopOf.served(guest, [{ menuItemId: shopOf.coca, quantity: 1 }]);
      const [receipt] = (await shopOf.act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
      expect(receipt.showTabiloMention).toBe(expected);
    }
  });

  it('Traçabilité — un reçu ne se supprime pas', async () => {
    const { coca, table, act, served } = await shop('Reçu permanent');
    const guest = await openSession(t, table.code);
    const order = await served(guest, [{ menuItemId: coca, quantity: 1 }]);
    const [receipt] = (await act(order.id, 'settle').expect(200)).body.receipts as Receipt[];
    await expect(t.prisma.orderReceipt.delete({ where: { id: receipt.id } })).rejects.toThrow();
  });
});
