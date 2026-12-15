import { PaymentStatus, Prisma } from '@prisma/client';

type OrderPayments = {
  totalAmount: Prisma.Decimal;
  payments: ReadonlyArray<{ amount: Prisma.Decimal; status: PaymentStatus }>;
};

export function summarizeOrderPayments({
  totalAmount,
  payments,
}: OrderPayments) {
  const approvedAmount = payments.reduce(
    (sum, payment) =>
      payment.status === PaymentStatus.APPROVED
        ? sum.plus(payment.amount)
        : sum,
    new Prisma.Decimal(0),
  );
  const remainingAmount = Prisma.Decimal.max(
    0,
    totalAmount.minus(approvedAmount),
  );
  const minimumConfirmationAmount = totalAmount
    .dividedBy(2)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  return {
    approvedAmount,
    remainingAmount,
    minimumConfirmationAmount,
    meetsConfirmationMinimum: approvedAmount.greaterThanOrEqualTo(
      minimumConfirmationAmount,
    ),
    isFullyPaid: remainingAmount.isZero(),
  };
}

export function withPaymentSummary<T extends OrderPayments>(order: T) {
  return { ...order, paymentSummary: summarizeOrderPayments(order) };
}
