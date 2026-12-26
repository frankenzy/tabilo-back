import type { Scope } from '../src/commons/types';
import { addMonths } from '../src/commons/utils/months';
import { PrivacyService } from '../src/resources/privacy/privacy';
import { createPlatformAdmin, setPlatformOwner } from '../src/resources/platform/platform';
import { ReferralsService } from '../src/resources/referrals/referrals';
import { SubscriptionService } from '../src/resources/subscription/subscription';
import { PASSWORD, startApp, TestApp, unique } from './helpers';

const DAY = 86_400_000;
const ADMIN_PASSWORD = 'mot-de-passe-plateforme-1';
const PKEBIA = 35_000;
const month = new Date().toISOString().slice(0, 7);
const monthsAgo = (count: number) => addMonths(new Date(`${month}-01T00:00:00Z`), -count).toISOString().slice(0, 7);

interface Influencer { id: string; code: string; phone: string }

describe('Spec 059 — parrainage', () => {
  let t: TestApp;
  let ownerCookie: string;
  let staffCookie: string;
  let phoneCounter = 0;
  const newPhone = () => `+22501${String(Date.now() % 10_000).padStart(4, '0')}${String(++phoneCounter).padStart(4, '0')}`;
  const newCode = () => `T${Date.now().toString(36).slice(-6)}${(++phoneCounter).toString(36)}`.toUpperCase().slice(0, 12);

  const login = async (name: string) => {
    const email = `${unique('admin')}@tabilo.test`;
    await createPlatformAdmin(t.prisma, email, name, ADMIN_PASSWORD);
    if (name === 'Francis') await setPlatformOwner(t.prisma, email);
    const res = await t.http.post('/api/v1/platform/auth/login').send({ email, password: ADMIN_PASSWORD }).expect(200);
    return (res.headers['set-cookie'] as unknown as string[]).find((value) => value.startsWith('tabilo_pf='))!.split(';')[0];
  };

  beforeAll(async () => {
    t = await startApp();
    ownerCookie = await login('Francis');
    staffCookie = await login('Équipe');
  });
  afterAll(() => t.close());

  const call = (method: 'get' | 'post' | 'put', path: string, cookie = ownerCookie) => t.http[method](`/api/v1/platform${path}`).set('Cookie', cookie);
  const referrals = (method: 'get' | 'post' | 'put', path: string, cookie?: string) => call(method, `/referrals${path}`, cookie);

  const influencerBody = (phone: string) => ({ fullName: 'Awa Koné', displayName: 'Awa', phone, payoutOperator: 'wave', payoutPhone: phone, payoutName: 'Awa Koné' });
  const newInfluencer = async (codeOptions: object = {}): Promise<Influencer> => {
    const phone = newPhone();
    const code = newCode();
    const list = (await referrals('post', '/influencers').send({ ...influencerBody(phone), firstCode: { code, ...codeOptions } }).expect(201)).body as { id: string; phone: string }[];
    const { id } = list.find((row) => row.phone === phone)!;
    return { id, code, phone };
  };

  const signup = async (referralCode?: string, overrides: object = {}): Promise<string> => {
    const email = `${unique('resto')}@example.test`;
    await t.http.post('/api/v1/auth/register').send({
      organizationName: 'Maquis Koffi', establishmentName: 'Koffi', firstName: 'Koffi', lastName: 'Yao', phone: newPhone(), email, password: PASSWORD, acceptTerms: true,
      ...(referralCode ? { referralCode, referralSource: 'link' } : {}), ...overrides,
    }).expect(201);
    return (await t.prisma.user.findUniqueOrThrow({ where: { email } })).tenantId;
  };
  const referralOf = (tenantId: string) => t.prisma.referral.findUnique({ where: { tenantId } });
  const sendPayment = (tenantId: string, listAmountMinor = PKEBIA, months = 1) =>
    call('post', `/tenants/${tenantId}/payments`).send({ listAmountMinor, method: 'wave', months, plan: 'pro' });
  const pay = async (tenantId: string, listAmountMinor?: number, months?: number) => (await sendPayment(tenantId, listAmountMinor, months).expect(201)).body;
  const cancel = (paymentId: string) => call('post', `/payments/${paymentId}/cancel`).send({ reason: 'Erreur de saisie' }).expect(200);
  const commissionsOf = (tenantId: string) => t.prisma.commission.findMany({ where: { referral: { tenantId } }, orderBy: { createdAt: 'asc' } });
  const sweep = (now?: Date) => t.app.get(ReferralsService).sweep(now);
  const approveCommissions = () => sweep(new Date(Date.now() + 15 * DAY));
  const prepare = async (period = month) => (await referrals('post', '/payouts/prepare').send({ period }).expect(200)).body.items as Record<string, unknown>[];
  const payoutOf = async (influencerId: string, period = month) => (await prepare(period)).find((row) => row.influencerId === influencerId);
  const approve = (id: unknown, cookie?: string, password = ADMIN_PASSWORD) => referrals('post', `/payouts/${String(id)}/approve`, cookie).send({ password });
  const markPaid = (id: unknown, body: object = { transactionRef: 'WAVE-123' }) => referrals('post', `/payouts/${String(id)}/pay`).send({ password: ADMIN_PASSWORD, ...body });

  it('CA-059-01 — un code valide crée un parrainage aux conditions du jour, casse ignorée', async () => {
    const influencer = await newInfluencer({ customRateBps: 2500 });
    const tenantId = await signup(influencer.code.toLowerCase());
    expect(await referralOf(tenantId)).toMatchObject({ influencerId: influencer.id, source: 'link', status: 'signed_up', rateBps: 2500, durationMonths: 12, discountRateBps: 1000 });
  });

  it('CA-059-02 — code inconnu, expiré ou coupé : même réponse, inscription sans parrainage', async () => {
    const expired = await newInfluencer({ expiresAt: '2026-01-01T00:00:00.000Z' });
    const disabled = await newInfluencer();
    const { id } = await t.prisma.referralCode.findUniqueOrThrow({ where: { code: disabled.code } });
    await referrals('post', `/codes/${id}/active`).send({ isActive: false }).expect(200);
    const answers = [];
    for (const code of ['INCONNU', expired.code, disabled.code]) {
      answers.push((await t.http.get(`/api/v1/referral-codes/${code}`).expect(200)).body);
      expect(await referralOf(await signup(code))).toBeNull();
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0].valid).toBe(false);
    expect((await t.http.get(`/api/v1/referral-codes/${(await newInfluencer()).code}`).expect(200)).body).toEqual({ valid: true, discountRateBps: 1000, linkMemoryDays: 30 });
  });

  it('CA-059-05 — deux rattachements simultanés donnent un seul parrainage', async () => {
    const [first, second] = [await newInfluencer(), await newInfluencer()];
    const tenantId = await signup();
    const attach = (code: string) => referrals('post', '/links').send({ tenantId, code, reason: 'Code oublié' });
    const statuses = (await Promise.all([attach(first.code), attach(second.code)])).map((res) => res.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(await t.prisma.referral.count({ where: { tenantId } })).toBe(1);
  });

  it('R6 — un restaurant qui a déjà payé est rattaché sans réduction', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup();
    await pay(tenantId);
    await referrals('post', '/links').send({ tenantId, code: influencer.code, reason: 'Code oublié' }).expect(201);
    expect(await pay(tenantId)).toMatchObject({ discountMinor: 0, amountMinor: PKEBIA });
    expect((await commissionsOf(tenantId)).map((row) => row.amountMinor)).toEqual([7000]);
  });

  it('CA-059-06 — téléphone de l’influenceur ou d’un client : à vérifier, ni réduction ni versement', async () => {
    const influencer = await newInfluencer();
    const own = await signup(influencer.code, { phone: influencer.phone });
    const knownPhone = newPhone();
    await signup(undefined, { phone: knownPhone });
    const again = await signup(influencer.code, { phone: knownPhone });
    for (const tenantId of [own, again]) {
      expect((await referralOf(tenantId))?.status).toBe('under_review');
      expect(await pay(tenantId)).toMatchObject({ discountMinor: 0, amountMinor: PKEBIA });
    }
    await approveCommissions();
    expect(await payoutOf(influencer.id)).toBeUndefined();
  });

  it('CA-059-07 — accepté après le premier paiement : réduction sur le suivant', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code, { phone: influencer.phone });
    await pay(tenantId);
    const { id } = (await referralOf(tenantId))!;
    await referrals('post', `/links/${id}/review`).send({ accept: true, reason: 'Vérifié par téléphone' }).expect(200);
    expect((await pay(tenantId)).discountMinor).toBe(3500);
    expect((await pay(tenantId)).discountMinor).toBe(0);
  });

  it('R7 — un parrainage refusé perd ses commissions et n’en crée plus', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code, { phone: influencer.phone });
    await pay(tenantId);
    const { id } = (await referralOf(tenantId))!;
    await referrals('post', `/links/${id}/review`).send({ accept: false, reason: 'Son propre restaurant' }).expect(200);
    await pay(tenantId);
    expect((await commissionsOf(tenantId)).map((row) => row.status)).toEqual(['cancelled']);
  });

  it('CA-059-08 et 09 — premier et deuxième paiements de PKEBIA', async () => {
    const tenantId = await signup((await newInfluencer()).code);
    expect(await pay(tenantId)).toMatchObject({ listAmountMinor: 35_000, discountMinor: 3500, amountMinor: 31_500 });
    expect(await pay(tenantId)).toMatchObject({ listAmountMinor: 35_000, discountMinor: 0, amountMinor: 35_000 });
    expect((await commissionsOf(tenantId)).map((row) => row.amountMinor)).toEqual([6300, 7000]);
  });

  it('CA-059-10 — deux premiers paiements simultanés : une seule réduction', async () => {
    const tenantId = await signup((await newInfluencer()).code);
    const receipts = await Promise.all([pay(tenantId), pay(tenantId)]);
    expect(receipts.map((receipt) => receipt.discountMinor).sort()).toEqual([0, 3500]);
  });

  it('CA-059-11 — sans parrainage, rien ne change', async () => {
    const tenantId = await signup();
    expect(await pay(tenantId)).toMatchObject({ listAmountMinor: PKEBIA, discountMinor: 0, amountMinor: PKEBIA });
    expect(await commissionsOf(tenantId)).toEqual([]);
  });

  it('CA-059-12 — douze mois payés pendant l’essai comptent en entier', async () => {
    const tenantId = await signup((await newInfluencer()).code);
    await pay(tenantId, 420_000, 12);
    expect(await commissionsOf(tenantId)).toMatchObject([{ baseAmountMinor: 378_000, amountMinor: 75_600 }]);
  });

  it('CA-059-13 — à cheval sur la fin, puis après la fin', async () => {
    const tenantId = await signup((await newInfluencer({ customDurationMonths: 2 })).code);
    await pay(tenantId);
    await pay(tenantId, 105_000, 3);
    await pay(tenantId);
    expect((await commissionsOf(tenantId)).map((row) => row.amountMinor)).toEqual([6300, 7000]);
  });

  it('CA-059-14 — en attente à 13 jours, validée à 14', async () => {
    const tenantId = await signup((await newInfluencer()).code);
    await pay(tenantId);
    const [{ createdAt }] = await t.prisma.subscriptionPayment.findMany({ where: { tenantId } });
    await sweep(new Date(createdAt.getTime() + 13 * DAY));
    expect((await commissionsOf(tenantId))[0].status).toBe('pending');
    await sweep(new Date(createdAt.getTime() + 14 * DAY));
    expect((await commissionsOf(tenantId))[0].status).toBe('approved');
  });

  it('CA-059-15 — annulé avant versement : commission annulée et versement recalculé', async () => {
    const influencer = await newInfluencer();
    const [kept, refunded] = [await signup(influencer.code), await signup(influencer.code)];
    await pay(kept);
    const receipt = await pay(refunded);
    await approveCommissions();
    const payout = (await payoutOf(influencer.id))!;
    expect(payout.grossMinor).toBe(12_600);
    await approve(payout.id).expect(200);
    await cancel(receipt.id);
    expect((await commissionsOf(refunded))[0].status).toBe('cancelled');
    expect(await payoutOf(influencer.id)).toMatchObject({ grossMinor: 6300, withholdingMinor: 126, netMinor: 6174, status: 'draft' });
  });

  it('CA-059-15 — annulé après versement : une déduction, reprise au mois suivant', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code);
    const receipt = await pay(tenantId);
    await approveCommissions();
    const payout = (await payoutOf(influencer.id, monthsAgo(1)))!;
    await approve(payout.id).expect(200);
    await markPaid(payout.id).expect(200);
    await cancel(receipt.id);
    await call('post', `/payments/${receipt.id}/cancel`).send({ reason: 'Encore' }).expect(409);
    expect((await commissionsOf(tenantId)).map((row) => [row.kind, row.status, row.amountMinor])).toEqual([['earning', 'paid', 6300], ['reversal', 'approved', -6300]]);
    expect(await payoutOf(influencer.id)).toBeUndefined();

    await pay(await signup(influencer.code), 105_000, 3);
    await approveCommissions();
    expect((await payoutOf(influencer.id))?.grossMinor).toBe(18_900 - 6300);
  });

  it('CA-059-16 — premier paiement annulé puis ressaisi : réduction rendue, 12 mois repartis', async () => {
    const tenantId = await signup((await newInfluencer()).code);
    await cancel((await pay(tenantId)).id);
    expect(await referralOf(tenantId)).toMatchObject({ status: 'signed_up', discountPaymentId: null, firstPaidAt: null, endsAt: null });
    expect((await pay(tenantId)).discountMinor).toBe(3500);
  });

  it('CA-059-17, 19 et 21 — versement de 83 300 : préparé une fois, référence exigée, dépense dans Finance', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code);
    await pay(tenantId);
    for (let index = 0; index < 11; index++) await pay(tenantId);
    await approveCommissions();
    const payout = (await payoutOf(influencer.id))!;
    expect(payout).toMatchObject({ grossMinor: 83_300, withholdingMinor: 1666, netMinor: 81_634, commissions: 12 });
    await Promise.all([prepare(), prepare()]);
    expect(await t.prisma.payout.count({ where: { influencerId: influencer.id } })).toBe(1);

    await markPaid(payout.id).expect(409);
    await approve(payout.id).expect(200);
    await markPaid(payout.id, {}).expect(400);
    await markPaid(payout.id).expect(200);
    await markPaid(payout.id).expect(409);
    const { financeEntryId } = await t.prisma.payout.findUniqueOrThrow({ where: { id: payout.id as string } });
    expect(await t.prisma.financeEntry.findUnique({ where: { id: financeEntryId! } })).toMatchObject({ kind: 'expense', category: 'marketing', amountMinor: 81_634, account: 'wave' });
    expect((await commissionsOf(tenantId)).every((row) => row.status === 'paid')).toBe(true);
  });

  it('CA-059-18 — sous le minimum, rien n’est versé et le montant est reporté', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code);
    await pay(tenantId, 27_775);
    expect((await commissionsOf(tenantId))[0].amountMinor).toBe(4999);
    await approveCommissions();
    expect(await payoutOf(influencer.id)).toBeUndefined();
    await pay(tenantId);
    await approveCommissions();
    expect((await payoutOf(influencer.id))?.grossMinor).toBe(4999 + 7000);
  });

  it('CA-059-20 — autre administrateur ou mauvais mot de passe refusés ; échec puis reprise', async () => {
    const influencer = await newInfluencer();
    await pay(await signup(influencer.code));
    await approveCommissions();
    const { id } = (await payoutOf(influencer.id))!;
    expect((await approve(id, staffCookie).expect(403)).body.code).toBe('PLATFORM_OWNER_ONLY');
    expect((await approve(id, ownerCookie, 'mauvais').expect(422)).body.code).toBe('WRONG_PASSWORD');
    await approve(id).expect(200);
    await referrals('post', `/payouts/${String(id)}/fail`).send({ reason: 'Numéro injoignable' }).expect(200);
    await approve(id).expect(200);
    await markPaid(id).expect(200);
  });

  it('CA-059-22 — changer les réglages ne touche pas les parrainages existants', async () => {
    const { code } = await newInfluencer();
    const existing = await signup(code);
    const settings = (await referrals('get', '/settings').expect(200)).body;
    await referrals('put', '/settings', staffCookie).send({ ...settings, rateBps: 500 }).expect(403);
    await referrals('put', '/settings').send({ ...settings, rateBps: 500, discountRateBps: 0 }).expect(200);
    const later = await signup(code);
    await referrals('put', '/settings').send(settings).expect(200);
    expect(await referralOf(existing)).toMatchObject({ rateBps: 2000, discountRateBps: 1000 });
    expect(await referralOf(later)).toMatchObject({ rateBps: 500, discountRateBps: 0 });
  });

  it('CA-059-23 — compte Mobile Money changé : versement bloqué 7 jours, numéro masqué au journal', async () => {
    const influencer = await newInfluencer();
    await pay(await signup(influencer.code));
    await approveCommissions();
    const { id } = (await payoutOf(influencer.id))!;
    const payoutPhone = newPhone();
    await referrals('put', `/influencers/${influencer.id}`).send({ ...influencerBody(influencer.phone), payoutPhone }).expect(200);
    expect((await approve(id).expect(422)).body.code).toBe('PAYOUT_ACCOUNT_RECENT');
    const log = await t.prisma.platformAuditLog.findFirstOrThrow({ where: { action: 'platform.referral.payout_account_changed' }, orderBy: { createdAt: 'desc' } });
    expect(JSON.stringify(log.after)).not.toContain(payoutPhone);
    await t.prisma.influencer.update({ where: { id: influencer.id }, data: { payoutChangedAt: new Date(Date.now() - 8 * DAY) } });
    await approve(id).expect(200);
    expect((await t.prisma.payout.findUniqueOrThrow({ where: { id: id as string } })).phone).toBe(payoutPhone);
  });

  it('R14 — un influenceur suspendu n’entre dans aucun versement et son code ne marche plus', async () => {
    const influencer = await newInfluencer();
    await pay(await signup(influencer.code));
    await approveCommissions();
    await referrals('post', `/influencers/${influencer.id}/status`).send({ status: 'suspended', reason: 'Publications trompeuses' }).expect(200);
    expect(await payoutOf(influencer.id)).toBeUndefined();
    expect(await referralOf(await signup(influencer.code))).toBeNull();
  });

  it('CA-059-27 et CA-059-28 — fiche et premier code créés ensemble, ou rien', async () => {
    const { id, code } = await newInfluencer();
    expect(await t.prisma.influencer.findUnique({ where: { id }, include: { codes: true } })).toMatchObject({ status: 'active', codes: [{ code }] });

    const phone = newPhone();
    const refused = await referrals('post', '/influencers').send({ ...influencerBody(phone), firstCode: { code: code.toLowerCase() } }).expect(409);
    expect(refused.body.code).toBe('CODE_TAKEN');
    await referrals('post', '/influencers').send(influencerBody(phone)).expect(400);
    expect(await t.prisma.influencer.count({ where: { phone } })).toBe(0);
  });

  it('CA-059-32 — un code de plus pour un influenceur existant', async () => {
    const { id, code } = await newInfluencer();
    const second = newCode();
    await referrals('post', `/influencers/${id}/codes`).send({ code: second }).expect(201);
    const codes = await t.prisma.referralCode.findMany({ where: { influencerId: id }, orderBy: { createdAt: 'asc' } });
    expect(codes.map((row) => row.code)).toEqual([code, second]);
  });

  it('CA-059-33 et CA-059-35 à 37 — avantage montré au restaurant', async () => {
    const benefitOf = async (tenantId: string) => {
      const { id: establishmentId } = await t.prisma.establishment.findFirstOrThrow({ where: { tenantId } });
      return (await t.app.get(SubscriptionService).overview({ tenantId, establishmentId, roleKey: 'owner' } as Scope)).referralBenefit;
    };
    const influencer = await newInfluencer();
    const available = { status: 'available', code: influencer.code, discountRateBps: 1000 };

    const tenantId = await signup(influencer.code);
    expect(await benefitOf(tenantId)).toEqual(available);
    const payment = await pay(tenantId);
    expect(await benefitOf(tenantId)).toBeNull();
    await cancel(payment.id);
    expect(await benefitOf(tenantId)).toEqual(available);

    const reviewed = await signup(influencer.code, { phone: influencer.phone });
    expect(await benefitOf(reviewed)).toEqual({ status: 'under_review', code: influencer.code });
    const { id } = (await referralOf(reviewed))!;
    await referrals('post', `/links/${id}/review`).send({ accept: true, reason: 'Vérifié' }).expect(200);
    expect(await benefitOf(reviewed)).toEqual(available);

    const rejected = await signup(influencer.code, { phone: influencer.phone });
    await referrals('post', `/links/${(await referralOf(rejected))!.id}/review`).send({ accept: false, reason: 'Son restaurant' }).expect(200);
    expect(await benefitOf(rejected)).toBeNull();
    expect(await benefitOf(await signup())).toBeNull();
  });

  it('CA-059-24 — sans session de la console, 404', async () => {
    for (const path of ['influencers', 'links', 'settings', `payouts?period=${month}`]) await t.http.get(`/api/v1/platform/referrals/${path}`).expect(404);
    await t.http.post('/api/v1/platform/referrals/payouts/prepare').send({ period: month }).expect(404);
  });

  it('CA-059-26 — compte effacé : commissions conservées sans donnée personnelle', async () => {
    const influencer = await newInfluencer();
    const tenantId = await signup(influencer.code, { phone: influencer.phone });
    await pay(tenantId);
    await t.prisma.$transaction((tx) => t.app.get(PrivacyService).erase(tx, tenantId));
    expect(await commissionsOf(tenantId)).toHaveLength(1);
    expect((await referralOf(tenantId))?.reviewReason).toBeNull();
    expect(await t.prisma.user.count({ where: { tenantId } })).toBe(0);
  });

  it('R16 — un seul compte propriétaire à la fois', async () => {
    expect(await t.prisma.platformAdmin.count({ where: { isOwner: true } })).toBe(1);
    expect(await setPlatformOwner(t.prisma, 'inconnu@tabilo.test')).toBe(false);
  });
});
