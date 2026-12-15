import { PaymentStatus, Prisma } from '@prisma/client';
import { summarizeOrderPayments } from './order-payment-summary';

describe('summarizeOrderPayments', () => {
  const payment = (amount: number, status: PaymentStatus) => ({
    amount: new Prisma.Decimal(amount),
    status,
  });

  it('counts only approved payments and rounds half a cent up', () => {
    const summary = summarizeOrderPayments({
      totalAmount: new Prisma.Decimal('100.01'),
      payments: [
        payment(50, PaymentStatus.APPROVED),
        payment(50, PaymentStatus.PENDING),
        payment(50, PaymentStatus.REJECTED),
        payment(50, PaymentStatus.REFUNDED),
      ],
    });

    expect(summary.approvedAmount.toString()).toBe('50');
    expect(summary.remainingAmount.toString()).toBe('50.01');
    expect(summary.minimumConfirmationAmount.toString()).toBe('50.01');
    expect(summary.meetsConfirmationMinimum).toBe(false);
    expect(summary.isFullyPaid).toBe(false);
  });

  it('keeps historical overpayments visible without a negative balance', () => {
    const summary = summarizeOrderPayments({
      totalAmount: new Prisma.Decimal(10),
      payments: [payment(12, PaymentStatus.APPROVED)],
    });

    expect(summary.approvedAmount.toString()).toBe('12');
    expect(summary.remainingAmount.toString()).toBe('0');
    expect(summary.meetsConfirmationMinimum).toBe(true);
    expect(summary.isFullyPaid).toBe(true);
  });

  it('requires no payment when the order total is zero', () => {
    const summary = summarizeOrderPayments({
      totalAmount: new Prisma.Decimal(0),
      payments: [],
    });

    expect(summary.meetsConfirmationMinimum).toBe(true);
    expect(summary.isFullyPaid).toBe(true);
  });
});
