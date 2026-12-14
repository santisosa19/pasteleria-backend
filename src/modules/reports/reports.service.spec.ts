import { Prisma, SaleStatus } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service';
import { ReportsService } from './reports.service';

function saleLine(
  id: string,
  productId: string,
  subtotal: string,
  options: {
    saleId?: string;
    totalAmount: string;
    quantity?: number;
    unitCost?: number;
  },
) {
  const {
    saleId = 'sale-1',
    totalAmount,
    quantity = 1,
    unitCost = 0,
  } = options;

  return {
    id,
    saleId,
    productId,
    product: { id: productId, name: productId, sku: null },
    sale: { totalAmount: new Prisma.Decimal(totalAmount) },
    subtotal: new Prisma.Decimal(subtotal),
    quantity: new Prisma.Decimal(quantity),
    unitCostEstimate: new Prisma.Decimal(unitCost),
    profitEstimate: new Prisma.Decimal(subtotal).minus(
      new Prisma.Decimal(unitCost).times(quantity),
    ),
  };
}

describe('ReportsService.getProductMargins', () => {
  const findMany = jest.fn<
    Promise<ReturnType<typeof saleLine>[]>,
    [Prisma.SaleItemFindManyArgs]
  >();
  const service = new ReportsService({
    saleItem: { findMany },
  } as unknown as PrismaService);

  beforeEach(() => jest.resetAllMocks());

  it('reports revenue and estimated profit after a 153.25 sale discount', async () => {
    findMany.mockResolvedValue([
      saleLine('line-a', 'cake', '1353.00', {
        totalAmount: '1199.75',
        quantity: 3,
        unitCost: 140,
      }),
    ]);
    const from = '2026-07-01T00:00:00.000Z';
    const to = '2026-07-31T23:59:59.999Z';

    expect(await service.getProductMargins({ from, to })).toEqual({
      period: { from, to },
      products: [
        {
          productId: 'cake',
          productName: 'cake',
          sku: null,
          quantitySold: 3,
          revenue: 1199.75,
          estimatedCost: 420,
          grossProfit: 779.75,
          marginPercent: (779.75 / 1199.75) * 100,
        },
      ],
    });
    expect(findMany.mock.calls[0][0]).toMatchObject({
      include: { sale: { select: { totalAmount: true } } },
      where: {
        sale: {
          status: SaleStatus.CONFIRMED,
          soldAt: { gte: new Date(from), lte: new Date(to) },
        },
      },
    });
  });

  it('allocates fractional cents by remainder and line ID, independently per sale', async () => {
    const sale = { totalAmount: '0.38' };
    const lines = [
      saleLine('line-b', 'bread', '0.10', sale),
      saleLine('line-0', 'freebie', '0.00', sale),
      saleLine('line-c', 'cookies', '0.20', sale),
      saleLine('line-a', 'cake', '0.10', sale),
      saleLine('line-1', 'bread', '0.01', {
        saleId: 'sale-2',
        totalAmount: '0.08',
      }),
      saleLine('line-d', 'cake', '0.08', {
        saleId: 'sale-2',
        totalAmount: '0.08',
      }),
    ];
    findMany
      .mockResolvedValueOnce(lines)
      .mockResolvedValueOnce([...lines].reverse());

    const result = await service.getProductMargins({});
    const amounts = result.products.map(
      ({ productId, revenue, grossProfit }) => [
        productId,
        revenue,
        grossProfit,
      ],
    );

    expect(amounts).toEqual([
      ['cookies', 0.19, 0.19],
      ['cake', 0.16, 0.16],
      ['bread', 0.11, 0.11],
      ['freebie', 0, 0],
    ]);
    expect(
      result.products.reduce((sum, p) => sum + Math.round(p.revenue * 100), 0),
    ).toBe(38 + 8);
    expect(await service.getProductMargins({})).toEqual(result);
  });

  it.each([
    ['0.01', 0, 0.01],
    ['0.03', 0.02, 0.01],
  ])(
    'reconciles rounded line subtotals to the persisted %s sale total',
    async (totalAmount, first, second) => {
      findMany.mockResolvedValue([
        saleLine('line-a', 'cake', '0.01', { totalAmount }),
        saleLine('line-b', 'bread', '0.01', { totalAmount }),
      ]);

      const { products } = await service.getProductMargins({});

      expect(
        Object.fromEntries(products.map((p) => [p.productId, p.revenue])),
      ).toEqual({
        cake: first,
        bread: second,
      });
    },
  );

  it.each(['0.00', '0.01'])(
    'keeps zero-subtotal lines at zero revenue and still counts their cost (sale total %s)',
    async (totalAmount) => {
      findMany.mockResolvedValue([
        saleLine('line-a', 'cake', '0.00', { totalAmount, unitCost: 1 }),
        saleLine('line-b', 'bread', '0.00', { totalAmount, unitCost: 2 }),
      ]);

      const { products } = await service.getProductMargins({});

      expect(products).toMatchObject([
        {
          productId: 'cake',
          revenue: 0,
          estimatedCost: 1,
          grossProfit: -1,
          marginPercent: 0,
        },
        {
          productId: 'bread',
          revenue: 0,
          estimatedCost: 2,
          grossProfit: -2,
          marginPercent: 0,
        },
      ]);
    },
  );
});
