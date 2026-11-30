import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { verifyRazorpayWebhookSignature } from '@/lib/razorpay';
import { finalizePaidOrder } from '@/lib/orderFulfillment';
import { cacheManager } from '@/lib/cache';

export const dynamic = 'force-dynamic';

/**
 * Razorpay Server-to-Server Webhook Handler
 * Ensures orders are finalized even if the customer closes the browser after UPI/Card payment.
 */
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get('x-razorpay-signature');

    if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    const event = JSON.parse(rawBody);
    const eventType = event?.event;
    const paymentEntity = event?.payload?.payment?.entity;

    if (!paymentEntity?.order_id) {
      return NextResponse.json({ received: true });
    }

    const order = await prisma.order.findUnique({
      where: { razorpayOrderId: paymentEntity.order_id },
    });

    if (!order) {
      return NextResponse.json({ received: true, note: 'Order not found for razorpayOrderId' });
    }

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      await prisma.$transaction(async (tx) => {
        await finalizePaidOrder(tx, order.id, {
          razorpayPaymentId: paymentEntity.id,
        });
      });
      await cacheManager.invalidateTagAsync('products');
    } else if (eventType === 'payment.failed') {
      await prisma.order.updateMany({
        where: { id: order.id, paymentStatus: 'PENDING' },
        data: { paymentStatus: 'FAILED', status: 'CANCELLED' },
      });
    }

    return NextResponse.json({ received: true, status: 'processed' });
  } catch (error: any) {
    console.error('Razorpay webhook error:', error);
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
