import { createTable, Guest, openSession, registerTenant, startApp, TestApp } from './helpers';

interface ReceiptLine {
  name: string;
  quantity: number;
  totalMinor: number;
  offered: boolean;
  listPriceMinor: number | null;
}
interface Receipt {
  id: string;
  number: string;
  amountMinor: number;
  tableLabel: string;
  servedBy: string | null;
  lines: ReceiptLine[];
  requestIds?: string[];
}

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

  const year = new Date().getUTCFullYear();

  async function shop(name: string) {
    const owner = await registerTenant(t, name);
    await t.http.patch(owner.base).set(owner.auth).send({ maxActiveRequestsPerTable: 20, maxRequestsPerSession: 200 }).expect(200);
    const category = await t.http.post(`${owner.base}/menu/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201);
    const item = async (label: string, priceMinor: number) =>
      (await t.http.post(`${owner.base}/menu/items`).set(owner.auth).send({ categoryId: category.body.id, name: label, priceMinor }).expect(201)).body.id as string;
    const poulet = await item('Poulet braisé', 4000);
    const garba = await item('Garba', 3000);
    const bissap = await item('Bissap', 500);
    const table = await createTable(t, owner, '5');
    const act = (id: string, action: string) => t.http.post(`${owner.base}/requests/${id}/${action}`).set(owner.auth).send({});

    /** Commande servie par un téléphone de la table. */
    async function served(guest: Guest, items: { menuItemId: string; quantity: number }[]): Promise<string> {
      const res = await t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items }).expect(200);
      const id = res.body.request.id as string;
      await act(id, 'prepare').expect(200);
      await act(id, 'resolve').expect(200);
      return id;
    }
    return { owner, table, poulet, garba, bissap, act, served };
  }

  const guestReceipts = async (guest: Guest) => (await t.http.get('/api/v1/guest/receipts').set(guest.headers).expect(200)).body as Receipt[];

  it('CA-049-01 — un règlement crée un reçu numéroté, renvoyé au serveur', async () => {
    const { table, poulet, garba, bissap, act, served } = await shop('Reçu simple');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: poulet, quantity: 1 }, { menuItemId: garba, quantity: 1 }, { menuItemId: bissap, quantity: 1 }]);

    const res = await act(id, 'settle').expect(200);
    expect(res.body.paidAt).not.toBeNull();
    const [receipt] = res.body.receipts as Receipt[];
    expect(res.body.receipts).toHaveLength(1);
    expect(receipt).toMatchObject({ number: `${year}-0001`, amountMinor: 7500, tableLabel: '5', servedBy: 'Awa', requestIds: [id] });
    expect(receipt.lines.map((line) => line.name)).toEqual(['Bissap', 'Garba', 'Poulet braisé']);
  });

  it('CA-049-02 — numérotation par établissement, sans doublon ni trou en parallèle', async () => {
    const a = await shop('Reçus A');
    const b = await shop('Reçus B');
    const guestA1 = await openSession(t, a.table.code);
    const guestA2 = await openSession(t, a.table.code);
    const first = await a.served(guestA1, [{ menuItemId: a.garba, quantity: 1 }]);
    const second = await a.served(guestA2, [{ menuItemId: a.poulet, quantity: 1 }]);
    const [r1, r2] = await Promise.all([a.act(first, 'settle').expect(200), a.act(second, 'settle').expect(200)]);
    const numbers = [r1.body.receipts[0].number, r2.body.receipts[0].number].sort();
    expect(numbers).toEqual([`${year}-0001`, `${year}-0002`]);

    const guestB = await openSession(t, b.table.code);
    const other = await b.served(guestB, [{ menuItemId: b.garba, quantity: 1 }]);
    expect((await b.act(other, 'settle').expect(200)).body.receipts[0].number).toBe(`${year}-0001`);
  });

  it('CA-049-04 — régler la table : un reçu par session, chaque téléphone ne voit que le sien', async () => {
    const { owner, table, garba, poulet, bissap, served } = await shop('Reçu table');
    const sessionA = await openSession(t, table.code);
    const sessionB = await openSession(t, table.code);
    await served(sessionA, [{ menuItemId: garba, quantity: 1 }]);
    await served(sessionB, [{ menuItemId: poulet, quantity: 1 }, { menuItemId: bissap, quantity: 1 }]);

    const res = await t.http.post(`${owner.base}/requests/settle-table`).set(owner.auth).send({ tableId: table.tableId }).expect(200);
    expect(res.body).toMatchObject({ settled: 2, amountMinor: 7500 });
    const amounts = (res.body.receipts as Receipt[]).map((receipt) => receipt.amountMinor).sort((x, y) => x - y);
    expect(amounts).toEqual([3000, 4500]);

    const [mineA] = await guestReceipts(sessionA);
    const [mineB] = await guestReceipts(sessionB);
    expect(mineA.amountMinor).toBe(3000);
    expect(mineB.amountMinor).toBe(4500);
    expect(await guestReceipts(sessionA)).toHaveLength(1);
  });

  it('CA-049-05 — le client voit son reçu sur « Réglé · Merci », le plus récent en premier', async () => {
    const { owner, table, garba, poulet, act, served } = await shop('Reçu client');
    const guest = await openSession(t, table.code);
    // Deux commandes servies : régler la première ne termine pas la session.
    const first = await served(guest, [{ menuItemId: garba, quantity: 1 }]);
    const second = await served(guest, [{ menuItemId: poulet, quantity: 1 }]);
    await act(first, 'settle').expect(200);
    const session = await t.prisma.serviceRequest.findUniqueOrThrow({ where: { id: second }, select: { sessionId: true } });
    await t.http.post(`${owner.base}/requests/settle-session`).set(owner.auth).send({ sessionId: session.sessionId }).expect(200);

    // La session est réglée : le téléphone garde l'accès à ses reçus.
    expect((await t.http.get('/api/v1/guest/requests').set(guest.headers).expect(401)).body.code).toBe('TABLE_SESSION_SETTLED');
    const receipts = await guestReceipts(guest);
    expect(receipts.map((receipt) => receipt.amountMinor)).toEqual([4000, 3000]);
  });

  it('CA-049-06 — le reçu garde le prix du règlement', async () => {
    const { owner, table, poulet, act, served } = await shop('Reçu figé');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: poulet, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;
    await t.http.patch(`${owner.base}/menu/items/${poulet}`).set(owner.auth).send({ priceMinor: 4500 }).expect(200);

    const again = (await t.http.get(`${owner.base}/receipts`).query({ number: receipt.number }).set(owner.auth).expect(200)).body as Receipt;
    expect(again.lines[0]).toMatchObject({ name: 'Poulet braisé', totalMinor: 4000 });
    expect(again.amountMinor).toBe(4000);
    await expect(t.prisma.orderReceipt.delete({ where: { id: receipt.id } })).rejects.toThrow();
  });

  it('CA-049-07 — ligne offerte et prix promotionnel', async () => {
    const { owner, table, garba, bissap, act, served } = await shop('Reçu offert');
    await t.http.patch(`${owner.base}/menu/items/${garba}`).set(owner.auth).send({ promoPriceMinor: 2500 }).expect(200);
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: garba, quantity: 1 }, { menuItemId: bissap, quantity: 1 }]);
    const detail = await t.http.get(`${owner.base}/requests/${id}`).set(owner.auth).expect(200);
    const drink = (detail.body.items as { id: string; name: string }[]).find((line) => line.name === 'Bissap')!;
    await t.http.post(`${owner.base}/requests/${id}/items/${drink.id}/offer`).set(owner.auth).send({}).expect(200);

    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;
    expect(receipt.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Bissap', offered: true, totalMinor: 0 }),
        expect.objectContaining({ name: 'Garba', offered: false, totalMinor: 2500, listPriceMinor: 3000 }),
      ]),
    );
    expect(receipt.amountMinor).toBe(2500);
  });

  it('CA-049-10 — le lien public montre le reçu ; un lien modifié est introuvable', async () => {
    const { table, garba, act, served } = await shop('Reçu lien');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: garba, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;

    const link = await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).send({}).expect(200);
    const opened = await t.http.get(`/api/v1/receipts/public/${link.body.token}`).expect(200);
    expect(opened.body).toMatchObject({ number: receipt.number, amountMinor: 3000 });
    expect(opened.body.requestIds).toBeUndefined();

    const tampered = `${(link.body.token as string).slice(0, -2)}xx`;
    expect((await t.http.get(`/api/v1/receipts/public/${tampered}`).expect(404)).body.code).toBe('RECEIPT_NOT_FOUND');
  });

  it("CA-049-11 — cloisonnement : ni l'autre téléphone, ni un autre établissement", async () => {
    const { owner, table, garba, act, served } = await shop('Reçu cloison');
    const other = await shop('Reçu voisin');
    const mine = await openSession(t, table.code);
    const neighbour = await openSession(t, table.code);
    const id = await served(mine, [{ menuItemId: garba, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;

    expect(await guestReceipts(neighbour)).toEqual([]);
    await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(neighbour.headers).send({}).expect(404);
    // Hors de son établissement, la route ne révèle rien (404).
    await t.http.get(`${other.owner.base}/receipts`).query({ number: receipt.number }).set(owner.auth).expect(404);
    await t.http.get(`${other.owner.base}/receipts`).query({ number: receipt.number }).set(other.owner.auth).expect(404);
    await t.http.get(`${other.owner.base}/receipts/by-request/${id}`).set(other.owner.auth).expect(404);
    await t.http.post(`${other.owner.base}/receipts/${receipt.id}/link`).set(other.owner.auth).send({}).expect(404);
  });

  it('CA-049-12 — retrouver un reçu par son numéro ou par sa commande', async () => {
    const { owner, table, garba, act, served } = await shop('Reçu recherche');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: garba, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;

    const short = receipt.number.replace(/-0+/, '-');
    expect((await t.http.get(`${owner.base}/receipts`).query({ number: short }).set(owner.auth).expect(200)).body.id).toBe(receipt.id);
    expect((await t.http.get(`${owner.base}/receipts/by-request/${id}`).set(owner.auth).expect(200)).body.id).toBe(receipt.id);
    expect((await t.http.get(`${owner.base}/receipts`).query({ number: `${year}-9999` }).set(owner.auth).expect(404)).body.code).toBe('RECEIPT_NOT_FOUND');
  });

  it("CA-049-13 et CA-049-14 — accès client fermé après 60 minutes, l'établissement le garde", async () => {
    const { owner, table, garba, act, served } = await shop('Reçu expiré');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: garba, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;
    const link = await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).send({}).expect(200);

    // Règlement reculé de 61 minutes ; le lien expire avec l'accès client.
    const past = new Date(Date.now() - 61 * 60_000);
    await t.prisma.orderReceipt.update({ where: { id: receipt.id }, data: { createdAt: past } });
    await t.prisma.orderReceiptLink.updateMany({ where: { receiptId: receipt.id }, data: { expiresAt: new Date(past.getTime() + 60 * 60_000) } });

    expect(await guestReceipts(guest)).toEqual([]);
    const gone = await t.http.get(`/api/v1/receipts/public/${link.body.token}`).expect(410);
    expect(gone.body.code).toBe('RECEIPT_EXPIRED');
    expect(gone.body.lines).toBeUndefined();
    expect((await t.http.post(`/api/v1/guest/receipts/${receipt.id}/link`).set(guest.headers).send({}).expect(410)).body.code).toBe('RECEIPT_EXPIRED');

    // CA-049-14 : trois mois plus tard, le personnel l'affiche et rouvre un lien.
    await t.prisma.orderReceipt.update({ where: { id: receipt.id }, data: { createdAt: new Date(Date.now() - 90 * 24 * 3_600_000) } });
    expect((await t.http.get(`${owner.base}/receipts/by-request/${id}`).set(owner.auth).expect(200)).body.amountMinor).toBe(3000);
    const fresh = await t.http.post(`${owner.base}/receipts/${receipt.id}/link`).set(owner.auth).send({}).expect(200);
    await t.http.get(`/api/v1/receipts/public/${fresh.body.token}`).expect(200);
  });

  it('R13 — la création du reçu est au journal', async () => {
    const { owner, table, garba, act, served } = await shop('Reçu journal');
    const guest = await openSession(t, table.code);
    const id = await served(guest, [{ menuItemId: garba, quantity: 1 }]);
    const receipt = (await act(id, 'settle').expect(200)).body.receipts[0] as Receipt;
    const log = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'receipt.created', entityId: receipt.id } });
    expect(log.metadata).toMatchObject({ number: receipt.number, amountMinor: 3000 });
    expect(log.actorId).toBe(owner.userId);
  });
});
