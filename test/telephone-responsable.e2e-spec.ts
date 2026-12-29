import { createPlatformAdmin } from '../src/resources/platform/platform';
import { PrivacyService } from '../src/resources/privacy/privacy';
import { addStaff, PASSWORD, registerTenant, startApp, TestApp, unique } from './helpers';

describe('Spec 055 — téléphone du responsable', () => {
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

  const register = (phone?: string) => {
    const email = `${unique('tel')}@example.test`;
    return {
      email,
      request: t.http.post('/api/v1/auth/register').send({
        organizationName: 'Chez Awa SARL', establishmentName: 'Chez Awa', firstName: 'Awa', lastName: 'Koné', phone, email, password: PASSWORD, acceptTerms: true,
      }),
    };
  };
  const storedPhone = async (email: string) => (await t.prisma.user.findUniqueOrThrow({ where: { email } })).phone;

  it('CA-055-01 — inscription avec téléphone', async () => {
    const { email, request } = register('07 08 09 10 11');
    await request.expect(201);
    expect(await storedPhone(email)).toBe('+2250708091011');
  });

  it('CA-055-02 — téléphone manquant : 400 et aucun compte créé', async () => {
    for (const phone of [undefined, '']) {
      const { email, request } = register(phone);
      const res = await request.expect(400);
      expect(JSON.stringify(res.body)).toContain('Numéro ivoirien à 10 chiffres.');
      expect(await t.prisma.user.findUnique({ where: { email } })).toBeNull();
    }
  });

  it('CA-055-03 — formats acceptés', async () => {
    for (const phone of ['+225 07 08 09 10 11', '00225 0708091011', '07.08.09.10.11', '07-08-09-10-11']) {
      const { email, request } = register(phone);
      await request.expect(201);
      expect(await storedPhone(email)).toBe('+2250708091011');
    }
  });

  it('CA-055-04 — formats refusés', async () => {
    for (const phone of ['0708 0910', '+33 6 12 34 56 78', '07 08 09 10 1a', '+225 07 08 09 10 11 12']) {
      const { email, request } = register(phone);
      expect(JSON.stringify((await request.expect(400)).body)).toContain('Numéro ivoirien à 10 chiffres.');
      expect(await t.prisma.user.findUnique({ where: { email } })).toBeNull();
    }
  });

  it('CA-055-05 et CA-055-06 — la console montre le téléphone du propriétaire, ou rien sans numéro', async () => {
    const owner = await registerTenant(t, 'Console tel', '01 02 03 04 11');
    const { tenantId } = await t.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const detail = async () => (await t.http.get(`/api/v1/platform/tenants/${tenantId}`).set('Cookie', cookie).expect(200)).body as { owners: { phone: string | null }[] };
    expect((await detail()).owners[0].phone).toBe('+2250102030411');
    await t.prisma.user.update({ where: { id: owner.userId }, data: { phone: null } });
    expect((await detail()).owners[0].phone).toBeNull();
  });

  it('CA-055-07 — saisie depuis Mon compte', async () => {
    const owner = await registerTenant(t, 'Mon compte tel', '01 02 03 04 12');
    const waiter = await addStaff(t, owner, 'waiter');
    expect((await t.http.get('/api/v1/auth/me').set(waiter.auth).expect(200)).body.phone).toBeNull();
    const res = await t.http.patch('/api/v1/auth/me').set(waiter.auth).send({ phone: '05 06 07 08 09' }).expect(200);
    expect(res.body.phone).toBe('+2250506070809');
    expect(await storedPhone(waiter.email)).toBe('+2250506070809');
    expect(await storedPhone(owner.email)).toBe('+2250102030412');
  });

  it('CA-055-08 — numéro vide ou invalide refusé, ancien numéro conservé', async () => {
    const owner = await registerTenant(t, 'Mon compte invalide', '01 02 03 04 13');
    for (const phone of ['', '123']) {
      await t.http.patch('/api/v1/auth/me').set(owner.auth).send({ phone }).expect(400);
    }
    await t.http.patch('/api/v1/auth/me').set(owner.auth).send({ phone: '0506070809', email: 'pirate@example.test' }).expect(400);
    expect(await storedPhone(owner.email)).toBe('+2250102030413');
  });

  it('CA-055-09 — export avec le téléphone, effacé à l’anonymisation', async () => {
    const owner = await registerTenant(t, 'Export tel');
    const waiter = await addStaff(t, owner, 'waiter');
    await t.http.patch('/api/v1/auth/me').set(waiter.auth).send({ phone: '0102030405' }).expect(200);
    const res = await t.http
      .get(`${owner.base}/subscription/export`)
      .set(owner.auth)
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const archive = (res.body as Buffer).toString('utf8');
    expect(archive).toContain('Téléphone');
    expect(archive).toContain('+2250102030405');

    const longAgo = new Date(Date.now() - 25 * 30 * 86_400_000);
    await t.prisma.user.update({ where: { id: waiter.userId }, data: { status: 'disabled' } });
    await t.prisma.$executeRaw`UPDATE "User" SET "updatedAt" = ${longAgo} WHERE id = ${waiter.userId}::uuid`;
    await t.app.get(PrivacyService).purge();
    const anonymised = await t.prisma.user.findUniqueOrThrow({ where: { id: waiter.userId } });
    expect(anonymised.phone).toBeNull();
    expect(anonymised.email).toMatch(/@supprime\.invalid$/);
  });
});
