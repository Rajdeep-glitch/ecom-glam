import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/prisma';
import { getUserFromRequest } from '@/lib/auth';
import { calculateShippingDetails } from '@/lib/shipping';
import { checkRateLimitAsync, RATE_LIMIT_TIERS } from '@/lib/rateLimit';
import { buildServerVerifiedItems, getNextOrderSequence } from '@/lib/orderFulfillment';
import { createRazorpayOrder, getRazorpayPublicKey, isRazorpayConfigured } from '@/lib/razorpay';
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

    const userSession = getUserFromRequest(req);
    const body = await req.json();
    const {
      customerName,
      customerEmail,
      customerPhone,
      shippingAddress,
      billingAddress,
      items,
    } = body;

    const idempotencyKey =
      (req.headers.get('x-idempotency-key') || body.idempotencyKey || '').toString().trim() || null;

    if (!customerName || !customerEmail || !customerPhone || !shippingAddress) {
      endMetric(400);
      return NextResponse.json({ error: 'Customer contact details and shipping address are required' }, { status: 400 });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      endMetric(400);
      return NextResponse.json({ error: 'Shopping cart is empty' }, { status: 400 });
    }

    // If Razorpay API keys are not yet configured, inform frontend cleanly
    if (!isRazorpayConfigured()) {
      endMetric(200);
      return NextResponse.json(
        {
          ready: false,
          mode: 'PRE_API_READY',
          message: 'Razorpay API keys are not configured yet. Falling back to standard order confirmation.',
        },
        { status: 200, headers: rateCheck.headers }
      );
    }

    // Idempotency replay if order was already initiated
    if (idempotencyKey) {
      const existing = await prisma.order.findUnique({
        where: { idempotencyKey },
      });
      if (existing && existing.razorpayOrderId) {
        endMetric(200);
        return NextResponse.json(
          {
            ready: true,
            mode: 'RAZORPAY_LIVE',
            orderId: existing.id,
            orderNumber: existing.orderNumber,
            guestAccessToken: existing.guestAccessToken,
            razorpayKeyId: getRazorpayPublicKey(),
            razorpayOrderId: existing.razorpayOrderId,
            amountPaise: Math.round(existing.totalAmount * 100),
            currency: 'INR',
          },
          { status: 200, headers: rateCheck.headers }
        );
      }
    }

    // Compute totals strictly from DB inside a transaction & reserve order row in PENDING state
    const pendingOrder = await prisma.$transaction(async (tx) => {
      const { items: verifiedItems } = await buildServerVerifiedItems(tx, items);
      const shippingCalc = calculateShippingDetails(verifiedItems);
      const subtotal = shippingCalc.subtotal;
      const taxAmount = Math.round(subtotal * 0.05 * 100) / 100;
      const shippingFee = shippingCalc.shippingFee;
      const totalAmount = Math.round((subtotal + taxAmount + shippingFee) * 100) / 100;

      const seqNum = await getNextOrderSequence(tx);
      const orderNumber = `ORD-2026-${seqNum}`;
      const guestAccessToken = crypto.randomBytes(24).toString('hex');

      const created = await tx.order.create({
        data: {
          orderNumber,
          userId: userSession?.id || null,
          customerName,
          customerEmail,
          customerPhone,
          shippingAddress,
          billingAddress: billingAddress || shippingAddress,
          totalGrossWeightGrams: shippingCalc.totalGrossWeightGrams,
          hasGlassPackaging: shippingCalc.hasGlassPackaging,
          subtotal,
          taxAmount,
          shippingFee,
          totalAmount,
          paymentMethod: 'ONLINE_UPI_CARD',
          paymentGateway: 'RAZORPAY',
          paymentStatus: 'PENDING',
          status: 'PENDING',
          idempotencyKey,
          guestAccessToken,
          notes: shippingCalc.hasGlassPackaging
            ? 'Fragile Glass packaging - protect with safety air-cushioning'
            : 'Standard packaging',
        },
      });

      for (const vItem of verifiedItems) {
        const packagingLabel =
          vItem.packagingType === 'GLASS_JAR' ? 'Glass Jar (Tamper-Evident)' : 'Food-Grade PET Jar';
        await tx.orderItem.create({
          data: {
            orderId: created.id,
            variantId: vItem.variantId,
            productTitle: vItem.title,
            variantTitle: `${vItem.netWeightGrams}g - ${packagingLabel}`,
            packagingType: vItem.packagingType,
            netWeightGrams: vItem.netWeightGrams,
            grossWeightGrams: vItem.grossWeightGrams,
            sku: vItem.sku,
            unitPrice: vItem.price,
            quantity: vItem.quantity,
            totalPrice: Math.round(vItem.price * vItem.quantity * 100) / 100,
          },
        });
      }

      return created;
    });

    // Create Razorpay Order via Circuit-Breaker protected REST call
    const rzpOrder = await createRazorpayOrder({
      amountRupees: pendingOrder.totalAmount,
      receipt: pendingOrder.orderNumber,
      notes: {
        orderId: pendingOrder.id,
        orderNumber: pendingOrder.orderNumber,
        customerEmail: pendingOrder.customerEmail,
      },
    });

    await prisma.order.update({
      where: { id: pendingOrder.id },
      data: { razorpayOrderId: rzpOrder.id },
    });

    endMetric(201);
    return NextResponse.json(
      {
        ready: true,
        mode: 'RAZORPAY_LIVE',
        orderId: pendingOrder.id,
        orderNumber: pendingOrder.orderNumber,
        guestAccessToken: pendingOrder.guestAccessToken,
        razorpayKeyId: getRazorpayPublicKey(),
        razorpayOrderId: rzpOrder.id,
        amountPaise: rzpOrder.amount,
        currency: rzpOrder.currency,
      },
      { status: 201, headers: rateCheck.headers }
    );
  } catch (error: any) {
    endMetric(400);
    console.error('Razorpay create-order error:', error);
    return NextResponse.json({ error: error.message || 'Failed to initialize payment' }, { status: 400 });
  }
}
