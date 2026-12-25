import { createPlatformAdmin } from '../src/resources/platform/platform';
import { PlatformFinanceService } from '../src/resources/platform/platform-finance';
import { registerTenant, startApp, TestApp, unique } from './helpers';

const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);

interface Entry {
  id: string;
  amountMinor: number;
  version: number;
  cancelledAt: string | null;
  attachment: { mime: string; size: number } | null;
}
interface Balances {
  accounts: { account: string; balanceMinor: number }[];
  totalMinor: number;
}

describe('Spec 057 — finance de la plateforme', () => {
  let t: TestApp;
  let cookie: string;

  beforeAll(async () => {
    t = await startApp();
    const email = `${unique('admin')}@tabilo.test`;
    await createPlatformAdmin(t.prisma, email, 'Francis', 'mot-de-passe-plateforme-1');
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: 'mot-de-passe-plateforme-1' }).expect(200);
    cookie = (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  });
  afterAll(() => t.close());

  const get = (path: string) => t.http.get(`/api/v1/platform/finance${path}`).set('Cookie', cookie);
  const post = (path: string, body: object) => t.http.post(`/api/v1/platform/finance${path}`).set('Cookie', cookie).send(body);
  const put = (path: string, body: object) => t.http.put(`/api/v1/platform/finance${path}`).set('Cookie', cookie).send(body);
  const expense = (values: Record<string, unknown> = {}) =>
    post('/entries', { kind: 'expense', amountMinor: 30_000, date: today(), category: 'equipment', account: 'cash', label: 'Impression 200 QR', ...values });
  const overview = async (period: string) => (await get(`/overview?period=${period}`).expect(200)).body;
  const balance = async (account: string) => ((await get(`/treasury?period=${thisMonth()}`).expect(200)).body as Balances).accounts.find((row) => row.account === account)!.balanceMinor;
  const lastLog = (action: string) => t.prisma.platformAuditLog.findFirst({ where: { action: `platform.finance.${action}` }, orderBy: { createdAt: 'desc' } });
  const payment = async (amountMinor: number, method: string) => {
    const owner = await registerTenant(t, unique('Fin'));
    const { tenantId } = await t.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const res = await t.http.post(`/api/v1/platform/tenants/${tenantId}/payments`).set('Cookie', cookie).send({ listAmountMinor: amountMinor, method, months: 1, plan: 'pro' }).expect(201);
    return { tenantId, paymentId: res.body.id as string };
  };

  it('CA-057-01 — sans session plateforme, la finance répond 404', async () => {
    await t.http.get(`/api/v1/platform/finance/overview?period=${thisMonth()}`).expect(404);
    const owner = await registerTenant(t, 'Intrus finance');
    await t.http.get(`/api/v1/platform/finance/overview?period=${thisMonth()}`).set(owner.auth).expect(404);
    await get('/overview?period=2026-13').expect(400);
  });

  it('CA-057-02 — enregistrer une dépense', async () => {
    const before = await overview(thisMonth());
    const cashBefore = await balance('cash');
    const res = await expense().expect(201);
    expect(res.body).toMatchObject({ kind: 'expense', amountMinor: 30_000, category: 'equipment', account: 'cash', label: 'Impression 200 QR', createdBy: 'Francis' });
    expect((await overview(thisMonth())).spentMinor).toBe(before.spentMinor + 30_000);
    expect(await balance('cash')).toBe(cashBefore - 30_000);
    expect((await lastLog('entry.created'))?.after).toMatchObject({ id: res.body.id, amountMinor: 30_000 });
  });

  it('CA-057-03 — dépense invalide refusée, rien créé', async () => {
    const count = await t.prisma.financeEntry.count();
    for (const values of [{ amountMinor: 0 }, { amountMinor: -5 }, { amountMinor: 1.5 }, { category: 'xyz' }, { account: 'xyz' }, { label: 'a' }, { date: '19/12/2026' }]) {
      await expense(values).expect(400);
    }
    const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 10);
    expect((await expense({ date: tomorrow }).expect(422)).body.code).toBe('DATE_IN_FUTURE');
    expect((await expense({ date: '2025-02-30' }).expect(422)).body.code).toBe('DATE_INVALID');
    expect(await t.prisma.financeEntry.count()).toBe(count);
  });

  it('CA-057-04 — justificatif : photo de 2 Mo acceptée, 6 Mo ou mauvais type refusés', async () => {
    const { id } = (await expense({ label: 'Avec reçu' }).expect(201)).body as Entry;
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024 - 4, 1)]);
    await t.http.put(`/api/v1/platform/finance/entries/${id}/attachment`).set('Cookie', cookie).set('Content-Type', 'image/jpeg').send(jpeg).expect(200);
    const file = await get(`/entries/${id}/attachment`).buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(file.headers['content-type']).toBe('image/jpeg');
    expect((file.body as Buffer).length).toBe(jpeg.length);
    const list = (await get(`/entries?period=${thisMonth()}`).expect(200)).body.items as Entry[];
    expect(list.find((entry) => entry.id === id)?.attachment).toEqual({ mime: 'image/jpeg', size: jpeg.length });

    const tooBig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(6 * 1024 * 1024, 1)]);
    await t.http.put(`/api/v1/platform/finance/entries/${id}/attachment`).set('Cookie', cookie).set('Content-Type', 'image/jpeg').send(tooBig).expect(413);
    await t.http.put(`/api/v1/platform/finance/entries/${id}/attachment`).set('Cookie', cookie).set('Content-Type', 'image/png').send(jpeg).expect(422);
    await t.http.put(`/api/v1/platform/finance/entries/${id}/attachment`).set('Cookie', cookie).set('Content-Type', 'text/plain').send('bonjour').expect(422);
    await t.http.get(`/api/v1/platform/finance/entries/${id}/attachment`).expect(404);
  });

  it('CA-057-05 — corriger une dépense avec un motif, sur la version lue', async () => {
    const entry = (await expense({ amountMinor: 300_000, label: 'Faute de frappe' }).expect(201)).body as Entry;
    const before = await overview(thisMonth());
    const values = { amountMinor: 30_000, date: today(), category: 'equipment', account: 'cash', label: 'Faute de frappe' };
    await put(`/entries/${entry.id}`, { ...values, version: entry.version }).expect(400);
    const res = await put(`/entries/${entry.id}`, { ...values, version: entry.version, reason: 'Un zéro de trop' }).expect(200);
    expect(res.body).toMatchObject({ amountMinor: 30_000, version: entry.version + 1 });
    expect((await overview(thisMonth())).spentMinor).toBe(before.spentMinor - 270_000);
    const log = await lastLog('entry.updated');
    expect(log).toMatchObject({ reason: 'Un zéro de trop', before: expect.objectContaining({ amountMinor: 300_000 }), after: expect.objectContaining({ amountMinor: 30_000 }) });
    expect((await put(`/entries/${entry.id}`, { ...values, version: entry.version, reason: 'Version périmée' }).expect(409)).body.code).toBe('ENTRY_CHANGED');
  });

  it('CA-057-06 — annuler une dépense : elle reste, barrée, et ne compte plus', async () => {
    const entry = (await expense({ amountMinor: 12_000, account: 'wave', label: 'Doublon' }).expect(201)).body as Entry;
    const before = await overview(thisMonth());
    const waveBefore = await balance('wave');
    await post(`/entries/${entry.id}/cancel`, {}).expect(400);
    const res = await post(`/entries/${entry.id}/cancel`, { reason: 'Saisie en double' }).expect(200);
    expect(res.body).toMatchObject({ cancelReason: 'Saisie en double' });
    expect(res.body.cancelledAt).not.toBeNull();
    expect((await overview(thisMonth())).spentMinor).toBe(before.spentMinor - 12_000);
    expect(await balance('wave')).toBe(waveBefore + 12_000);
    const list = (await get(`/entries?period=${thisMonth()}`).expect(200)).body.items as Entry[];
    expect(list.find((row) => row.id === entry.id)?.cancelledAt).not.toBeNull();
    expect((await post(`/entries/${entry.id}/cancel`, { reason: 'Encore' }).expect(422)).body.code).toBe('ENTRY_CANCELLED');
  });

  it('CA-057-07 — résultat du mois : paiements annulés et dépenses comptés à part', async () => {
    const first = await payment(385_000, 'wave');
    const cancelled = await payment(35_000, 'wave');
    await t.http.post(`/api/v1/platform/payments/${cancelled.paymentId}/cancel`).set('Cookie', cookie).send({ reason: 'Erreur de compte' }).expect(200);
    await t.prisma.subscriptionPayment.updateMany({ where: { id: { in: [first.paymentId, cancelled.paymentId] } }, data: { createdAt: new Date('2025-06-15T10:00:00Z') } });
    await expense({ amountMinor: 185_000, date: '2025-06-20', category: 'marketing', label: 'Affiches juin' }).expect(201);
    expect(await overview('2025-06')).toMatchObject({ collected: { subscriptionsMinor: 385_000, otherMinor: 0, totalMinor: 385_000 }, spentMinor: 185_000, resultMinor: 200_000 });
  });

  it('CA-057-08 — résultat négatif', async () => {
    await expense({ amountMinor: 40_000, date: '2025-07-03', category: 'hosting', label: 'Serveur juillet' }).expect(201);
    expect((await overview('2025-07')).resultMinor).toBe(-40_000);
  });

  it('CA-057-09 — l’année couvre janvier à décembre, le graphique ses 12 mois', async () => {
    const year = await overview('2025');
    expect(year.months.map((row: { month: string }) => row.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`));
    expect(year.spentMinor).toBe(225_000);
    expect(year.resultMinor).toBe(160_000);
    expect(year.months[5]).toEqual({ month: '2025-06', collectedMinor: 385_000, spentMinor: 185_000, resultMinor: 200_000 });
    const month = await overview('2025-07');
    expect(month.months.at(-1).month).toBe('2025-07');
    expect(month.months[0].month).toBe('2024-08');
  });

  it('CA-057-10 — répartition par catégorie, de la plus grosse à la plus petite', async () => {
    await expense({ amountMinor: 100_000, date: '2025-08-02', category: 'hosting', label: 'Hébergement août' }).expect(201);
    await expense({ amountMinor: 50_000, date: '2025-08-05', category: 'marketing', label: 'Pub août' }).expect(201);
    expect((await overview('2025-08')).byCategory).toEqual([
      { category: 'hosting', amountMinor: 100_000, percent: 67 },
      { category: 'marketing', amountMinor: 50_000, percent: 33 },
    ]);
  });

  it('CA-057-11 et CA-057-20 — solde d’une caisse depuis son solde de départ', async () => {
    await put('/opening-balances/wave', { amountMinor: 500_000, date: today() }).expect(400);
    await put('/opening-balances/wave', { amountMinor: 500_000, date: today(), reason: 'Solde relevé sur Wave' }).expect(200);
    const start = await balance('wave');
    expect(start).toBeGreaterThanOrEqual(500_000);
    await payment(200_000, 'wave');
    await expense({ amountMinor: 20_000, account: 'wave', category: 'telecom', label: 'Forfait internet' }).expect(201);
    expect(await balance('wave')).toBe(start + 180_000);

    await put('/opening-balances/wave', { amountMinor: 600_000, date: today(), reason: 'Correction du relevé' }).expect(200);
    expect(await balance('wave')).toBe(start + 280_000);
    expect(await lastLog('opening_balance.updated')).toMatchObject({
      reason: 'Correction du relevé', before: expect.objectContaining({ amountMinor: 500_000 }), after: expect.objectContaining({ amountMinor: 600_000 }),
    });
    const treasury = (await get(`/treasury?period=${thisMonth()}`).expect(200)).body as Balances;
    expect(treasury.accounts).toHaveLength(6);
    expect(treasury.totalMinor).toBe(treasury.accounts.reduce((sum, row) => sum + row.balanceMinor, 0));
    await put('/opening-balances/inconnue', { amountMinor: 1, date: today(), reason: 'Caisse inconnue' }).expect(400);
  });

  it('CA-057-12 et CA-057-13 — virement avec frais, puis annulation', async () => {
    const wave = await balance('wave');
    const cash = await balance('cash');
    const spent = (await overview(thisMonth())).spentMinor;
    expect((await post('/transfers', { fromAccount: 'wave', toAccount: 'wave', amountMinor: 1_000, date: today() }).expect(422)).body.code).toBe('SAME_ACCOUNT');
    const transfer = (await post('/transfers', { fromAccount: 'wave', toAccount: 'cash', amountMinor: 100_000, feeMinor: 1_000, date: today() }).expect(201)).body;
    expect(await balance('wave')).toBe(wave - 101_000);
    expect(await balance('cash')).toBe(cash + 100_000);
    expect((await overview(thisMonth())).spentMinor).toBe(spent + 1_000);
    const fee = await t.prisma.financeEntry.findFirstOrThrow({ where: { transferId: transfer.id } });
    expect(fee).toMatchObject({ category: 'fees', account: 'wave', amountMinor: 1_000 });
    expect((await post(`/entries/${fee.id}/cancel`, { reason: 'Frais seuls' }).expect(422)).body.code).toBe('TRANSFER_FEE');

    await post(`/transfers/${transfer.id}/cancel`, { reason: 'Retrait pas fait' }).expect(200);
    expect(await balance('wave')).toBe(wave);
    expect(await balance('cash')).toBe(cash);
    expect((await overview(thisMonth())).spentMinor).toBe(spent);
    expect((await t.prisma.financeEntry.findUniqueOrThrow({ where: { id: fee.id } })).cancelledAt).not.toBeNull();
  });

  it('CA-057-14 à CA-057-16 — charge récurrente : proposée au jour dit, confirmée, ignorée, arrêtée', async () => {
    const finance = t.app.get(PlatformFinanceService);
    const res = await post('/recurring', { label: 'Render', category: 'hosting', account: 'bank_transfer', amountMinor: 4_500, dayOfMonth: 5 }).expect(201);
    const render = (res.body as { id: string; label: string }[]).find((row) => row.label === 'Render')!;
    const month = thisMonth();
    const pendingOn = async (day: number) =>
      (await finance.entries({ period: month }, new Date(`${month}-${String(day).padStart(2, '0')}T12:00:00Z`))).pending.filter((p) => p.recurringId === render.id);
    expect(await pendingOn(4)).toHaveLength(0);
    expect(await pendingOn(5)).toEqual([expect.objectContaining({ month, amountMinor: 4_500, account: 'bank_transfer', category: 'hosting' })]);

    if (new Date().getUTCDate() >= 5) {
      const spent = (await overview(month)).spentMinor;
      await expense({ amountMinor: 4_620, category: 'hosting', account: 'bank_transfer', label: 'Render', recurringId: render.id, recurringMonth: month }).expect(201);
      expect((await overview(month)).spentMinor).toBe(spent + 4_620);
      expect((await get(`/entries?period=${month}`).expect(200)).body.pending.filter((p: { recurringId: string }) => p.recurringId === render.id)).toHaveLength(0);
      expect((await expense({ amountMinor: 4_620, category: 'hosting', account: 'bank_transfer', label: 'Render', recurringId: render.id, recurringMonth: month }).expect(409)).body.code)
        .toBe('RECURRING_ALREADY_CONFIRMED');
    }

    const neon = ((await post('/recurring', { label: 'Neon', category: 'hosting', account: 'bank_transfer', amountMinor: 3_000, dayOfMonth: 1 }).expect(201)).body as { id: string; label: string }[])
      .find((row) => row.label === 'Neon')!;
    const count = await t.prisma.financeEntry.count();
    await post(`/recurring/${neon.id}/skip`, { month }).expect(200);
    expect(await t.prisma.financeEntry.count()).toBe(count);
    expect((await get(`/entries?period=${month}`).expect(200)).body.pending.filter((p: { recurringId: string }) => p.recurringId === neon.id)).toHaveLength(0);

    await post(`/recurring/${render.id}/stop`, { reason: 'Résilié' }).expect(200);
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 10));
    expect((await finance.entries({ period: month }, nextMonth)).pending.filter((p) => p.recurringId === render.id)).toHaveLength(0);
    expect(await t.prisma.financeEntry.count({ where: { recurringId: render.id } })).toBe(new Date().getUTCDate() >= 5 ? 1 : 0);
  });

  it('CA-057-17 — à encaisser : à venir sur 30 jours, en retard, sans les suspendus', async () => {
    const tenantOf = async (name: string, data: object) => {
      const owner = await registerTenant(t, name);
      const { tenantId } = await t.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
      await t.prisma.tenant.update({ where: { id: tenantId }, data });
      return tenantId;
    };
    const now = Date.now();
    const active = await tenantOf('Actif Pro', { accountState: 'active', plan: 'pro', paidUntil: new Date(now + 10 * DAY) });
    const trial = await tenantOf('Essai bientôt fini', { accountState: 'trial', paidUntil: new Date(now + 2 * DAY) });
    const late = await tenantOf('En retard', { accountState: 'past_due', plan: 'pro', paidUntil: new Date(now - 3 * DAY - 3_600_000) });
    const suspended = await tenantOf('Suspendu', { accountState: 'suspended', plan: 'pro', paidUntil: new Date(now - 20 * DAY) });
    const pro = await t.prisma.planDefinition.findUniqueOrThrow({ where: { key: 'pro' } });

    const body = (await get('/receivables').expect(200)).body as { upcoming: { tenantId: string; expectedMinor: number }[]; overdue: { tenantId: string; days: number; expectedMinor: number }[] };
    const upcomingIds = body.upcoming.map((row) => row.tenantId);
    expect(upcomingIds.indexOf(trial)).toBeGreaterThanOrEqual(0);
    expect(upcomingIds.indexOf(trial)).toBeLessThan(upcomingIds.indexOf(active));
    expect(body.upcoming.find((row) => row.tenantId === active)?.expectedMinor).toBe(pro.monthlyPriceMinor);
    expect(body.overdue.find((row) => row.tenantId === late)).toMatchObject({ days: 3, expectedMinor: pro.monthlyPriceMinor });
    expect([...upcomingIds, ...body.overdue.map((row) => row.tenantId)]).not.toContain(suspended);
  });

  it('CA-057-18 — listes filtrées par caisse et catégorie, encaissements liés au compte', async () => {
    await expense({ amountMinor: 7_000, account: 'wave', category: 'marketing', label: 'Pub Facebook' }).expect(201);
    await expense({ amountMinor: 9_000, account: 'cash', category: 'marketing', label: 'Flyers' }).expect(201);
    const filtered = (await get(`/entries?period=${thisMonth()}&kind=expense&account=wave&category=marketing`).expect(200)).body as {
      items: { account: string; category: string; amountMinor: number; cancelledAt: string | null }[];
      totalMinor: number;
    };
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every((row) => row.account === 'wave' && row.category === 'marketing')).toBe(true);
    expect(filtered.totalMinor).toBe(filtered.items.filter((row) => !row.cancelledAt).reduce((sum, row) => sum + row.amountMinor, 0));

    const paid = await payment(15_000, 'orange_money');
    const payments = (await get(`/payments?period=${thisMonth()}&account=orange_money`).expect(200)).body.items as { id: string; tenantId: string; number: string; account: string }[];
    expect(payments.every((row) => row.account === 'orange_money')).toBe(true);
    expect(payments.find((row) => row.id === paid.paymentId)).toMatchObject({ tenantId: paid.tenantId, number: expect.stringMatching(/^\d{4}-\d{4}$/) });
  });

  it('CA-057-19 — export de l’année en classeur, journalisé', async () => {
    const res = await get('/export.xlsx?period=2025').buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toContain('tabilo-finance-2025.xlsx');
    const archive = res.body as Buffer;
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    const text = archive.toString('utf8');
    for (const sheet of ['Encaissements', 'Dépenses', 'Virements', 'Récapitulatif']) expect(text).toContain(`name="${sheet}"`);
    expect(text).toContain('Affiches juin');
    expect(text).toContain('Annulé');
    expect((await lastLog('exported'))?.after).toEqual({ period: '2025' });
  });

  it('CA-057-21 — autres entrées : l’apport remplit la caisse sans être une recette', async () => {
    const bank = await balance('bank_transfer');
    const wave = await balance('wave');
    const collected = (await overview(thisMonth())).collected.totalMinor;
    const income = (values: object) => post('/entries', { kind: 'income', date: today(), ...values });
    await income({ amountMinor: 500_000, category: 'contribution', account: 'bank_transfer', label: 'Apport pour la campagne de janvier' }).expect(201);
    await income({ amountMinor: 50_000, category: 'service', account: 'wave', label: 'Installation chez un client' }).expect(201);
    expect(await balance('bank_transfer')).toBe(bank + 500_000);
    expect(await balance('wave')).toBe(wave + 50_000);
    const after = (await overview(thisMonth())).collected;
    expect(after.totalMinor).toBe(collected + 50_000);
    expect((await income({ amountMinor: 1_000, category: 'hosting', account: 'cash', label: 'Mauvaise catégorie' }).expect(422)).body.code).toBe('CATEGORY_MISMATCH');
    expect((await expense({ category: 'grant', label: 'Mauvaise catégorie' }).expect(422)).body.code).toBe('CATEGORY_MISMATCH');
    const listed = (await get(`/entries?period=${thisMonth()}&kind=income`).expect(200)).body.items as { label: string }[];
    expect(listed.map((row) => row.label)).toEqual(expect.arrayContaining(['Apport pour la campagne de janvier', 'Installation chez un client']));
  });
});
