import { randomUUID } from 'node:crypto';
import { MeasurementKind, OrderStatus, PaymentStatus } from '@prisma/client';
import { AuthenticatedUser } from '../../common/types/authenticated-user';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { SalesService } from '../sales/sales.service';
import { OrdersService } from './orders.service';

// Opt in with a disposable, migrated database named order_workflow_test.
const databaseUrl = process.env.ORDER_WORKFLOW_TEST_DATABASE_URL;
const describeIntegration = databaseUrl ? describe : describe.skip;

describeIntegration('Order and payment workflow (PostgreSQL)', () => {
  let prisma: PrismaService;
  let orders: OrdersService;
  let payments: PaymentsService;
  let actor: AuthenticatedUser;
  let unitId: string;

  beforeAll(async () => {
    if (
      !databaseUrl ||
      new URL(databaseUrl).pathname !== '/order_workflow_test'
    ) {
      throw new Error('Use a disposable database named order_workflow_test.');
    }

    prisma = new PrismaService({ datasourceUrl: databaseUrl });
    orders = new OrdersService(prisma);
    payments = new PaymentsService(prisma);
    const key = randomUUID();
    const user = await prisma.user.create({
      data: {
        username: key,
        email: `${key}@example.test`,
        firstName: 'Test',
        lastName: 'Workflow',
        passwordHash: 'unused',
        role: { create: { name: key } },
      },
      include: { role: true },
    });
    actor = { ...user, permissions: [] };
    const unit = await prisma.measurementUnit.create({
      data: {
        code: key.slice(0, 18),
        name: key,
        kind: MeasurementKind.UNIT,
        conversionRateToBase: 1,
        isBase: true,
      },
    });
    unitId = unit.id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function createOrder(total: number, stock = 5) {
    const key = randomUUID();
    const material = await prisma.rawMaterial.create({
      data: {
        name: key,
        baseUnitId: unitId,
        currentStock: stock,
        averageCost: 1,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: key,
        salePrice: total,
        recipe: {
          create: {
            name: key,
            yieldQuantity: 1,
            yieldUnitId: unitId,
            ingredients: {
              create: { rawMaterialId: material.id, unitId, quantity: 2 },
            },
          },
        },
      },
    });
    const order = await orders.create(
      { items: [{ productId: product.id, quantity: 1 }] },
      actor,
    );
    return { order, material };
  }

  function addPayment(
    orderId: string,
    amount: number,
    status: PaymentStatus = PaymentStatus.APPROVED,
  ) {
    return payments.create(
      { orderId, amount, status, provider: 'manual' },
      actor,
    );
  }

  function orderStatus(id: string, status: OrderStatus) {
    return orders.updateStatus(id, { status }, actor);
  }

  async function readyOrder(stock?: number) {
    const { order, material } = await createOrder(10, stock);
    const payment = await addPayment(order.id, 10);
    await orderStatus(order.id, OrderStatus.CONFIRMED);
    await orderStatus(order.id, OrderStatus.READY);
    return { id: order.id, material, payment };
  }

  it('gates confirmation at the rounded half and delivery at the full approved total', async () => {
    const { order, material } = await createOrder(100.01);
    const { id } = order;
    expect(order.paymentSummary.remainingAmount.toString()).toBe('100.01');
    expect(order.paymentSummary.minimumConfirmationAmount.toString()).toBe(
      '50.01',
    );
    await addPayment(id, 50);
    const cent = await addPayment(id, 0.01, PaymentStatus.PENDING);

    await expect(orderStatus(id, OrderStatus.CONFIRMED)).rejects.toThrow(
      '50.01',
    );
    await payments.updateStatus(
      cent.id,
      { status: PaymentStatus.APPROVED },
      actor,
    );
    const confirmed = await orderStatus(id, OrderStatus.CONFIRMED);
    expect(confirmed.paymentSummary.meetsConfirmationMinimum).toBe(true);
    expect(confirmed.paymentSummary.remainingAmount.toString()).toBe('50');
    await expect(orders.convertToSale(id, actor)).rejects.toThrow('READY');
    await orderStatus(id, OrderStatus.READY);
    await expect(orderStatus(id, OrderStatus.DELIVERED)).rejects.toThrow(
      'registro de venta',
    );
    await expect(orders.convertToSale(id, actor)).rejects.toThrow('50.00');
    await addPayment(id, 50);

    const [sale, concurrentRetry] = await Promise.all([
      orders.convertToSale(id, actor),
      orders.convertToSale(id, actor),
    ]);
    expect(sale.orderId).toBe(id);
    expect(sale.order?.status).toBe(OrderStatus.DELIVERED);
    expect(concurrentRetry).toEqual(sale);
    await expect(orders.convertToSale(id, actor)).resolves.toEqual(sale);
    expect(await prisma.sale.count({ where: { orderId: id } })).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { entityId: id, action: 'orders.convert_to_sale' },
      }),
    ).toBe(1);
    expect(
      await prisma.stockMovement.count({ where: { sourceId: sale.id } }),
    ).toBe(1);
    const stock = await prisma.rawMaterial.findUniqueOrThrow({
      where: { id: material.id },
    });
    expect(stock.currentStock.toString()).toBe('3');

    const delivered = await orders.findOne(id);
    expect(JSON.stringify(delivered.paymentSummary)).toBe(
      '{"approvedAmount":"100.01","remainingAmount":"0","minimumConfirmationAmount":"50.01","meetsConfirmationMinimum":true,"isFullyPaid":true}',
    );
    expect(
      (await orders.findAll()).find((row) => row.id === id)?.paymentSummary,
    ).toEqual(delivered.paymentSummary);
    await expect(addPayment(id, 0.01)).rejects.toThrow('pedido ya entregado');
    await expect(
      new SalesService(prisma).cancel(sale.id, {}, actor),
    ).rejects.toThrow('venta vinculada a un pedido');
  });

  it('does not overpay when a manual payment competes with approval of a pending payment', async () => {
    const {
      order: { id },
    } = await createOrder(0.3);
    await addPayment(id, 0.1);
    const pending = await addPayment(id, 0.2, PaymentStatus.PENDING);

    const results = await Promise.allSettled([
      addPayment(id, 0.2),
      payments.updateStatus(
        pending.id,
        { status: PaymentStatus.APPROVED },
        actor,
      ),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejection = results.find((result) => result.status === 'rejected');
    const error: unknown = rejection?.reason;
    expect(error).toMatchObject({ status: 400 });
    const { paymentSummary } = await orders.findOne(id);
    expect(paymentSummary.approvedAmount.toString()).toBe('0.3');
    expect(paymentSummary.isFullyPaid).toBe(true);
  });

  it('does not deliver and cancel the same order', async () => {
    const { id } = await readyOrder();
    const [delivery, cancellation] = await Promise.allSettled([
      orders.convertToSale(id, actor),
      orderStatus(id, OrderStatus.CANCELLED),
    ]);
    const order = await orders.findOne(id);
    if (delivery.status === 'fulfilled') {
      expect(cancellation).toMatchObject({
        status: 'rejected',
        reason: { status: 409 },
      });
      expect(order.status).toBe(OrderStatus.DELIVERED);
      expect(order.sale?.id).toBe(delivery.value.id);
    } else {
      expect(delivery).toMatchObject({ reason: { status: 409 } });
      expect(cancellation.status).toBe('fulfilled');
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(order.sale).toBeNull();
    }
  });

  it('blocks new payments and pending approvals after cancellation', async () => {
    const {
      order: { id },
    } = await createOrder(10);
    const pending = await addPayment(id, 10, PaymentStatus.PENDING);
    await orderStatus(id, OrderStatus.CANCELLED);

    await expect(addPayment(id, 10)).rejects.toThrow('pedido cancelado');
    await expect(
      payments.updateStatus(
        pending.id,
        { status: PaymentStatus.APPROVED },
        actor,
      ),
    ).rejects.toThrow('pedido cancelado');
    expect((await payments.findOne(pending.id)).status).toBe(
      PaymentStatus.PENDING,
    );
  });

  it('cannot deliver a ready order after a refund reopens its balance', async () => {
    const { id, payment } = await readyOrder();
    await payments.updateStatus(
      payment.id,
      { status: PaymentStatus.REFUNDED },
      actor,
    );
    await expect(orders.convertToSale(id, actor)).rejects.toThrow(
      'saldo pendiente',
    );
    expect((await orders.findOne(id)).status).toBe(OrderStatus.READY);
  });

  it('serializes a concurrent refund and delivery without duplicating a sale', async () => {
    const { id, payment } = await readyOrder();
    const [delivery, refund] = await Promise.allSettled([
      orders.convertToSale(id, actor),
      payments.updateStatus(
        payment.id,
        { status: PaymentStatus.REFUNDED },
        actor,
      ),
    ]);
    expect(refund.status).toBe('fulfilled');
    const order = await orders.findOne(id);
    expect(order.paymentSummary.isFullyPaid).toBe(false);
    if (delivery.status === 'fulfilled') {
      expect(order.status).toBe(OrderStatus.DELIVERED);
      await expect(orders.convertToSale(id, actor)).resolves.toEqual(
        delivery.value,
      );
    } else {
      expect(delivery).toMatchObject({
        reason: { status: 409 },
      });
      expect(order.status).toBe(OrderStatus.READY);
      expect(order.sale).toBeNull();
    }
  });

  it('rolls back the sale and delivery when stock is insufficient', async () => {
    const { id, material } = await readyOrder(1);
    await expect(orders.convertToSale(id, actor)).rejects.toThrow(
      'Stock insuficiente',
    );

    const order = await orders.findOne(id);
    expect(order.status).toBe(OrderStatus.READY);
    expect(order.sale).toBeNull();
    const stock = await prisma.rawMaterial.findUniqueOrThrow({
      where: { id: material.id },
    });
    expect(stock.currentStock.toString()).toBe('1');
    expect(
      await prisma.stockMovement.count({
        where: { rawMaterialId: material.id },
      }),
    ).toBe(0);
  });
});
