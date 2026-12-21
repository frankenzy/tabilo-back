import { addStaff, createTable, registerTenant, startApp, TestApp } from './helpers';

describe('Spec 058 — QR des tables dessinés aux couleurs de l’établissement', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await startApp();
  });
  afterAll(() => t.close());

  it('CA-058-01 — par défaut : style « Points », numéro de table au centre', async () => {
    const owner = await registerTenant(t, 'QR défaut');
    const settings = await t.http.get(owner.base).set(owner.auth).expect(200);
    expect(settings.body).toMatchObject({ qrStyle: 'dots', qrCenter: 'table' });
  });

  it('CA-058-02, CA-058-03 — le gérant choisit « Bulles » et « Lettres » ; une valeur hors liste est refusée', async () => {
    const owner = await registerTenant(t, 'QR choix');
    const updated = await t.http.patch(owner.base).set(owner.auth).send({ qrStyle: 'bubbles', qrCenter: 'letters' }).expect(200);
    expect(updated.body).toMatchObject({ qrStyle: 'bubbles', qrCenter: 'letters' });
    await t.http.patch(owner.base).set(owner.auth).send({ qrStyle: 'stars' }).expect(400);
    await t.http.patch(owner.base).set(owner.auth).send({ qrCenter: 'photo' }).expect(400);
  });

  it('CA-058-07 — changer le style ne change pas le lien de la table', async () => {
    const owner = await registerTenant(t, 'QR lien');
    await createTable(t, owner, '1');
    const before = (await t.http.get(`${owner.base}/qr-codes`).set(owner.auth).expect(200)).body as { url: string }[];
    await t.http.patch(owner.base).set(owner.auth).send({ qrStyle: 'rounded', qrCenter: 'letters', brandColor: 'prune' }).expect(200);
    const after = (await t.http.get(`${owner.base}/qr-codes`).set(owner.auth).expect(200)).body as { url: string }[];
    expect(after.map((qr) => qr.url)).toEqual(before.map((qr) => qr.url));
  });

  it('CA-058-09 — un serveur ne peut pas changer le QR', async () => {
    const owner = await registerTenant(t, 'QR serveur');
    const waiter = await addStaff(t, owner, 'waiter');
    await t.http.patch(waiter.base).set(waiter.auth).send({ qrStyle: 'rounded' }).expect(403);
    const settings = await t.http.get(owner.base).set(owner.auth).expect(200);
    expect(settings.body).toMatchObject({ qrStyle: 'dots' });
  });
});
