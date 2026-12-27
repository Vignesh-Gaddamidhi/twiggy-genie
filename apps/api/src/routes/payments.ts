import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { viewCart } from "@twiggy/commerce";
import { API_V1_PREFIX, ERROR_CODES } from "@twiggy/contracts";
import { AppError } from "@twiggy/shared";
import { optionalAuth, requireAuth } from "../plugins/auth";

export type PaymentMethodId =
  | "upi_qr"
  | "phonepe"
  | "gpay"
  | "paytm"
  | "navi"
  | "upi_id"
  | "netbanking"
  | "card"
  | "cod";

interface PaymentSessionRecord {
  sessionId: string;
  userId: string;
  mode: "razorpay" | "direct_upi";
  method: PaymentMethodId;
  amountInr: number;
  amountPaise: number;
  currency: "INR";
  merchantName: string;
  merchantUpiId: string | null;
  txnRef: string;
  upiUri: string | null;
  razorpayOrderId: string | null;
  bankCode: string | null;
  customerUpiId: string | null;
  status: "CREATED" | "VERIFIED" | "FAILED";
  verifiedReference: string | null;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 15 * 60 * 1000;
const paymentSessions = new Map<string, PaymentSessionRecord>();

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [id, rec] of paymentSessions.entries()) {
    if (now > rec.expiresAt + 15 * 60 * 1000) {
      paymentSessions.delete(id);
    }
  }
}

function getMerchantPaymentConfig() {
  const razorpayKeyId = (process.env.RAZORPAY_KEY_ID ?? "").trim();
  const razorpayKeySecret = (process.env.RAZORPAY_KEY_SECRET ?? "").trim();
  const razorpayEnabled = razorpayKeyId.length > 8 && razorpayKeySecret.length > 8;

  const merchantUpiId = (process.env.MERCHANT_UPI_ID ?? "").trim() || null;
  const merchantName = (process.env.MERCHANT_UPI_NAME ?? "Twiggy Genie").trim();
  const merchantPhoneRaw = (process.env.MERCHANT_UPI_PHONE ?? "").replace(/[^0-9]/g, "");
  const merchantPhoneMasked =
    merchantPhoneRaw.length >= 10
      ? `${merchantPhoneRaw.slice(0, 2)}******${merchantPhoneRaw.slice(-2)}`
      : null;

  return {
    razorpayEnabled,
    razorpayKeyId: razorpayEnabled ? razorpayKeyId : null,
    razorpayKeySecret: razorpayEnabled ? razorpayKeySecret : null,
    razorpayWebhookSecret: (process.env.RAZORPAY_WEBHOOK_SECRET ?? "").trim() || null,
    directUpiConfigured: Boolean(merchantUpiId),
    merchantUpiId,
    merchantName,
    merchantPhoneMasked,
  };
}

function buildNpciUpiUri(params: {
  pa: string;
  pn: string;
  amountInr: number;
  txnRef: string;
  note: string;
}): string {
  const qs = new URLSearchParams({
    pa: params.pa,
    pn: params.pn,
    tr: params.txnRef,
    tn: params.note,
    am: params.amountInr.toFixed(2),
    cu: "INR",
  });
  return `upi://pay?${qs.toString()}`;
}

function buildAppDeepLinks(upiUri: string | null) {
  if (!upiUri) {
    return {
      generic: null,
      phonepe: null,
      gpay: null,
      paytm: null,
      navi: null,
    };
  }
  const queryPart = upiUri.startsWith("upi://pay?") ? upiUri.slice("upi://pay?".length) : upiUri;
  return {
    generic: upiUri,
    phonepe: `phonepe://pay?${queryPart}`,
    gpay: `tez://upi/pay?${queryPart}`,
    paytm: `paytmmp://pay?${queryPart}`,
    navi: upiUri,
  };
}

const CreatePaymentSessionSchema = z.object({
  method: z
    .enum(["upi_qr", "phonepe", "gpay", "paytm", "navi", "upi_id", "netbanking", "card", "cod"])
    .default("upi_qr"),
  customerUpiId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/, "Enter a valid UPI ID like name@okaxis")
    .optional(),
  bankCode: z.string().trim().min(2).max(24).optional(),
});

const VerifyPaymentSchema = z.object({
  sessionId: z.string().trim().min(4),
  razorpayOrderId: z.string().trim().min(4).optional(),
  razorpayPaymentId: z.string().trim().min(4).optional(),
  razorpaySignature: z.string().trim().min(16).optional(),
  utr: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{10,22}$/, "Enter a valid 12-digit UPI UTR / Reference number")
    .optional(),
});

async function handleGetPaymentConfig(_request: FastifyRequest, reply: FastifyReply) {
  const cfg = getMerchantPaymentConfig();
  return reply.status(200).send({
    gatewayMode: cfg.razorpayEnabled ? "razorpay" : "direct_upi",
    razorpayEnabled: cfg.razorpayEnabled,
    razorpayKeyId: cfg.razorpayKeyId,
    directUpiConfigured: cfg.directUpiConfigured,
    merchantName: cfg.merchantName,
    merchantUpiId: cfg.merchantUpiId,
    merchantPhoneMasked: cfg.merchantPhoneMasked,
    supportedMethods: [
      { id: "upi_qr", label: "Scan & Pay UPI QR", instant: true },
      { id: "phonepe", label: "PhonePe", instant: true },
      { id: "gpay", label: "Google Pay (GPay)", instant: true },
      { id: "paytm", label: "Paytm UPI", instant: true },
      { id: "navi", label: "Navi UPI", instant: true },
      { id: "upi_id", label: "Enter UPI ID", instant: true },
      { id: "netbanking", label: "Internet Banking", instant: cfg.razorpayEnabled },
      { id: "card", label: "Credit / Debit Card", instant: cfg.razorpayEnabled },
      { id: "cod", label: "Cash on Delivery", instant: true },
    ],
    popularBanks: [
      { code: "SBIN", name: "State Bank of India" },
      { code: "HDFC", name: "HDFC Bank" },
      { code: "ICIC", name: "ICICI Bank" },
      { code: "UTIB", name: "Axis Bank" },
      { code: "KKBK", name: "Kotak Mahindra Bank" },
      { code: "PUNB", name: "Punjab National Bank" },
      { code: "BARB", name: "Bank of Baroda" },
      { code: "CNRB", name: "Canara Bank" },
    ],
  });
}

async function handleCreatePaymentSession(request: FastifyRequest, reply: FastifyReply) {
  pruneExpiredSessions();
  const userId = request.authUser!.userId;
  const input = CreatePaymentSessionSchema.parse(request.body ?? {});

  // Always compute payable amount from the authenticated user's live server-side cart
  const cart = await viewCart(userId);
  if (!cart.items || cart.items.length === 0 || cart.pricing.total <= 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "Your cart is empty. Add at least one dish before starting payment.",
      400,
    );
  }

  const cfg = getMerchantPaymentConfig();
  const amountInr = Number(cart.pricing.total);
  const amountPaise = Math.round(amountInr * 100);
  const nonce = crypto.randomBytes(6).toString("hex").toUpperCase();
  const sessionId = `pay_sess_${nonce}`;
  const txnRef = `TWIGGY${Date.now().toString().slice(-8)}${nonce.slice(0, 4)}`;
  const note = `Twiggy Genie ${cart.restaurant?.name ?? "Order"} (${cart.totalUnits} item${cart.totalUnits === 1 ? "" : "s"})`;

  const upiUri = cfg.merchantUpiId
    ? buildNpciUpiUri({
        pa: cfg.merchantUpiId,
        pn: cfg.merchantName,
        amountInr,
        txnRef,
        note,
      })
    : null;

  let razorpayOrderId: string | null = null;
  let activeMode: "razorpay" | "direct_upi" = "direct_upi";

  if (cfg.razorpayEnabled && cfg.razorpayKeyId && cfg.razorpayKeySecret && input.method !== "cod") {
    const authHeader = Buffer.from(`${cfg.razorpayKeyId}:${cfg.razorpayKeySecret}`).toString("base64");
    const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: "INR",
        receipt: txnRef,
        notes: {
          userId,
          cartId: cart.id,
          restaurant: cart.restaurant?.name ?? "Twiggy Partner",
          method: input.method,
        },
      }),
    });

    if (!rzpRes.ok) {
      const errText = await rzpRes.text().catch(() => "");
      request.log.error({ status: rzpRes.status, errText }, "Razorpay order creation failed");
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        "Payment gateway could not initialize the order. Verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
        502,
      );
    }

    const rzpBody = (await rzpRes.json()) as { id: string };
    razorpayOrderId = rzpBody.id;
    activeMode = "razorpay";
  }

  const now = Date.now();
  const record: PaymentSessionRecord = {
    sessionId,
    userId,
    mode: activeMode,
    method: input.method,
    amountInr,
    amountPaise,
    currency: "INR",
    merchantName: cfg.merchantName,
    merchantUpiId: cfg.merchantUpiId,
    txnRef,
    upiUri,
    razorpayOrderId,
    bankCode: input.bankCode ?? null,
    customerUpiId: input.customerUpiId ?? null,
    status: "CREATED",
    verifiedReference: null,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };

  paymentSessions.set(sessionId, record);

  return reply.status(200).send({
    sessionId: record.sessionId,
    mode: record.mode,
    method: record.method,
    amountInr: record.amountInr,
    amountPaise: record.amountPaise,
    currency: record.currency,
    merchantName: record.merchantName,
    merchantUpiId: record.merchantUpiId,
    txnRef: record.txnRef,
    upiUri: record.upiUri,
    deepLinks: buildAppDeepLinks(record.upiUri),
    razorpay:
      activeMode === "razorpay" && cfg.razorpayKeyId && razorpayOrderId
        ? {
            keyId: cfg.razorpayKeyId,
            orderId: razorpayOrderId,
            amountPaise,
            currency: "INR",
            name: cfg.merchantName,
            description: note,
          }
        : null,
    expiresAt: new Date(record.expiresAt).toISOString(),
  });
}

async function handleVerifyPayment(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.authUser!.userId;
  const input = VerifyPaymentSchema.parse(request.body ?? {});

  const session = paymentSessions.get(input.sessionId);
  if (!session || session.userId !== userId) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "Payment session not found or expired.", 404);
  }
  if (Date.now() > session.expiresAt) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "Payment session expired. Generate a fresh QR / payment session.",
      400,
    );
  }

  const cfg = getMerchantPaymentConfig();

  // Case 1: Cryptographic HMAC-SHA256 verification for Razorpay payments
  if (session.mode === "razorpay" && session.method !== "cod") {
    if (!input.razorpayOrderId || !input.razorpayPaymentId || !input.razorpaySignature) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "Missing Razorpay payment signature fields.",
        400,
      );
    }
    if (input.razorpayOrderId !== session.razorpayOrderId) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Razorpay order ID mismatch.", 400);
    }
    const expectedHex = crypto
      .createHmac("sha256", cfg.razorpayKeySecret ?? "")
      .update(`${input.razorpayOrderId}|${input.razorpayPaymentId}`)
      .digest("hex");

    const actualBuf = Buffer.from(input.razorpaySignature, "utf8");
    const expectedBuf = Buffer.from(expectedHex, "utf8");
    const valid =
      actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);

    if (!valid) {
      session.status = "FAILED";
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        "Payment signature verification failed. Order was not marked paid.",
        403,
      );
    }

    session.status = "VERIFIED";
    session.verifiedReference = input.razorpayPaymentId;

    return reply.status(200).send({
      verified: true,
      verificationType: "razorpay_hmac_sha256",
      sessionId: session.sessionId,
      paymentReference: input.razorpayPaymentId,
      method: session.method,
      amountInr: session.amountInr,
      verifiedAt: new Date().toISOString(),
    });
  }

  // Case 2: Cash on Delivery
  if (session.method === "cod") {
    session.status = "VERIFIED";
    session.verifiedReference = `COD_${session.txnRef}`;
    return reply.status(200).send({
      verified: true,
      verificationType: "cod_confirmed",
      sessionId: session.sessionId,
      paymentReference: session.verifiedReference,
      method: session.method,
      amountInr: session.amountInr,
      verifiedAt: new Date().toISOString(),
    });
  }

  // Case 3: Direct UPI QR / App Deep-Link with 12-digit UTR reference capture
  if (!input.utr) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "Enter the 12-digit UPI UTR / Reference number from PhonePe, GPay, Paytm, or Navi after paying.",
      400,
    );
  }

  session.status = "VERIFIED";
  session.verifiedReference = input.utr;

  return reply.status(200).send({
    verified: true,
    verificationType: "direct_upi_utr",
    sessionId: session.sessionId,
    paymentReference: input.utr,
    method: session.method,
    amountInr: session.amountInr,
    verifiedAt: new Date().toISOString(),
  });
}

async function handleRazorpayWebhook(request: FastifyRequest, reply: FastifyReply) {
  const cfg = getMerchantPaymentConfig();
  if (!cfg.razorpayWebhookSecret) {
    return reply.status(200).send({ received: true, verified: false, reason: "WEBHOOK_SECRET_NOT_SET" });
  }

  const signature = String(request.headers["x-razorpay-signature"] ?? "");
  const rawBody = JSON.stringify(request.body ?? {});
  const expected = crypto
    .createHmac("sha256", cfg.razorpayWebhookSecret)
    .update(rawBody)
    .digest("hex");

  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Invalid Razorpay webhook signature.", 403);
  }

  const payload = request.body as {
    event?: string;
    payload?: { payment?: { entity?: { id?: string; order_id?: string } } };
  };
  const rzpOrderId = payload?.payload?.payment?.entity?.order_id;
  const rzpPaymentId = payload?.payload?.payment?.entity?.id;

  if (payload?.event === "payment.captured" && rzpOrderId && rzpPaymentId) {
    for (const rec of paymentSessions.values()) {
      if (rec.razorpayOrderId === rzpOrderId) {
        rec.status = "VERIFIED";
        rec.verifiedReference = rzpPaymentId;
      }
    }
  }

  return reply.status(200).send({ received: true, verified: true });
}

export async function registerPaymentRoutes(app: FastifyInstance): Promise<void> {
  for (const prefix of ["/api/payments", `${API_V1_PREFIX}/payments`]) {
    app.get(`${prefix}/config`, { preHandler: [optionalAuth] }, handleGetPaymentConfig);
    app.post(`${prefix}/create-session`, { preHandler: [requireAuth] }, handleCreatePaymentSession);
    app.post(`${prefix}/verify`, { preHandler: [requireAuth] }, handleVerifyPayment);
    app.post(`${prefix}/webhook`, handleRazorpayWebhook);
  }
}
