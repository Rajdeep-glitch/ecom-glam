import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { CartItem } from './types';

export async function buildServerVerifiedItems(
  tx: Prisma.TransactionClient,
  rawItems: any[]
): Promise<{ items: CartItem[]; variantMap: Map<string, any> }> {
  for (const item of rawItems) {
    if (!item.variantId || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
      throw new Error('Invalid cart item or quantity (must be an integer between 1 and 100)');
    }
  }

  const variantIds = rawItems.map((i) => i.variantId);
  const variantsInDb = await tx.productVariant.findMany({
    where: { id: { in: variantIds }, isActive: true },
    include: {
      product: {
        include: { translations: true },
      },
    },
  });

  const variantMap = new Map(variantsInDb.map((v) => [v.id, v]));
  const items: CartItem[] = [];

  for (const item of rawItems) {
    const v = variantMap.get(item.variantId);
    if (!v) throw new Error(`Variant not found or inactive for ID: ${item.variantId}`);
    if (v.stockQuantity < item.quantity) {
      throw new Error(`Insufficient stock for ${v.sku}. Only ${v.stockQuantity} units available.`);
    }
    items.push({
      variantId: v.id,
      productId: v.productId,
      title: v.product.translations.find((t: any) => t.langCode === 'en')?.title || 'Artisanal Honey',
      packagingType: v.packagingType as 'GLASS_JAR' | 'PET_JAR',
      netWeightGrams: v.netWeightGrams as 500 | 1000,
      grossWeightGrams: v.grossShippingWeightGrams,
      isFragile: v.isFragile,
      sku: v.sku,
      price: v.salePrice,
      mrp: v.mrp,
      quantity: item.quantity,
      imageUrl: v.variantImageUrl || '',
    });
  }

  return { items, variantMap };
}

export async function getNextOrderSequence(tx: Prisma.TransactionClient): Promise<number> {
  const existingSeq = await tx.orderSequence.findUnique({ where: { id: 'order_seq' } });
  if (!existingSeq) {
    const initialCount = await tx.order.count();
    const createdSeq = await tx.orderSequence.create({
      data: { id: 'order_seq', currentNumber: 1000 + initialCount + 1 },
    });
    return createdSeq.currentNumber;
  }
  const updatedSeq = await tx.orderSequence.update({
    where: { id: 'order_seq' },
    data: { currentNumber: { increment: 1 } },
  });
  return updatedSeq.currentNumber;
}

/**
 * Idempotently finalizes a PENDING order once Razorpay payment is verified (either by client callback or webhook).
 * Atomically decrements stock (CAS), marks order PAID + CONFIRMED, and creates Invoice + ShippingLabel.
 */
export async function finalizePaidOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  paymentMeta: {
    razorpayPaymentId: string;
    razorpaySignature?: string | null;
  }
) {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: { items: true, invoice: true, shippingLabel: true },
  });

  if (!order) throw new Error('Order not found');
  if (order.paymentStatus === 'PAID' && order.invoice && order.shippingLabel) {
    return order; // Already finalized (idempotent)
  }

  // Atomically decrement stock using Compare-and-Swap
  for (const item of order.items) {
    if (!item.variantId) continue;
    const updated = await tx.productVariant.updateMany({
      where: {
        id: item.variantId,
        stockQuantity: { gte: item.quantity },
      },
      data: {
        stockQuantity: { decrement: item.quantity },
      },
    });
    if (updated.count === 0) {
      throw new Error(`Insufficient stock for ${item.sku} during payment confirmation.`);
    }
  }

  await tx.order.update({
    where: { id: order.id },
    data: {
      paymentStatus: 'PAID',
      status: 'CONFIRMED',
      paymentTransactionId: paymentMeta.razorpayPaymentId,
      razorpayPaymentId: paymentMeta.razorpayPaymentId,
      razorpaySignature: paymentMeta.razorpaySignature || order.razorpaySignature,
    },
  });

  const seqSuffix = order.orderNumber.split('-').pop() || Date.now().toString();

  if (!order.invoice) {
    const cgst = Math.round(order.subtotal * 0.025 * 100) / 100;
    const sgst = Math.round((order.taxAmount - cgst) * 100) / 100;
    await tx.invoice.create({
      data: {
        orderId: order.id,
        invoiceNumber: `INV-2026-${seqSuffix}`,
        hsnSummary: '04090000 - Natural Honey (5% GST)',
        taxBreakupJson: JSON.stringify({
          hsnCode: '04090000',
          cgstRate: 2.5,
          sgstRate: 2.5,
          cgstAmount: cgst,
          sgstAmount: sgst,
          totalTax: order.taxAmount,
        }),
        sellerGstNumber: '07AAAAA0000A1Z5',
        sellerCompanyName: 'VIDYAMI HONEY',
        sellerAddress: 'Suite 104, Apiary Heights, Western Ghats Reserve, Karnataka 577101',
      },
    });
  }

  if (!order.shippingLabel) {
    const trackingNumber = `AWB-${crypto.randomInt(1000000000, 9999999999)}`;
    await tx.shippingLabel.create({
      data: {
        orderId: order.id,
        trackingNumber,
        courierPartner: order.hasGlassPackaging ? 'HoneyExpress Fragile Secure Cargo' : 'Delhivery Speed Express',
        barcodeData: trackingNumber,
        qrCodeData: `https://track.honeyexpress.com/shipment/${trackingNumber}?order=${order.orderNumber}`,
        totalWeightGrams: order.totalGrossWeightGrams,
        isFragileGlass: order.hasGlassPackaging,
        handlingInstructions: order.hasGlassPackaging
          ? 'HANDLE WITH CARE - FRAGILE GLASS ENCLOSED'
          : 'STANDARD HANDLING',
        labelFormat: '4x6_THERMAL',
      },
    });
  }

  return tx.order.findUnique({
    where: { id: order.id },
    include: { items: true, invoice: true, shippingLabel: true },
  });
}
