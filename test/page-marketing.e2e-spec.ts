import { FEATURE_LABELS } from '../src/commons/constants/plans';
import { PlanCatalogService } from '../src/commons/services/plan-catalog.service';
import { startApp, TestApp } from './helpers';

/** Spec 066 — les formules lues par la page marketing. Le catalogue est partagé : le prix de départ est remis. */
describe('Spec 066 — formules publiques', () => {
  let t: TestApp;

  const setPrice = async (monthlyPriceMinor: number) => {
    await t.prisma.planDefinition.update({ where: { key: 'essentiel' }, data: { monthlyPriceMinor } });
    t.app.get(PlanCatalogService).invalidate();
  };

  beforeAll(async () => {
    t = await startApp();
  });
  afterEach(() => setPrice(15_000));
  afterAll(() => t.close());

  const plans = async () => (await t.http.get('/api/v1/plans').expect(200)).body;

  it('CA-066-05 — sans compte, les formules sortent de la moins chère à la plus chère', async () => {
    const list = await plans();
    const prices = list.map((plan: { monthlyPriceMinor: number }) => plan.monthlyPriceMinor);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    expect(list).toContainEqual({
      name: 'Pro',
      monthlyPriceMinor: 35_000,
      limits: { establishments: 3, tablesPerEstablishment: 50, staffPerEstablishment: 20 },
      features: expect.arrayContaining([FEATURE_LABELS.loyalty]),
    });
  });

  it('CA-066-05 — un prix changé dans la console est celui de la réponse publique', async () => {
    await setPrice(18_000);
    expect(await plans()).toContainEqual(expect.objectContaining({ name: 'Essentiel', monthlyPriceMinor: 18_000 }));
  });

  it('CA-066-05 — ni compte, ni revenu, ni auteur, ni version, ni formule d’essai', async () => {
    for (const plan of await plans()) expect(Object.keys(plan).sort()).toEqual(['features', 'limits', 'monthlyPriceMinor', 'name']);
  });
});
