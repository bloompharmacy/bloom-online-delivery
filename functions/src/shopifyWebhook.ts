/**
 * ============================================================================
 * shopifyWebhook — Shopify order webhooks → Firestore `orders`
 * ============================================================================
 * Ported 2026-12-09 from the Vercel function `api/shopify-webhook.js`.
 * The documents it writes are the SAME shape as before (see
 * SHOPIFY_CONTRACT.md): doc id = Shopify numeric order id, field
 * `shopifyOrderName` = "#B…", status 'pending', etc. Handover, Delivery and
 * Admin depend on that shape, so do not change buildOrderDocument() lightly.
 *
 * Why it moved: the Vercel version replied 200 BEFORE doing the Firestore
 * work, and the platform froze the function after the reply, so orders were
 * silently dropped (200 in ~17 ms, no outgoing requests, no logs).
 * Here every write is awaited first; 200 is sent only after Firestore has
 * committed. Any unexpected error returns 500 so Shopify retries the webhook
 * (it retries non-2xx responses for up to 48 h). handleCreate is a
 * transaction, so retries and duplicate deliveries never double-count.
 *
 * Topics: orders/create, orders/updated, orders/cancelled.
 * Secret: SHOPIFY_WEBHOOK_SECRET (firebase functions:secrets:set …).
 * Deploy: firebase deploy --only functions:shopifyWebhook
 * URL:    https://europe-west1-bloom-online-delivery.cloudfunctions.net/shopifyWebhook
 * ============================================================================
 */
import {onRequest} from "firebase-functions/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import {FieldValue, Firestore} from "firebase-admin/firestore";
import {createHmac, timingSafeEqual} from "crypto";

const SHOPIFY_WEBHOOK_SECRET = defineSecret("SHOPIFY_WEBHOOK_SECRET");

/* eslint-disable @typescript-eslint/no-explicit-any */
type Payload = Record<string, any>;

/** True when `hmacHeader` is Shopify's base64 HMAC-SHA256 of `raw` with `secret`. */
export function verifyShopifyHmac(raw: Buffer, hmacHeader: string, secret: string): boolean {
  const computed = Buffer.from(createHmac("sha256", secret).update(raw).digest("base64"));
  const received = Buffer.from(hmacHeader);
  return computed.length === received.length && timingSafeEqual(computed, received);
}

/** UTC date "YYYY-MM-DD" — same as the Vercel version (dailyStats doc id). */
function getTodayStr(): string {
  return new Date().toISOString().split("T")[0];
}

export const shopifyWebhook = onRequest(
  {
    region: "europe-west1",
    secrets: [SHOPIFY_WEBHOOK_SECRET],
    invoker: "public", // Shopify calls it without Google credentials; HMAC is the auth.
    timeoutSeconds: 30,
    maxInstances: 10,
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    const topic = String(req.get("x-shopify-topic") || "");
    const hmacHeader = req.get("x-shopify-hmac-sha256");
    const shopDomain = req.get("x-shopify-shop-domain") || "";
    const webhookId = req.get("x-shopify-webhook-id") || "";

    if (!hmacHeader) {
      logger.warn("[shopifyWebhook] missing X-Shopify-Hmac-Sha256", {topic, shopDomain});
      res.status(401).send("Unauthorized");
      return;
    }

    const raw: Buffer | undefined = (req as any).rawBody;
    if (!raw || !verifyShopifyHmac(raw, hmacHeader, SHOPIFY_WEBHOOK_SECRET.value())) {
      logger.warn("[shopifyWebhook] HMAC mismatch", {topic, shopDomain, webhookId});
      res.status(401).send("Unauthorized");
      return;
    }

    let payload: Payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      logger.warn("[shopifyWebhook] bad JSON body", {topic, webhookId});
      res.status(400).send("Bad Request");
      return;
    }

    const orderId = payload?.id != null ? String(payload.id) : "";
    const ctx = {topic, orderId, name: payload?.name || null, webhookId};
    logger.info("[shopifyWebhook] received", ctx);

    if (!orderId && topic.startsWith("orders/")) {
      // A retry can't fix a payload with no order id, so don't ask for one.
      logger.error("[shopifyWebhook] payload has no order id", ctx);
      res.status(400).send("Bad Request");
      return;
    }

    try {
      const db = admin.firestore();
      if (topic === "orders/create") await handleCreate(db, payload);
      else if (topic === "orders/updated") await handleUpdate(db, payload);
      else if (topic === "orders/cancelled") await handleCancel(db, payload);
      else logger.info("[shopifyWebhook] no handler for topic, ignored", ctx);
    } catch (err) {
      logger.error("[shopifyWebhook] processing failed — returning 500 so Shopify retries", {...ctx, err: String(err)});
      res.status(500).send("Processing error");
      return;
    }

    res.status(200).send("OK");
  },
);

// ── Handler: Create ────────────────────────────────────────────────────────

async function handleCreate(db: Firestore, payload: Payload): Promise<void> {
  const orderId = String(payload.id);
  const created = await createOrderWithStats(db, payload);
  if (created) logger.info(`[shopifyWebhook] order created: ${orderId} (${payload.name})`, shippingLog(payload));
  else logger.info(`[shopifyWebhook] duplicate create — order ${orderId} already exists, skipped`);
}

/** Shipping info for the log line (method title + how many shipping lines Shopify sent). No customer data. */
function shippingLog(payload: Payload): Record<string, unknown> {
  return {
    shippingMethod: shippingMethodOf(payload),
    shippingLines: Array.isArray(payload.shipping_lines) ? payload.shipping_lines.length : null,
  };
}

/** Saves a new order doc and counts it in today's dailyStats, once. false = it already existed. */
async function createOrderWithStats(db: Firestore, payload: Payload): Promise<boolean> {
  const orderId = String(payload.id);
  const orderRef = db.collection("orders").doc(orderId);
  const today = getTodayStr();
  const statsRef = db.collection("dailyStats").doc(today);

  const created = await db.runTransaction(async (tx) => {
    const [orderSnap, statsSnap] = await Promise.all([tx.get(orderRef), tx.get(statsRef)]);
    if (orderSnap.exists) return false;

    tx.set(orderRef, buildOrderDocument(payload));
    if (statsSnap.exists) {
      tx.update(statsRef, {
        totalOrders: FieldValue.increment(1),
        pending: FieldValue.increment(1),
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      tx.set(statsRef, {
        date: today,
        totalOrders: 1,
        pending: 1,
        assigned: 0,
        in_transit: 0,
        delivered: 0,
        failed: 0,
        cancelled: 0,
        totalShippingFees: 0,
        avgShippingFee: 0,
        deliverySuccessRate: 0,
        activeAgents: 0,
        firstOrderAt: FieldValue.serverTimestamp(),
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    }
    return true;
  });
  return created;
}

// ── Handler: Update ────────────────────────────────────────────────────────

async function handleUpdate(db: Firestore, payload: Payload): Promise<void> {
  const orderId = String(payload.id);
  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();

  if (!snap.exists) {
    // Shopify often sends orders/updated about a second BEFORE orders/create.
    // Create the order here and count it in dailyStats (the create that follows
    // is then skipped as a duplicate, so it is counted exactly once).
    const created = await createOrderWithStats(db, payload);
    logger.info(`[shopifyWebhook] ${created ? "created missing order" : "order appeared meanwhile, kept"} ${orderId} (${payload.name}) from update webhook`, shippingLog(payload));
    if (created) return;
  }

  const addr = payload.shipping_address || payload.billing_address || {};
  // Only overwrite the shipping method when this payload actually carries one.
  const shipping = shippingMethodOf(payload);
  await orderRef.update({
    ...(shipping ? {shippingMethod: shipping} : {}),
    "customer.phone": payload.customer?.phone || snap.data()?.customer?.phone || "",
    // Edited orders (items removed/added, address or name corrected) must not
    // keep the original total: the driver collects and payout reads this.
    "customer.firstName": payload.customer?.first_name || addr.first_name || snap.data()?.customer?.firstName || "",
    "customer.lastName": payload.customer?.last_name || addr.last_name || snap.data()?.customer?.lastName || "",
    "orderTotal": orderTotalOf(payload) || snap.data()?.orderTotal || "0.00",
    "lineItems": Array.isArray(payload.line_items) ? activeLineItems(payload) : (snap.data()?.lineItems || []),
    "fulfillmentStatus": payload.fulfillment_status || null,
    "shippingAddress.city": addr.city || snap.data()?.shippingAddress?.city || "",
    "shippingAddress.province": addr.province || null,
    "shippingAddress.address1": addr.address1 || "",
    "shippingAddress.address2": addr.address2 || null,
    "shippingAddress.phone": addr.phone || null,
    "note": payload.note || null,
    "financialStatus": payload.financial_status || null,
    "paymentGatewayNames": Array.isArray(payload.payment_gateway_names) ? payload.payment_gateway_names : [],
    "tags": payload.tags || "",
    "updatedAt": FieldValue.serverTimestamp(),
  });
  logger.info(`[shopifyWebhook] order updated: ${orderId}`, shippingLog(payload));
}

// ── Handler: Cancel ────────────────────────────────────────────────────────

async function handleCancel(db: Firestore, payload: Payload): Promise<void> {
  const orderId = String(payload.id);
  const orderRef = db.collection("orders").doc(orderId);
  const statsRef = db.collection("dailyStats").doc(getTodayStr());

  const outcome = await db.runTransaction(async (tx) => {
    const [snap, statsSnap] = await Promise.all([tx.get(orderRef), tx.get(statsRef)]);
    if (!snap.exists) return "missing";
    const currentStatus = snap.data()?.status;
    if (currentStatus === "delivered") return "delivered";
    if (currentStatus === "cancelled") return "already";

    tx.update(orderRef, {status: "cancelled", updatedAt: FieldValue.serverTimestamp()});
    if (statsSnap.exists && currentStatus) {
      tx.update(statsRef, {
        [currentStatus]: FieldValue.increment(-1),
        cancelled: FieldValue.increment(1),
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    }
    return "cancelled";
  });

  if (outcome === "delivered") logger.warn(`[shopifyWebhook] order ${orderId} cancelled in Shopify but already delivered — not changing`);
  else logger.info(`[shopifyWebhook] cancel ${orderId}: ${outcome}`);
}

// ── Document builder (unchanged shape from the Vercel version) ─────────────

/** Shopify shipping method title (e.g. "Bloom Express", "Super Saver"), or null. Display only. */
export function shippingMethodOf(payload: Payload): string | null {
  const line = Array.isArray(payload.shipping_lines) ? payload.shipping_lines[0] : null;
  const title = String(line?.title || line?.code || "").trim();
  return title ? title.slice(0, 100) : null;
}

/**
 * Order total after Shopify order edits (items removed/added, discounts):
 * current_total_price reflects edits, total_price is the ORIGINAL total.
 * Falls back to total_price for payloads without the current_* fields.
 */
export function orderTotalOf(payload: Payload): string | null {
  const cur = payload.current_total_price;
  if (cur !== undefined && cur !== null && String(cur).trim() !== "") return String(cur);
  const orig = payload.total_price;
  return orig !== undefined && orig !== null && String(orig).trim() !== "" ? String(orig) : null;
}

/**
 * Line items still on the order. An order edit keeps a removed item in
 * line_items with current_quantity 0, so: drop lines whose current_quantity is
 * 0 and use current_quantity as the quantity. (fulfillable_quantity is NOT
 * used: it drops to 0 once an item is fulfilled, which is not a removal.)
 * Payloads without current_quantity keep every line with its quantity.
 */
export function activeLineItems(payload: Payload): Array<Record<string, unknown>> {
  const items: Payload[] = Array.isArray(payload.line_items) ? payload.line_items : [];
  return items
    .map((item) => {
      const hasCur = item.current_quantity !== undefined && item.current_quantity !== null;
      return {item, qty: hasCur ? Number(item.current_quantity) : item.quantity};
    })
    .filter(({qty}) => !(typeof qty === "number" && qty <= 0))
    .map(({item, qty}) => ({
      title: item.title,
      quantity: qty,
      price: item.price,
      sku: item.sku || null,
    }));
}

export function buildOrderDocument(payload: Payload): Record<string, unknown> {
  const addr = payload.shipping_address || payload.billing_address || {};
  return {
    shopifyOrderId: String(payload.id),
    shopifyOrderName: payload.name,
    shopifyCreatedAt: new Date(payload.created_at),

    customer: {
      firstName: payload.customer?.first_name || addr.first_name || "",
      lastName: payload.customer?.last_name || addr.last_name || "",
      phone: payload.customer?.phone || addr.phone || "",
      email: payload.customer?.email || payload.email || null,
    },

    shippingAddress: {
      address1: addr.address1 || "",
      address2: addr.address2 || null,
      city: addr.city || "",
      province: addr.province || null,
      zip: addr.zip || null,
      country: addr.country || "Egypt",
      phone: addr.phone || null,
    },

    lineItems: activeLineItems(payload),

    orderTotal: orderTotalOf(payload) || "0.00",
    currency: payload.currency || "EGP",
    financialStatus: payload.financial_status || null,
    // e.g. ["Cash on Delivery (COD)"], ["valU"] — the driver app derives
    // cash / card-on-delivery / bank points / paid from this + tags.
    paymentGatewayNames: Array.isArray(payload.payment_gateway_names) ? payload.payment_gateway_names : [],
    fulfillmentStatus: payload.fulfillment_status || null,
    // Shown to drivers as a priority badge (Express vs Super Saver). Display only.
    shippingMethod: shippingMethodOf(payload),
    tags: payload.tags || "",
    note: payload.note || null,

    status: "pending",
    assignedAgentId: null,
    assignedAgentName: null,
    assignedAt: null,

    fromArea: null,
    toArea: null,
    shippingFee: null,
    feeAssignedBy: null,
    feeAssignedAt: null,

    batchId: null,

    source: "shopify_webhook",
    webhookReceivedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),

    deliveredAt: null,
    failedAt: null,
    failureReason: null,
    deliveryPhotoUrl: null,
  };
}
