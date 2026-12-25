/** Les limites de débit sont neutralisées quand NODE_ENV vaut `test` : on charge le contrôleur comme en production. */
describe('Spec 059 — essais de codes', () => {
  const testEnv = process.env.NODE_ENV;
  afterAll(() => {
    process.env.NODE_ENV = testEnv;
  });

  it('CA-059-25 — vérification d’un code limitée à 20 par minute', async () => {
    process.env.NODE_ENV = 'production';
    jest.resetModules();
    const { ReferralCodesController } = await import('./referrals');
    const handler = ReferralCodesController.prototype.check;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(20);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });
});
