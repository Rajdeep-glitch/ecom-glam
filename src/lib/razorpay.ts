import crypto from 'crypto';
import { getCircuitBreaker } from './externalApi';

/**
 * Production-Ready Razorpay Payment Gateway Service
 * - Zero external SDK bloat (uses native Node fetch + crypto HMAC-SHA256)
 * - Protected by Circuit Breaker (6s timeout, 5-failure trip, 30s cooldown)
 * - Ready to activate automatically once RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET are set
 */

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

const razorpayCircuit = getCircuitBreaker('razorpay-gateway', {
  failureThreshold: 5,
  cooldownPeriodMs: 30000,
  timeoutMs: 6000,
  maxRetries: 1,
});

export function isRazorpayConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

export function getRazorpayPublicKey(): string | null {
  return process.env.RAZORPAY_KEY_ID || null;
}

export interface CreateRazorpayOrderInput {
  amountRupees: number;
  receipt: string;
  notes?: Record<string, string>;
}

export interface RazorpayOrderResponse {
  id: string;
  entity: string;
  amount: number; // in paise
  currency: string;
  receipt: string;
  status: string;
}

export async function createRazorpayOrder(
  input: CreateRazorpayOrderInput
): Promise<RazorpayOrderResponse> {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error('Razorpay API credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.');
  }

  const amountPaise = Math.round(input.amountRupees * 100);
  const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

  return razorpayCircuit.execute(async (signal) => {
    const res = await fetch(`${RAZORPAY_API_BASE}/orders`, {
      method: 'POST',
      signal,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt: input.receipt,
        notes: input.notes || {},
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.description || `Razorpay API error (${res.status})`);
    }
    return data as RazorpayOrderResponse;
  });
}

/**
 * Verifies Razorpay Checkout callback signature using timing-safe HMAC-SHA256 comparison
 */
export function verifyRazorpayPaymentSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): boolean {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) return false;

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${params.razorpayOrderId}|${params.razorpayPaymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(params.razorpaySignature || '');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Verifies Razorpay Server-to-Server Webhook signature
 */
export function verifyRazorpayWebhookSignature(rawBody: string, signatureHeader: string | null): boolean {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret || !signatureHeader) return false;

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(signatureHeader);
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
