import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { JwtStrategy } from '../auth/jwt.strategy';
import { DatabaseModule } from '../database/database.module';
import { PrismaService } from '../database/prisma.service';
import { DashboardModule } from './dashboard.module';

const timeZone = 'America/Argentina/Buenos_Aires';

describe('GET /dashboard/summary', () => {
  const prisma = {
    user: { findUnique: jest.fn() },
    sale: { aggregate: jest.fn() },
    order: { count: jest.fn(), findMany: jest.fn() },
    rawMaterial: { findMany: jest.fn(), fields: { minimumStock: {} } },
    $queryRaw: jest.fn(),
  };
  let app: NestFastifyApplication;
  let authorization: string;

  beforeAll(async () => {
    const secret = 'dashboard-test-secret';
    authorization = `Bearer ${new JwtService({ secret }).sign({ sub: 'user' })}`;
    const module = await Test.createTestingModule({
      imports: [DashboardModule, DatabaseModule],
      providers: [
        JwtStrategy,
        {
          provide: ConfigService,
          useValue: new ConfigService({ JWT_ACCESS_SECRET: secret }),
        },
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    app = module.createNestApplication(new FastifyAdapter());
    app.setGlobalPrefix('api/v1');
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.sale.aggregate.mockResolvedValue({
      _sum: { totalAmount: null, grossProfit: null },
      _count: 0,
    });
    prisma.order.count.mockResolvedValue(0);
    prisma.order.findMany.mockResolvedValue([]);
    prisma.rawMaterial.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([{ balance: new Prisma.Decimal(0) }]);
  });

  afterAll(async () => {
    await app?.close();
  });

  function requestWithPermissions(codes: string[]) {
    prisma.user.findUnique.mockResolvedValue({
      isActive: true,
      sessionVersion: 0,
      role: { permissions: codes.map((code) => ({ permission: { code } })) },
    });
    return app.inject({
      method: 'GET',
      url: '/api/v1/dashboard/summary',
      headers: { authorization },
    });
  }

  function expectNoMetricQueries() {
    expect(prisma.sale.aggregate).not.toHaveBeenCalled();
    expect(prisma.order.count).not.toHaveBeenCalled();
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.rawMaterial.findMany).not.toHaveBeenCalled();
  }

  it('requires a bearer token', async () => {
    const response = await app.inject('/api/v1/dashboard/summary');
    expect(response.statusCode).toBe(401);
    expectNoMetricQueries();
  });

  it('does not query or return metrics for unrelated permissions or payments alone', async () => {
    const response = await requestWithPermissions([
      'sales:create',
      'orders:create',
      'payments:read',
      'inventory:movements:read',
      'reports:read',
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toEqual({ timeZone });
    expectNoMetricQueries();
  });

  it('returns orders without any balance lookup when payment read is missing', async () => {
    const response = await requestWithPermissions(['orders:read']);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      timeZone,
      orders: { todayCount: 0, nextDeliveries: [] },
    });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.sale.aggregate).not.toHaveBeenCalled();
    expect(prisma.rawMaterial.findMany).not.toHaveBeenCalled();
  });

  it.each(['sales:read', 'reports:sales-summary:read'])(
    'returns sales independently with %s',
    async (permission) => {
      const response = await requestWithPermissions([permission]);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        timeZone,
        sales: {
          todayTotal: '0.00',
          monthTotal: '0.00',
          monthGrossProfit: '0.00',
          monthCount: 0,
        },
      });
      expect(prisma.order.count).not.toHaveBeenCalled();
      expect(prisma.order.findMany).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.rawMaterial.findMany).not.toHaveBeenCalled();
    },
  );

  it('returns actual zero stock and balance when authorized', async () => {
    const response = await requestWithPermissions([
      'orders:read',
      'payments:read',
      'inventory:low-stock:read',
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      timeZone,
      orders: { todayCount: 0, nextDeliveries: [], pendingBalance: '0.00' },
      stock: { lowCount: 0, items: [] },
    });
    expect(prisma.sale.aggregate).not.toHaveBeenCalled();
  });
});
