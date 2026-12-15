import {
  MeasurementKind,
  OrderStatus,
  PaymentStatus,
  SaleStatus,
} from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { dashboardPeriods } from './dashboard-periods';
import { DashboardService } from './dashboard.service';

describe('Buenos Aires calendar boundaries', () => {
  it('keeps the previous local year until midnight and rolls over at midnight', () => {
    const beforeMidnight = dashboardPeriods(
      new Date('2027-01-01T02:59:59.999Z'),
    );
    const midnight = dashboardPeriods(new Date('2027-01-01T03:00:00.000Z'));

    expect(beforeMidnight).toEqual({
      today: {
        gte: new Date('2026-12-31T03:00Z'),
        lt: new Date('2027-01-01T03:00Z'),
      },
      month: {
        gte: new Date('2026-12-01T03:00Z'),
        lt: new Date('2027-01-01T03:00Z'),
      },
    });
    expect(midnight).toEqual({
      today: {
        gte: new Date('2027-01-01T03:00Z'),
        lt: new Date('2027-01-02T03:00Z'),
      },
      month: {
        gte: new Date('2027-01-01T03:00Z'),
        lt: new Date('2027-02-01T03:00Z'),
      },
    });
  });

  it('resolves a historical offset change without assuming a 24-hour day', () => {
    const { today } = dashboardPeriods(new Date('2008-10-19T15:00:00Z'));
    expect(today).toEqual({
      gte: new Date('2008-10-19T03:00Z'),
      lt: new Date('2008-10-20T02:00Z'),
    });
  });
});

// Opt in with an empty, migrated PostgreSQL database named dashboard_test.
const databaseUrl = process.env.DASHBOARD_TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

describeDatabase('Dashboard metrics (PostgreSQL)', () => {
  let prisma: PrismaService;

  beforeAll(() => {
    if (!databaseUrl || new URL(databaseUrl).pathname !== '/dashboard_test') {
      throw new Error('Use a disposable database named dashboard_test.');
    }
    prisma = new PrismaService({ datasourceUrl: databaseUrl });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('filters by date and state, and aggregates balances and stock exactly', async () => {
    const rollback = new Error('Roll back dashboard test fixtures');
    const transaction = prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          username: 'dashboard',
          email: 'dashboard@example.test',
          firstName: 'Test',
          lastName: 'User',
          passwordHash: 'unused',
          role: { create: { name: 'dashboard test' } },
        },
      });
      await tx.sale.createMany({
        data: [
          ['2026-12-01T02:59:59.999Z', '99.00', SaleStatus.CONFIRMED],
          ['2026-12-01T03:00:00.000Z', '0.02', SaleStatus.CONFIRMED],
          ['2026-12-31T02:59:59.999Z', '0.03', SaleStatus.CONFIRMED],
          [
            '2026-12-31T03:00:00.000Z',
            '9999999999999999.99',
            SaleStatus.CONFIRMED,
          ],
          ['2027-01-01T02:59:59.999Z', '0.01', SaleStatus.CONFIRMED],
          ['2027-01-01T03:00:00.000Z', '99.00', SaleStatus.CONFIRMED],
          ['2026-12-31T15:00:00.000Z', '99.00', SaleStatus.CANCELLED],
          ['2026-12-31T15:00:00.000Z', '99.00', SaleStatus.DRAFT],
        ].map(([soldAt, amount, status]) => ({
          soldAt: new Date(soldAt),
          subtotal: amount,
          totalAmount: amount,
          status: status as SaleStatus,
          grossProfit: '-0.01',
          createdById: user.id,
        })),
      });

      const due = await tx.order.create({
        data: {
          requestedDate: new Date('2026-12-31T03:00Z'),
          subtotal: '0.43',
          totalAmount: '0.43',
          customer: { create: { firstName: 'Ana', lastName: 'Lopez' } },
          payments: {
            create: [
              {
                status: PaymentStatus.APPROVED,
                amount: '0.10',
                provider: 'manual',
              },
              {
                status: PaymentStatus.APPROVED,
                amount: '0.20',
                provider: 'manual',
              },
              {
                status: PaymentStatus.PENDING,
                amount: '0.39',
                provider: 'manual',
              },
              {
                status: PaymentStatus.REFUNDED,
                amount: '0.39',
                provider: 'manual',
              },
              {
                status: PaymentStatus.REJECTED,
                amount: '0.39',
                provider: 'manual',
              },
            ],
          },
        },
      });
      const future = await tx.order.create({
        data: {
          requestedDate: new Date('2027-01-01T03:00Z'),
          subtotal: '0.03',
          totalAmount: '0.03',
        },
      });
      await tx.order.create({
        data: {
          requestedDate: new Date('2026-12-31T02:59:59.999Z'),
          subtotal: '0.05',
          totalAmount: '0.05',
          payments: {
            create: {
              status: PaymentStatus.APPROVED,
              amount: '1',
              provider: 'manual',
            },
          },
        },
      });
      await tx.order.createMany({
        data: [OrderStatus.CANCELLED, OrderStatus.DELIVERED].map((status) => ({
          status,
          requestedDate: new Date('2026-12-31T15:00Z'),
          subtotal: '99',
          totalAmount: '99',
        })),
      });
      await tx.order.create({
        data: { subtotal: '0.07', totalAmount: '0.07' },
      });

      const unit = await tx.measurementUnit.create({
        data: {
          name: 'Grams',
          code: 'g',
          kind: MeasurementKind.MASS,
          conversionRateToBase: 1,
        },
      });
      const flourId = '12345678-0000-4000-8000-000000000001';
      await tx.rawMaterial.createMany({
        data: [
          {
            id: flourId,
            name: 'Flour',
            currentStock: '0.0001',
            minimumStock: '0.0001',
          },
          {
            name: 'Inactive',
            currentStock: '0',
            minimumStock: '1',
            isActive: false,
          },
          {
            name: 'Above',
            currentStock: '99999999999999.0002',
            minimumStock: '99999999999999.0001',
          },
        ].map((stock) => ({ ...stock, baseUnitId: unit.id })),
      });

      const summary = await new DashboardService(
        tx as PrismaService,
      ).getSummary(
        [
          'sales:read',
          'orders:read',
          'payments:read',
          'inventory:low-stock:read',
        ],
        new Date('2027-01-01T02:59:59.999Z'),
      );
      expect(summary).toEqual({
        timeZone: 'America/Argentina/Buenos_Aires',
        sales: {
          todayTotal: '10000000000000000.00',
          monthTotal: '10000000000000000.05',
          monthGrossProfit: '-0.04',
          monthCount: 4,
        },
        orders: {
          todayCount: 1,
          nextDeliveries: [
            {
              id: due.id,
              status: 'PENDING',
              customerName: 'Ana Lopez',
              requestedDate: '2026-12-31T03:00:00.000Z',
            },
            {
              id: future.id,
              status: 'PENDING',
              customerName: null,
              requestedDate: '2027-01-01T03:00:00.000Z',
            },
          ],
          pendingBalance: '0.23',
        },
        stock: {
          lowCount: 1,
          items: [
            {
              id: flourId,
              name: 'Flour',
              currentStock: '0.0001',
              minimumStock: '0.0001',
              unit: 'g',
            },
          ],
        },
      });
      throw rollback;
    });
    await expect(transaction).rejects.toBe(rollback);
  });
});
