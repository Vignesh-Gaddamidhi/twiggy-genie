'use client';

import React, { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import {
  Building2,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Landmark,
  Lock,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wallet,
} from "lucide-react";
import { formatInr } from "../../design-system";
import {
  paymentsApi,
  type PaymentConfigResponse,
  type PaymentMethodId,
  type PaymentSessionResponse,
  type PaymentVerifyResponse,
} from "../../lib/api";
import { cn } from "../../lib/utils";
import { useAuth } from "../auth/AuthProvider";
import { useCart } from "../commerce/CartProvider";

interface RazorpayHandlerResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface RazorpayOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  prefill?: {
    name?: string;
    email?: string;
  };
  theme?: { color?: string };
  handler: (response: RazorpayHandlerResponse) => void;
  modal?: { ondismiss?: () => void };
}

interface RazorpayWindow extends Window {
  Razorpay?: new (options: RazorpayOptions) => { open: () => void };
}

function loadRazorpayCheckoutScript(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if ((window as RazorpayWindow).Razorpay) return Promise.resolve(true);

  return new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://checkout.razorpay.com/v1/checkout.js"]',
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(true), { once: true });
      existing.addEventListener("error", () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

type PaymentTab = "upi_qr" | "upi_apps" | "netbanking" | "card" | "cod";

const UPI_APPS: ReadonlyArray<{
  id: Extract<PaymentMethodId, "phonepe" | "gpay" | "paytm" | "navi">;
  name: string;
  subtitle: string;
  accent: string;
}> = [
  { id: "phonepe", name: "PhonePe", subtitle: "Instant UPI intent", accent: "border-purple-200 bg-purple-50 text-purple-900 hover:border-purple-400" },
  { id: "gpay", name: "Google Pay", subtitle: "GPay UPI", accent: "border-blue-200 bg-blue-50 text-blue-900 hover:border-blue-400" },
  { id: "paytm", name: "Paytm", subtitle: "Paytm UPI", accent: "border-sky-200 bg-sky-50 text-sky-900 hover:border-sky-400" },
  { id: "navi", name: "Navi UPI", subtitle: "Navi Pay / UPI", accent: "border-emerald-200 bg-emerald-50 text-emerald-900 hover:border-emerald-400" },
];

export function RealtimePaymentPanel() {
  const { user } = useAuth();
  const { cart, totalUnits } = useCart();

  const [config, setConfig] = useState<PaymentConfigResponse | null>(null);
  const [activeTab, setActiveTab] = useState<PaymentTab>("upi_qr");
  const [selectedBank, setSelectedBank] = useState("SBIN");
  const [customerUpiId, setCustomerUpiId] = useState("");
  const [utrInput, setUtrInput] = useState("");

  const [session, setSession] = useState<PaymentSessionResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [verifiedReceipt, setVerifiedReceipt] = useState<PaymentVerifyResponse | null>(null);
  const [copiedUpi, setCopiedUpi] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const payableTotal = cart?.pricing?.total ?? 0;

  useEffect(() => {
    void paymentsApi
      .getConfig()
      .then((cfg) => setConfig(cfg))
      .catch(() => undefined);
  }, []);

  // Reset verified session if cart total changes
  useEffect(() => {
    setSession(null);
    setQrDataUrl(null);
    setVerifiedReceipt(null);
  }, [payableTotal]);

  const generateQrForUri = useCallback(async (upiUri: string | null) => {
    if (!upiUri) {
      setQrDataUrl(null);
      return;
    }
    try {
      const url = await QRCode.toDataURL(upiUri, {
        width: 240,
        margin: 2,
        color: { dark: "#0F172A", light: "#FFFFFF" },
      });
      setQrDataUrl(url);
    } catch {
      setQrDataUrl(null);
    }
  }, []);

  const startPaymentSession = useCallback(
    async (method: PaymentMethodId, openDeepLink = false) => {
      setBusy(true);
      setError(null);
      try {
        const created = await paymentsApi.createSession({
          method,
          customerUpiId: method === "upi_id" && customerUpiId.trim() ? customerUpiId.trim() : undefined,
          bankCode: method === "netbanking" ? selectedBank : undefined,
        });
        setSession(created);
        await generateQrForUri(created.upiUri);

        // If Razorpay real-time gateway is configured, launch official Razorpay Checkout
        if (created.mode === "razorpay" && created.razorpay && method !== "cod") {
          const loaded = await loadRazorpayCheckoutScript();
          const RzpCtor = (window as RazorpayWindow).Razorpay;
          if (!loaded || !RzpCtor) {
            throw new Error("Could not load Razorpay Checkout script. Check your internet connection.");
          }

          const rzp = new RzpCtor({
            key: created.razorpay.keyId,
            amount: created.razorpay.amountPaise,
            currency: created.razorpay.currency,
            name: created.razorpay.name,
            description: created.razorpay.description,
            order_id: created.razorpay.orderId,
            prefill: {
              name: user?.name ?? undefined,
              email: user?.email ?? undefined,
            },
            theme: { color: "#14532D" },
            handler: (resp) => {
              setBusy(true);
              void paymentsApi
                .verify({
                  sessionId: created.sessionId,
                  razorpayOrderId: resp.razorpay_order_id,
                  razorpayPaymentId: resp.razorpay_payment_id,
                  razorpaySignature: resp.razorpay_signature,
                })
                .then((receipt) => {
                  setVerifiedReceipt(receipt);
                  setError(null);
                })
                .catch((err) => {
                  setError(err instanceof Error ? err.message : "Payment verification failed.");
                })
                .finally(() => setBusy(false));
            },
            modal: {
              ondismiss: () => setBusy(false),
            },
          });
          rzp.open();
          return;
        }

        // If Cash on Delivery, confirm immediately
        if (method === "cod") {
          const receipt = await paymentsApi.verify({ sessionId: created.sessionId });
          setVerifiedReceipt(receipt);
          return;
        }

        // Direct UPI mobile app launch
        if (openDeepLink) {
          const targetLink =
            method === "phonepe"
              ? created.deepLinks.phonepe
              : method === "gpay"
                ? created.deepLinks.gpay
                : method === "paytm"
                  ? created.deepLinks.paytm
                  : method === "navi"
                    ? created.deepLinks.navi
                    : created.deepLinks.generic;

          if (targetLink && typeof window !== "undefined") {
            window.location.href = targetLink;
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not start payment session.");
      } finally {
        setBusy(false);
      }
    },
    [customerUpiId, selectedBank, generateQrForUri, user],
  );

  // Auto-generate dynamic UPI QR when opening UPI QR tab with a configured UPI ID
  useEffect(() => {
    if (
      activeTab === "upi_qr" &&
      user &&
      totalUnits > 0 &&
      config?.directUpiConfigured &&
      !config.razorpayEnabled &&
      !session &&
      !busy
    ) {
      void startPaymentSession("upi_qr", false);
    }
  }, [activeTab, user, totalUnits, config, session, busy, startPaymentSession]);

  const handleVerifyUtr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) {
      setError("Generate the UPI QR or launch a UPI app first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const receipt = await paymentsApi.verify({
        sessionId: session.sessionId,
        utr: utrInput.trim(),
      });
      setVerifiedReceipt(receipt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify UTR reference.");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUpi = async () => {
    const upi = session?.merchantUpiId ?? config?.merchantUpiId;
    if (!upi || typeof navigator === "undefined") return;
    await navigator.clipboard.writeText(upi).catch(() => undefined);
    setCopiedUpi(true);
    setTimeout(() => setCopiedUpi(false), 1800);
  };

  if (!user || totalUnits === 0 || payableTotal <= 0) {
    return null;
  }

  const isRazorpayActive = Boolean(config?.razorpayEnabled);

  return (
    <section
      aria-label="Real-Time UPI, QR and NetBanking Payment"
      className="mt-6 rounded-twiggy-xl border border-slate-200 bg-white p-5 shadow-card sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-twiggy-mint px-3 py-1 text-[11px] font-bold text-twiggy-forest">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {isRazorpayActive
              ? "Razorpay Real-Time Gateway Active (Auto-Verified)"
              : "Direct UPI QR & Instant App Pay"}
          </span>
          <h2 className="mt-2 text-lg font-bold text-twiggy-charcoal">
            Real-Time Payment (UPI, QR & Internet Banking)
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Pay the server-verified order total of{" "}
            <strong className="font-mono text-twiggy-charcoal tabular-nums">
              {formatInr(payableTotal)}
            </strong>{" "}
            using PhonePe, Google Pay, Paytm, Navi, Dynamic UPI QR, or Internet Banking.
          </p>
        </div>

        <div className="rounded-twiggy-md border border-slate-200 bg-twiggy-cream px-4 py-2.5 text-right tabular-nums">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Amount Payable
          </p>
          <p className="font-mono text-lg font-extrabold text-twiggy-forest">
            {formatInr(payableTotal)}
          </p>
        </div>
      </div>

      {/* Verified Payment Receipt Banner */}
      {verifiedReceipt && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-twiggy-md border border-emerald-200 bg-twiggy-mint/50 p-4 text-xs text-twiggy-forest">
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-twiggy-fresh" />
            <div>
              <p className="font-bold">
                Payment Recorded ({verifiedReceipt.method.toUpperCase()})
              </p>
              <p className="mt-0.5 text-[11px] text-slate-700">
                Reference:{" "}
                <span className="font-mono font-bold text-twiggy-charcoal">
                  {verifiedReceipt.paymentReference}
                </span>{" "}
                ? Amount: {formatInr(verifiedReceipt.amountInr)} ? Mode:{" "}
                {verifiedReceipt.verificationType}
              </p>
            </div>
          </div>
          <span className="rounded-full bg-twiggy-forest px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-white">
            Ready to Confirm Order
          </span>
        </div>
      )}

      {error && (
        <div className="mt-4 rounded-twiggy-sm border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800">
          {error}
        </div>
      )}

      {/* Payment Method Tabs */}
      <div className="mt-4 flex flex-wrap gap-2">
        {(
          [
            { id: "upi_qr", label: "UPI QR Code", icon: QrCode },
            { id: "upi_apps", label: "PhonePe / GPay / Paytm / Navi", icon: Smartphone },
            { id: "netbanking", label: "Internet Banking", icon: Landmark },
            { id: "card", label: "Cards & Wallets", icon: CreditCard },
            { id: "cod", label: "Cash on Delivery", icon: Wallet },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setError(null);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-twiggy-sm border px-3.5 py-2 text-xs font-bold transition-colors",
                active
                  ? "border-twiggy-forest bg-twiggy-forest text-white shadow-surface"
                  : "border-slate-200 bg-twiggy-cream text-slate-700 hover:border-twiggy-forest/40 hover:bg-twiggy-mint/40",
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: DYNAMIC UPI QR CODE */}
      {activeTab === "upi_qr" && (
        <div className="mt-5 grid gap-5 lg:grid-cols-12">
          <div className="flex flex-col items-center justify-center rounded-twiggy-lg border border-slate-200 bg-twiggy-cream/60 p-5 lg:col-span-5">
            {qrDataUrl ? (
              <>
                <div className="rounded-twiggy-md border border-slate-200 bg-white p-3 shadow-surface">
                  <img
                    src={qrDataUrl}
                    alt="Scan UPI QR code with PhonePe, Google Pay, Paytm, or Navi"
                    className="h-52 w-52"
                  />
                </div>
                <p className="mt-3 text-center text-xs font-bold text-twiggy-charcoal">
                  Scan with PhonePe, GPay, Paytm, Navi or BHIM
                </p>
                {session?.merchantUpiId && (
                  <button
                    type="button"
                    onClick={() => void handleCopyUpi()}
                    className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 font-mono text-[11px] font-semibold text-slate-700 hover:border-twiggy-forest"
                  >
                    <Copy className="h-3 w-3 text-twiggy-forest" />
                    {copiedUpi ? "UPI ID Copied" : session.merchantUpiId}
                  </button>
                )}
              </>
            ) : (
              <div className="py-6 text-center">
                <QrCode className="mx-auto h-10 w-10 text-slate-400" />
                <p className="mt-2 text-xs font-semibold text-twiggy-charcoal">
                  {config?.directUpiConfigured || isRazorpayActive
                    ? "Generate your live QR code for this order"
                    : "Merchant UPI ID not configured yet"}
                </p>
                <p className="mt-1 max-w-xs text-[11px] text-slate-500">
                  {config?.directUpiConfigured || isRazorpayActive
                    ? "QR locks the exact INR total and order reference."
                    : "Set MERCHANT_UPI_ID (or RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) in .env and Render to enable live QR."}
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void startPaymentSession("upi_qr", false)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-twiggy-sm bg-twiggy-forest px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-forest-hover disabled:opacity-60"
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
                  {isRazorpayActive ? "Open Razorpay UPI QR" : "Generate Live UPI QR"}
                </button>
              </div>
            )}
          </div>

          <div className="space-y-4 lg:col-span-7">
            <div className="rounded-twiggy-md border border-slate-200 bg-white p-4">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                How to Pay via QR
              </h3>
              <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-xs text-slate-700">
                <li>
                  Open <strong>PhonePe, Google Pay, Paytm, or Navi</strong> and scan the QR code.
                </li>
                <li>
                  Confirm payee <strong>{config?.merchantName ?? "Twiggy Genie"}</strong> and exact
                  amount <strong className="tabular-nums">{formatInr(payableTotal)}</strong>.
                </li>
                <li>
                  {isRazorpayActive
                    ? "Razorpay verifies your payment in real time via HMAC-SHA256."
                    : "Enter the 12-digit UPI UTR / Reference ID below to verify, then click Approve & Place Order."}
                </li>
              </ol>
            </div>

            {!isRazorpayActive && (
              <form
                onSubmit={(e) => void handleVerifyUtr(e)}
                className="rounded-twiggy-md border border-slate-200 bg-twiggy-cream/50 p-4"
              >
                <label
                  htmlFor="twiggy-utr-input"
                  className="block text-xs font-bold text-twiggy-charcoal"
                >
                  12-Digit UPI UTR / Transaction Reference Number
                </label>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                  <input
                    id="twiggy-utr-input"
                    type="text"
                    value={utrInput}
                    onChange={(e) => setUtrInput(e.target.value)}
                    placeholder="e.g. 636148291045"
                    className="flex-1 rounded-twiggy-sm border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-twiggy-charcoal focus:border-twiggy-forest focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !session || utrInput.trim().length < 10}
                    className="rounded-twiggy-sm bg-twiggy-orange px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-orange-hover disabled:opacity-50"
                  >
                    Verify UPI Payment
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: UPI APPS (PHONEPE, GPAY, PAYTM, NAVI) + UPI ID */}
      {activeTab === "upi_apps" && (
        <div className="mt-5 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {UPI_APPS.map((app) => (
              <button
                key={app.id}
                type="button"
                disabled={busy}
                onClick={() => void startPaymentSession(app.id, true)}
                className={cn(
                  "flex items-center justify-between rounded-twiggy-md border p-3.5 text-left transition-all disabled:opacity-60",
                  app.accent,
                )}
              >
                <div>
                  <p className="text-sm font-bold">{app.name}</p>
                  <p className="text-[11px] opacity-80">{app.subtitle}</p>
                </div>
                <ExternalLink className="h-4 w-4 shrink-0" aria-hidden="true" />
              </button>
            ))}
          </div>

          <div className="rounded-twiggy-md border border-slate-200 bg-twiggy-cream/50 p-4">
            <label
              htmlFor="twiggy-customer-upi"
              className="block text-xs font-bold text-twiggy-charcoal"
            >
              Or Pay via Your UPI ID (VPA)
            </label>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <input
                id="twiggy-customer-upi"
                type="text"
                value={customerUpiId}
                onChange={(e) => setCustomerUpiId(e.target.value)}
                placeholder="yourname@okaxis, 9876543210@ybl, name@paytm, name@naviaxis"
                className="flex-1 rounded-twiggy-sm border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-twiggy-charcoal focus:border-twiggy-forest focus:outline-none"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void startPaymentSession("upi_id", true)}
                className="rounded-twiggy-sm bg-twiggy-forest px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-forest-hover disabled:opacity-60"
              >
                Pay {formatInr(payableTotal)}
              </button>
            </div>
          </div>

          {!isRazorpayActive && session && (
            <form
              onSubmit={(e) => void handleVerifyUtr(e)}
              className="rounded-twiggy-md border border-slate-200 bg-white p-4"
            >
              <label
                htmlFor="twiggy-app-utr"
                className="block text-xs font-bold text-twiggy-charcoal"
              >
                Completed payment in your UPI app? Enter 12-digit UTR to confirm:
              </label>
              <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                <input
                  id="twiggy-app-utr"
                  type="text"
                  value={utrInput}
                  onChange={(e) => setUtrInput(e.target.value)}
                  placeholder="12-digit UTR from PhonePe / GPay / Paytm / Navi"
                  className="flex-1 rounded-twiggy-sm border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-twiggy-charcoal focus:border-twiggy-forest focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={busy || utrInput.trim().length < 10}
                  className="rounded-twiggy-sm bg-twiggy-orange px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-orange-hover disabled:opacity-50"
                >
                  Confirm UTR
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* TAB 3: INTERNET BANKING */}
      {activeTab === "netbanking" && (
        <div className="mt-5 space-y-4">
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {(config?.popularBanks ?? [
              { code: "SBIN", name: "State Bank of India" },
              { code: "HDFC", name: "HDFC Bank" },
              { code: "ICIC", name: "ICICI Bank" },
              { code: "UTIB", name: "Axis Bank" },
            ]).map((bank) => (
              <button
                key={bank.code}
                type="button"
                onClick={() => setSelectedBank(bank.code)}
                className={cn(
                  "flex items-center gap-2 rounded-twiggy-sm border px-3 py-2.5 text-left text-xs font-semibold transition-colors",
                  selectedBank === bank.code
                    ? "border-twiggy-forest bg-twiggy-mint text-twiggy-forest"
                    : "border-slate-200 bg-twiggy-cream/60 text-slate-700 hover:bg-twiggy-cream",
                )}
              >
                <Building2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{bank.name}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-twiggy-md border border-slate-200 bg-twiggy-cream/50 p-4">
            <p className="text-xs text-slate-600">
              {isRazorpayActive
                ? "Opens your bank's secure NetBanking portal via Razorpay with instant settlement verification."
                : "Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env / Render to activate live 50+ bank NetBanking redirects."}
            </p>
            <button
              type="button"
              disabled={busy || !isRazorpayActive}
              onClick={() => void startPaymentSession("netbanking", false)}
              className="inline-flex items-center gap-1.5 rounded-twiggy-sm bg-twiggy-forest px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-forest-hover disabled:opacity-50"
            >
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              Pay {formatInr(payableTotal)} via NetBanking
            </button>
          </div>
        </div>
      )}

      {/* TAB 4: CREDIT / DEBIT CARDS & WALLETS */}
      {activeTab === "card" && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-twiggy-md border border-slate-200 bg-twiggy-cream/50 p-4">
          <div className="text-xs text-slate-700">
            <p className="font-bold text-twiggy-charcoal">
              Visa, Mastercard, RuPay, Amex & Wallets (via Razorpay)
            </p>
            <p className="mt-0.5 text-slate-600">
              {isRazorpayActive
                ? "PCI-DSS compliant card tokenization handled directly by Razorpay Checkout."
                : "Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env / Render to enable live Card & Wallet checkout."}
            </p>
          </div>
          <button
            type="button"
            disabled={busy || !isRazorpayActive}
            onClick={() => void startPaymentSession("card", false)}
            className="inline-flex items-center gap-1.5 rounded-twiggy-sm bg-twiggy-forest px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-forest-hover disabled:opacity-50"
          >
            <CreditCard className="h-3.5 w-3.5" aria-hidden="true" />
            Pay {formatInr(payableTotal)} with Card
          </button>
        </div>
      )}

      {/* TAB 5: CASH ON DELIVERY */}
      {activeTab === "cod" && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-twiggy-md border border-slate-200 bg-twiggy-cream/50 p-4">
          <div className="text-xs text-slate-700">
            <p className="font-bold text-twiggy-charcoal">Pay Cash or UPI on Delivery</p>
            <p className="mt-0.5 text-slate-600">
              Pay {formatInr(payableTotal)} directly to the delivery partner when your meal arrives.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void startPaymentSession("cod", false)}
            className="rounded-twiggy-sm bg-twiggy-forest px-4 py-2 text-xs font-bold text-white hover:bg-twiggy-forest-hover disabled:opacity-60"
          >
            Select Cash on Delivery
          </button>
        </div>
      )}
    </section>
  );
}
