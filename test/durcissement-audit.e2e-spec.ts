import { hashToken, randomToken } from '../src/commons/utils/crypto';
import { createPlatformAdmin, disablePlatformAdmin } from '../src/resources/platform/platform-admin';
import { createTable, Guest, openSession, PASSWORD, registerTenant, startApp, TestApp, unique } from './helpers';

describe('Spec 052 — durcissement après l’audit', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await startApp();
  });
  afterAll(() => t.close());

  const register = (password: string) =>
    t.http.post('/api/v1/auth/register').send({
      organizationName: 'Chez Awa SARL',
      establishmentName: 'Chez Awa',
      firstName: 'Awa',
      lastName: 'Koné',
      phone: '0708091011',
      email: `awa.kone@${unique('x')}.example.ci`,
      password,
      acceptTerms: true,
    });

  it('CA-052-01 — mot de passe devinable refusé à l’inscription', async () => {
    for (const password of ['aaaaaaaaaa', '1234567890', 'azertyuiop', 'motdepasse123', 'chezawa2025', 'awa.kone2025']) {
      const res = await register(password).expect(422);
      expect(res.body.code).toBe('PASSWORD_TOO_WEAK');
    }
    await register('Baobab-Mangue-17').expect(201);
  });

  it('CA-052-02 — refusé aussi au changement, à la réinitialisation, pour un employé et par le gérant', async () => {
    const owner = await registerTenant(t, 'Mots de passe');
    const weak = '1234567890';
    const expectWeak = (res: { body: { code: string } }) => expect(res.body.code).toBe('PASSWORD_TOO_WEAK');

    expectWeak(await t.http.post('/api/v1/auth/change-password').set(owner.auth).send({ currentPassword: PASSWORD, newPassword: weak }).expect(422));

    const token = randomToken(32);
    await t.prisma.passwordResetToken.create({
      data: { userId: owner.userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000), createdById: owner.userId },
    });
    expectWeak(await t.http.post('/api/v1/auth/reset-password').send({ token, password: weak }).expect(422));

    const roles = (await t.http.get(`${owner.base}/roles`).set(owner.auth).expect(200)).body as { id: string; key: string }[];
    const roleId = roles.find((role) => role.key === 'waiter')?.id;
    const staff = { email: `${unique('koffi')}@example.test`, firstName: 'Koffi', lastName: 'Test', roleId };
    expectWeak(await t.http.post(`${owner.base}/staff`).set(owner.auth).send({ ...staff, password: weak }).expect(422));
    const created = await t.http.post(`${owner.base}/staff`).set(owner.auth).send({ ...staff, password: 'Baobab-Mangue-17' }).expect(201);
    expectWeak(await t.http.patch(`${owner.base}/staff/${created.body.id}`).set(owner.auth).send({ password: weak }).expect(422));

    await expect(createPlatformAdmin(t.prisma, `${unique('admin')}@tabilo.test`, 'Faible', 'aaaaaaaaaaaaaaaa')).rejects.toMatchObject({
      response: { code: 'PASSWORD_TOO_WEAK' },
    });
  });

  describe('fidélité par visite', () => {
    async function shop(name: string) {
      const owner = await registerTenant(t, name);
      await t.http.patch(owner.base).set(owner.auth).send({ maxActiveRequestsPerTable: 20, maxRequestsPerSession: 200 }).expect(200);
      const menu = `${owner.base}/menu`;
      const category = (await t.http.post(`${menu}/categories`).set(owner.auth).send({ name: 'Plats' }).expect(201)).body.id as string;
      const garba = (await t.http.post(`${menu}/items`).set(owner.auth).send({ categoryId: category, name: 'Garba', priceMinor: 2500 }).expect(201)).body.id as string;
      const table = await createTable(t, owner);
      let cardToken: string | undefined;

      const sit = async (): Promise<Guest> => {
        const guest = await openSession(t, table.code);
        const card = (await t.http.post('/api/v1/guest/loyalty/attach').set(guest.headers).send(cardToken ? { token: cardToken } : {}).expect(200)).body;
        cardToken ??= card.token;
        return guest;
      };
      const settleOrder = async (guest: Guest) => {
        const id = (await t.http.post('/api/v1/guest/orders').set(guest.headers).send({ items: [{ menuItemId: garba, quantity: 1 }] }).expect(200)).body.request.id as string;
        for (const action of ['prepare', 'resolve', 'settle']) {
          await t.http.post(`${owner.base}/requests/${id}/${action}`).set(owner.auth).send({}).expect(200);
        }
      };
      const cardId = async () => (await t.prisma.loyaltyCard.findUniqueOrThrow({ where: { tokenHash: hashToken(cardToken!) } })).id;
      const fiveHoursAgo = () => new Date(Date.now() - 5 * 3_600_000);
      return { owner, garba, table, sit, settleOrder, cardId, fiveHoursAgo };
    }

    it('CA-052-03 — un tampon par carte toutes les 4 heures, même en rouvrant une session', async () => {
      const { owner, garba, sit, settleOrder, cardId, fiveHoursAgo } = await shop('Tampon visite');
      await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send({ stampsRequired: 5, minOrderMinor: 2000, rewardItemId: garba }).expect(200);
      await settleOrder(await sit());
      const second = await sit();
      await settleOrder(second);
      expect((await t.prisma.loyaltyCard.findUniqueOrThrow({ where: { id: await cardId() } })).stamps).toBe(1);

      await t.prisma.loyaltyStamp.updateMany({ where: { cardId: await cardId() }, data: { createdAt: fiveHoursAgo() } });
      await settleOrder(await sit());
      expect((await t.prisma.loyaltyCard.findUniqueOrThrow({ where: { id: await cardId() } })).stamps).toBe(2);
    });

    it('CA-052-04 — une récompense et un cadeau par carte toutes les 4 heures', async () => {
      const { owner, garba, sit, cardId } = await shop('Récompense visite');
      await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send({ stampsRequired: 5, minOrderMinor: 0, rewardItemId: garba }).expect(200);
      const first = await sit();
      await t.prisma.loyaltyCard.update({ where: { id: await cardId() }, data: { stamps: 10 } });
      await t.http.post('/api/v1/guest/loyalty/redeem').set(first.headers).send({}).expect(200);
      const second = await sit();
      expect((await t.http.post('/api/v1/guest/loyalty/redeem').set(second.headers).send({}).expect(409)).body.code).toBe('ALREADY_REDEEMED');

      const prize = (await t.http.post(`${owner.base}/loyalty/prizes`).set(owner.auth).send({ kind: 'free', name: 'Bonbons', weight: 10 }).expect(201)).body.id as string;
      await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send({ mode: 'surprise', minOrderMinor: 0, surpriseMin: 2, surpriseMax: 2 }).expect(200);
      const card = await t.prisma.loyaltyCard.findUniqueOrThrow({ where: { id: await cardId() } });
      const won = (index: number) =>
        t.prisma.loyaltyGift.create({
          data: {
            tenantId: card.tenantId, establishmentId: card.establishmentId, cardId: card.id, prizeId: prize,
            unlockSessionId: crypto.randomUUID(), atStamp: index, expiresAt: new Date(Date.now() + 86_400_000), revealedAt: new Date(),
          },
        });
      const [a, b] = [await won(2), await won(4)];
      await t.http.post(`/api/v1/guest/loyalty/gifts/${a.id}/use`).set(second.headers).expect(200);
      const third = await sit();
      expect((await t.http.post(`/api/v1/guest/loyalty/gifts/${b.id}/use`).set(third.headers).expect(409)).body.code).toBe('GIFT_ONE_PER_VISIT');
    });

    it('CA-052-05 — une session ne crée qu’une carte', async () => {
      const { owner, garba, table } = await shop('Une carte');
      await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send({ stampsRequired: 5, minOrderMinor: 0, rewardItemId: garba }).expect(200);
      const guest = await openSession(t, table.code);
      const first = await t.http.post('/api/v1/guest/loyalty/attach').set(guest.headers).send({}).expect(200);
      expect(first.body.token).toBeDefined();
      const again = await t.http.post('/api/v1/guest/loyalty/attach').set(guest.headers).send({}).expect(200);
      expect(again.body.token).toBeUndefined();
      expect(await t.prisma.loyaltyCard.count({ where: { establishmentId: owner.establishmentId } })).toBe(1);
    });

    it('CA-052-06 — une session réglée ne dure pas au-delà de sa fin prévue', async () => {
      const { owner, garba, sit, settleOrder } = await shop('Réglée bornée');
      await t.http.put(`${owner.base}/loyalty`).set(owner.auth).send({ stampsRequired: 5, minOrderMinor: 0, rewardItemId: garba }).expect(200);
      const guest = await sit();
      await settleOrder(guest);
      await t.http.get('/api/v1/guest/loyalty').set(guest.headers).expect(200);
      await t.prisma.tableSession.update({ where: { tokenHash: hashToken(guest.token) }, data: { expiresAt: new Date(Date.now() - 1_000) } });
      await t.http.get('/api/v1/guest/loyalty').set(guest.headers).expect(401);
    });
  });

  describe('console', () => {
    async function login(password = 'Baobab-Mangue-Console-17') {
      const email = `${unique('admin')}@tabilo.test`;
      const adminId = await createPlatformAdmin(t.prisma, email, 'Console', password);
      const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password }).expect(200);
      const cookie = (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
      const dashboard = () => t.http.get('/api/v1/platform/dashboard').set('Cookie', cookie);
      return { email, adminId, password, dashboard };
    }

    it('CA-052-07 — une session inactive depuis 30 minutes est fermée', async () => {
      const { adminId, dashboard } = await login();
      await t.prisma.platformSession.updateMany({ where: { adminId }, data: { lastSeenAt: new Date(Date.now() - 29 * 60_000) } });
      await dashboard().expect(200);
      await t.prisma.platformSession.updateMany({ where: { adminId }, data: { lastSeenAt: new Date(Date.now() - 31 * 60_000) } });
      await dashboard().expect(404);
    });

    it('CA-052-08 — un administrateur désactivé perd sa session et ne se reconnecte plus', async () => {
      const { email, adminId, password, dashboard } = await login();
      await dashboard().expect(200);
      expect(await disablePlatformAdmin(t.prisma, email)).toBe(adminId);
      await dashboard().expect(404);
      const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password }).expect(401);
      expect(res.body.code).toBe('INVALID_CREDENTIALS');
      expect(await t.prisma.platformAuditLog.count({ where: { adminId, action: 'platform.admin_disabled' } })).toBe(1);
    });
  });
});
