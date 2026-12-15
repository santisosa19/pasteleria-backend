import { Injectable } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, SaleStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { DASHBOARD_TIME_ZONE, dashboardPeriods } from './dashboard-periods';

export type DashboardSummary = {
  timeZone: typeof DASHBOARD_TIME_ZONE;
  sales?: {
    todayTotal: string;
    monthTotal: string;
    monthGrossProfit: string;
    monthCount: number;
  };
  orders?: {
    todayCount: number;
    nextDeliveries: Array<{
      id: string;
      customerName: string | null;
      requestedDate: string;
      status: string;
    }>;
    pendingBalance?: string;
  };
  stock?: {
    lowCount: number;
    items: Array<{
      id: string;
      name: string;
      currentStock: string;
      minimumStock: string;
      unit: string;
    }>;
  };
};

const CLOSED_ORDER_STATUSES = [OrderStatus.CANCELLED, OrderStatus.DELIVERED];
const NEXT_DELIVERY_LIMIT = 10;

function money(amount: Prisma.Decimal | null) {
  return amount?.toFixed(2) ?? '0.00';
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(
    permissionCodes: readonly string[],
    now = new Date(),
  ): Promise<DashboardSummary> {
    const permissions = new Set(permissionCodes);
    const periods = dashboardPeriods(now);

    // Sales list/detail and the sales report already expose these figures.
    const canReadSales =
      permissions.has('sales:read') ||
      permissions.has('reports:sales-summary:read');
    const [sales, orders, stock] = await Promise.all([
      canReadSales ? this.getSales(periods) : undefined,
      permissions.has('orders:read')
        ? this.getOrders(periods.today, permissions.has('payments:read'))
        : undefined,
      permissions.has('inventory:low-stock:read') ? this.getStock() : undefined,
    ]);

    return {
      timeZone: DASHBOARD_TIME_ZONE,
      ...(sales && { sales }),
      ...(orders && { orders }),
      ...(stock && { stock }),
    };
  }

  private async getSales({
    today,
    month,
  }: ReturnType<typeof dashboardPeriods>) {
    const [daily, monthly] = await Promise.all([
      this.prisma.sale.aggregate({
        where: { status: SaleStatus.CONFIRMED, soldAt: today },
        _sum: { totalAmount: true },
      }),
      this.prisma.sale.aggregate({
        where: { status: SaleStatus.CONFIRMED, soldAt: month },
        _sum: { totalAmount: true, grossProfit: true },
        _count: true,
      }),
    ]);

    return {
      todayTotal: money(daily._sum.totalAmount),
      monthTotal: money(monthly._sum.totalAmount),
      monthGrossProfit: money(monthly._sum.grossProfit),
      monthCount: monthly._count,
    };
  }

  private async getOrders(
    today: ReturnType<typeof dashboardPeriods>['today'],
    canReadPayments: boolean,
  ) {
    const status = { notIn: CLOSED_ORDER_STATUSES };
    // The UI sends a timestamp for a calendar delivery date; include all of today.
    const [todayCount, deliveries, pendingBalance] = await Promise.all([
      this.prisma.order.count({ where: { status, requestedDate: today } }),
      this.prisma.order.findMany({
        where: { status, requestedDate: { gte: today.gte } },
        orderBy: [{ requestedDate: 'asc' }, { id: 'asc' }],
        take: NEXT_DELIVERY_LIMIT,
        select: {
          id: true,
          status: true,
          requestedDate: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      }),
      canReadPayments ? this.getPendingBalance() : undefined,
    ]);

    return {
      todayCount,
      nextDeliveries: deliveries.flatMap(
        ({ id, status, customer, requestedDate }) =>
          requestedDate
            ? [
                {
                  id,
                  status,
                  requestedDate: requestedDate.toISOString(),
                  customerName: customer
                    ? [customer.firstName, customer.lastName]
                        .filter(Boolean)
                        .join(' ')
                    : null,
                },
              ]
            : [],
      ),
      ...(pendingBalance !== undefined && { pendingBalance }),
    };
  }

  private async getPendingBalance() {
    // Clamp each order before summing so an overpayment cannot offset other orders.
    const [result] = await this.prisma.$queryRaw<[{ balance: Prisma.Decimal }]>`
      SELECT COALESCE(SUM(remaining), 0) AS balance
      FROM (
        SELECT GREATEST(o.total_amount - COALESCE(SUM(p.amount), 0), 0) AS remaining
        FROM orders o
        LEFT JOIN payments p ON p.order_id = o.id
          AND p.status = ${PaymentStatus.APPROVED}::"PaymentStatus"
        WHERE o.status NOT IN (
          ${Prisma.join(CLOSED_ORDER_STATUSES.map((status) => Prisma.sql`${status}::"OrderStatus"`))}
        )
        GROUP BY o.id
      ) balances
    `;
    return money(result.balance);
  }

  private async getStock() {
    const materials = await this.prisma.rawMaterial.findMany({
      where: {
        isActive: true,
        currentStock: { lte: this.prisma.rawMaterial.fields.minimumStock },
      },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        currentStock: true,
        minimumStock: true,
        baseUnit: { select: { code: true } },
      },
    });

    return {
      lowCount: materials.length,
      items: materials.map((material) => ({
        id: material.id,
        name: material.name,
        currentStock: material.currentStock.toFixed(),
        minimumStock: material.minimumStock.toFixed(),
        unit: material.baseUnit.code,
      })),
    };
  }
}
