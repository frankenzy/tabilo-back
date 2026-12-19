import type { PrismaService } from '../prisma/prisma.service';
import { PlanCatalogService } from './plan-catalog.service';

const row = (key: string) => ({
  key, name: key, monthlyPriceMinor: 10_000, maxEstablishments: 1, maxTablesPerEstablishment: 8, maxStaffPerEstablishment: 3,
  features: [], version: 1, updatedAt: new Date(), updatedById: null, isTrial: false, createdAt: new Date(), createdById: null,
});

describe('PlanCatalogService — spec 053', () => {
  it('relit la base une fois quand une formule créée sur une autre instance est absente du cache', async () => {
    const findMany = jest.fn().mockResolvedValueOnce([row('pro')]).mockResolvedValueOnce([row('pro'), row('starter')]);
    const catalog = new PlanCatalogService({ planDefinition: { findMany } } as unknown as PrismaService);
    await catalog.all();
    expect((await catalog.get('starter')).key).toBe('starter');
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('refuse une formule inconnue après la relecture', async () => {
    const findMany = jest.fn().mockResolvedValue([row('pro')]);
    const catalog = new PlanCatalogService({ planDefinition: { findMany } } as unknown as PrismaService);
    await expect(catalog.get('inconnue')).rejects.toMatchObject({ response: { code: 'PLAN_NOT_FOUND' } });
  });
});
