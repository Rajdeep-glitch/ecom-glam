import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { verifyRazorpayPaymentSignature } from '@/lib/razorpay';
import { finalizePaidOrder } from '@/lib/orderFulfillment';
import { cacheManager } from '@/lib/cache';
import { checkRateLimitAsync, RATE_LIMIT_TIERS } from '@/lib/rateLimit';
import { recordRequestStart } from '@/lib/metrics';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const endMetric = recordRequestStart();
  try {
    const rateCheck = await checkRateLimitAsync(req, RATE_LIMIT_TIERS.CHECKOUT);
    if (!rateCheck.allowed && rateCheck.response) {
      endMetric(429);
      return rateCheck.response;
    }

    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = await req.json();

    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      endMetric(400);
      return NextResponse.json({ error: 'Missing Razorpay verification parameters' }, { status: 400 });
    }

    const isValid = verifyRazorpayPaymentSignature({
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
    });

    if (!isValid) {
      await prisma.order.updateMany({
        where: { id: orderId, paymentStatus: 'PENDING' },
        data: { paymentStatus: 'FAILED' },
      });
      endMetric(400);
      return NextResponse.json({ error: 'Invalid payment signature verification failed' }, { status: 400 });
    }

    const finalizedOrder = await prisma.$transaction(async (tx) => {
      return finalizePaidOrder(tx, orderId, {
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
      });
    });

    await cacheManager.invalidateTagAsync('products');

    endMetric(200);
    return NextResponse.json(
      {
        success: true,
        order: finalizedOrder,
      },
      { status: 200, headers: rateCheck.headers }
    );
  } catch (error: any) {
    endMetric(400);
    console.error('Razorpay verify error:', error);
    return NextResponse.json({ error: error.message || 'Payment verification failed' }, { status: 400 });
  }
}
