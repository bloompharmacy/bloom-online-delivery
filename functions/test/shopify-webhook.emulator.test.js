/**
 * Emulator test for shopifyWebhook (Shopify order webhooks → Firestore `orders`).
 *   cd functions && npm run build
 *   printf 'SHOPIFY_WEBHOOK_SECRET=emulator-shopify-secret\n' >> functions/.secret.local   # once
 *   firebase emulators:exec --project demo-bloom-online --only firestore,functions "node functions/test/shopify-webhook.emulator.test.js"
 * Uses a demo-* project id so it can never reach the real Firebase project.
 */
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const admin = require("firebase-admin");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-bloom-online";
admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();
const URL = `http://127.0.0.1:5001/${PROJECT}/europe-west1/shopifyWebhook`;

function secretFromFile() {
  try {
    const line = fs.readFileSync(path.join(__dirname, "..", ".secret.local"), "utf8")
      .split(/\r?\n/).find((l) => l.startsWith("SHOPIFY_WEBHOOK_SECRET="));
    return line ? line.slice("SHOPIFY_WEBHOOK_SECRET=".length).trim() : null;
  } catch { return null; }
}
const SECRET = secretFromFile() || "emulator-shopify-secret";

let fails = 0, n = 0;
const ok = (c, m) => { n++; console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

async function post(topic, payload, {secret = SECRET, hmac, raw} = {}) {
  const body = raw != null ? raw : JSON.stringify(payload);
  const sig = hmac !== undefined ? hmac : crypto.createHmac("sha256", secret).update(Buffer.from(body)).digest("base64");
  const headers = {"content-type": "application/json", "x-shopify-topic": topic, "x-shopify-shop-domain": "test.myshopify.com"};
  if (sig !== null) headers["x-shopify-hmac-sha256"] = sig;
  const r = await fetch(URL, {method: "POST", headers, body});
  return r.status;
}

const today = () => new Date().toISOString().split("T")[0];
const order = (id, name, extra = {}) => ({
  id, name, created_at: "2026-12-09T04:41:00+02:00", email: "c@example.com",
  customer: {first_name: "Mona", last_name: "Ali", phone: "+201001112222"},
  shipping_address: {address1: "12 Street 9, Maadi", address2: "Floor 3", city: "Cairo", province: "Cairo", country: "Egypt", phone: "01001112222", first_name: "Mona", last_name: "Ali"},
  line_items: [{title: "Panadol", quantity: 2, price: "45.00", sku: "PAN1"}],
  total_price: "90.00", currency: "EGP", financial_status: "pending", fulfillment_status: null, tags: "", note: null,
  payment_gateway_names: ["Cash on Delivery (COD)"],
  ...extra,
});

async function waitWarm() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(URL, {method: "GET"}); if (r.status === 405) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("shopifyWebhook did not come up");
}

(async () => {
  await waitWarm();
  await db.doc("orders/1000000000001").set({shopifyOrderName: "#B999", status: "delivered", customer: {phone: "x"}});
  const keep = JSON.stringify((await db.doc("orders/1000000000001").get()).data());

  // ---- auth / method ----
  ok((await fetch(URL)).status === 405, "GET → 405");
  ok(await post("orders/create", order(7000000000001, "#B260163491"), {hmac: null}) === 401, "missing HMAC → 401");
  ok(await post("orders/create", order(7000000000001, "#B260163491"), {secret: "wrong"}) === 401, "wrong secret → 401");
  ok(!(await db.doc("orders/7000000000001").get()).exists, "rejected webhook wrote nothing");
  ok(await post("orders/create", null, {raw: "{not json"}) === 400, "bad JSON (valid HMAC) → 400");

  // ---- create: written BEFORE 200 ----
  const statsBefore = (await db.doc(`dailyStats/${today()}`).get()).data() || {totalOrders: 0, pending: 0};
  ok(await post("orders/create", order(7000000000001, "#B260163491")) === 200, "orders/create → 200");
  const d = (await db.doc("orders/7000000000001").get()).data();
  ok(!!d, "order doc exists immediately after the 200 (no fire-and-forget)");
  ok(d && d.shopifyOrderId === "7000000000001" && d.shopifyOrderName === "#B260163491", "doc id + shopifyOrderName contract");
  ok(d && d.status === "pending" && d.source === "shopify_webhook" && d.assignedAgentId === null && d.batchId === null, "status pending, source, unassigned");
  ok(d && d.customer.firstName === "Mona" && d.customer.phone === "+201001112222" && d.customer.email === "c@example.com", "customer mapped");
  ok(d && d.shippingAddress.address1 === "12 Street 9, Maadi" && d.shippingAddress.city === "Cairo" && d.shippingAddress.country === "Egypt", "shipping address mapped");
  ok(d && d.lineItems.length === 1 && d.lineItems[0].sku === "PAN1" && d.orderTotal === "90.00" && d.currency === "EGP", "line items + total");
  ok(d && JSON.stringify(d.paymentGatewayNames) === JSON.stringify(["Cash on Delivery (COD)"]), "paymentGatewayNames saved on create");
  ok(d && d.shopifyCreatedAt && typeof d.shopifyCreatedAt.toDate === "function" && d.createdAt && d.webhookReceivedAt, "timestamps written");
  let s = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(s && s.totalOrders === statsBefore.totalOrders + 1 && s.pending === statsBefore.pending + 1, "dailyStats +1 total, +1 pending");

  // ---- duplicate create (Shopify retry / two endpoints) ----
  ok(await post("orders/create", order(7000000000001, "#B260163491")) === 200, "duplicate create → 200");
  s = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(s.totalOrders === statsBefore.totalOrders + 1, "duplicate create does not double-count dailyStats");
  const parallel = await Promise.all([1, 2, 3].map(() => post("orders/create", order(7000000000002, "#B260163492"))));
  ok(parallel.every((x) => x === 200), "3 parallel creates of one order → all 200");
  s = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(s.totalOrders === statsBefore.totalOrders + 2, "parallel duplicates counted once (transaction)");

  // ---- update ----
  ok(await post("orders/updated", order(7000000000001, "#B260163491", {note: "Ring twice", financial_status: "paid", tags: "vip", shipping_address: {address1: "New 5 Road 9", phone: "0100"}})) === 200, "orders/updated → 200");
  const u = (await db.doc("orders/7000000000001").get()).data();
  ok(u.note === "Ring twice" && u.financialStatus === "paid" && u.tags === "vip" && u.shippingAddress.address1 === "New 5 Road 9", "update fields applied");
  ok(JSON.stringify(u.paymentGatewayNames) === JSON.stringify(["Cash on Delivery (COD)"]), "paymentGatewayNames kept on update");
  ok(await post("orders/updated", order(7000000000002, "#B260163492", {payment_gateway_names: ["valU"]})) === 200 &&
     JSON.stringify((await db.doc("orders/7000000000002").get()).data().paymentGatewayNames) === JSON.stringify(["valU"]), "update refreshes paymentGatewayNames (fills older orders)");
  ok(u.status === "pending" && u.shippingAddress.city === "Cairo", "update leaves status + other address fields");
  ok(await post("orders/updated", order(7000000000002, "#B260163492", {total_price: "199.50", fulfillment_status: "fulfilled",
    line_items: [{title: "Only item left", quantity: 1, price: "199.50", sku: "SKU9"}], customer: {first_name: "Mona", last_name: "Edited", phone: "0111"}})) === 200, "edited order → 200");
  const e2 = (await db.doc("orders/7000000000002").get()).data();
  ok(e2.orderTotal === "199.50" && e2.fulfillmentStatus === "fulfilled" && e2.lineItems.length === 1 && e2.lineItems[0].sku === "SKU9" &&
     e2.customer.firstName === "Mona" && e2.customer.lastName === "Edited" && e2.status === "pending", "update refreshes total, items, fulfillment + name (status untouched)");
  // Shopify order edit (PR 31, e.g. #260163620: 780 EGP / 2 items → 510 EGP / 1 item):
  // total_price stays the ORIGINAL total, current_total_price is the edited one,
  // and the removed line stays in line_items with current_quantity 0.
  const edited = {total_price: "780.00", current_total_price: "510.00", fulfillment_status: null,
    line_items: [{title: "Kept", quantity: 1, current_quantity: 1, fulfillable_quantity: 1, price: "510.00", sku: "K1"},
                 {title: "Removed", quantity: 1, current_quantity: 0, fulfillable_quantity: 0, price: "270.00", sku: "R1"}]};
  ok(await post("orders/create", order(7000000000020, "#B260163620", {total_price: "780.00", current_total_price: "780.00",
    line_items: [{title: "Kept", quantity: 1, current_quantity: 1, price: "510.00", sku: "K1"}, {title: "Removed", quantity: 1, current_quantity: 1, price: "270.00", sku: "R1"}]})) === 200, "order to be edited → 200");
  let o20 = (await db.doc("orders/7000000000020").get()).data();
  ok(o20.orderTotal === "780.00" && o20.lineItems.length === 2, "before the edit: 780.00, 2 items");
  ok(await post("orders/updated", order(7000000000020, "#B260163620", edited)) === 200, "orders/updated after a Shopify order edit → 200");
  o20 = (await db.doc("orders/7000000000020").get()).data();
  ok(o20.orderTotal === "510.00", "edited order: total = current_total_price (510.00), not the original 780.00 — got " + o20.orderTotal);
  ok(o20.lineItems.length === 1 && o20.lineItems[0].sku === "K1" && o20.lineItems[0].quantity === 1, "edited order: removed line (current_quantity 0) dropped → 1 item");
  ok(await post("orders/updated", order(7000000000020, "#B260163620", {...edited, fulfillment_status: "fulfilled",
    line_items: [{title: "Kept", quantity: 1, current_quantity: 1, fulfillable_quantity: 0, price: "510.00", sku: "K1"},
                 {title: "Removed", quantity: 1, current_quantity: 0, fulfillable_quantity: 0, price: "270.00", sku: "R1"}]})) === 200 &&
     (await db.doc("orders/7000000000020").get()).data().lineItems.length === 1, "after fulfilment (fulfillable_quantity 0) the kept item still counts");
  ok(await post("orders/updated", order(7000000000021, "#B260163621", {current_total_price: "300.00", total_price: "450.00",
    line_items: [{title: "A", quantity: 3, current_quantity: 2, price: "150.00"}]})) === 200, "update-first order with an edit → 200");
  const o21 = (await db.doc("orders/7000000000021").get()).data();
  ok(o21.orderTotal === "300.00" && o21.lineItems[0].quantity === 2, "order created from an update uses current total + current quantity");
  ok(await post("orders/create", order(7000000000022, "#B260163622")) === 200 &&
     (await db.doc("orders/7000000000022").get()).data().orderTotal === "90.00", "payload without current_* fields falls back to total_price");
  ok(await post("orders/create", order(7000000000010, "#B260163510", {shipping_lines: [{title: "Bloom Express", code: "bloom-express"}]})) === 200 &&
     (await db.doc("orders/7000000000010").get()).data().shippingMethod === "Bloom Express", "create saves shippingMethod from shipping_lines[0].title");
  ok(await post("orders/updated", order(7000000000010, "#B260163510", {note: "x"})) === 200 &&
     (await db.doc("orders/7000000000010").get()).data().shippingMethod === "Bloom Express", "update without shipping_lines keeps shippingMethod");
  ok(await post("orders/updated", order(7000000000010, "#B260163510", {shipping_lines: [{code: "super-saver"}]})) === 200 &&
     (await db.doc("orders/7000000000010").get()).data().shippingMethod === "super-saver", "update with a new shipping line changes it (code fallback)");
  ok(await post("orders/create", order(7000000000011, "#B260163511")) === 200 &&
     (await db.doc("orders/7000000000011").get()).data().shippingMethod === null, "no shipping_lines → shippingMethod null");
  const sMiss = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(await post("orders/updated", order(7000000000003, "#B260163493", {shipping_lines: [{title: "Bloom Express"}]})) === 200, "update for a missed order → 200");
  ok((await db.doc("orders/7000000000003").get()).exists, "missed order is created from the update webhook (recovery path)");
  ok((await db.doc("orders/7000000000003").get()).data().shippingMethod === "Bloom Express", "update-before-create saves shippingMethod");
  let sM2 = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(sM2.totalOrders === sMiss.totalOrders + 1 && sM2.pending === sMiss.pending + 1, "update-before-create counts the order in dailyStats (+1 total, +1 pending)");
  ok(await post("orders/create", order(7000000000003, "#B260163493", {shipping_lines: [{title: "Bloom Express"}]})) === 200, "the late orders/create → 200");
  ok(await post("orders/updated", order(7000000000003, "#B260163493", {shipping_lines: [{title: "Bloom Express"}]})) === 200, "a further update → 200");
  sM2 = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(sM2.totalOrders === sMiss.totalOrders + 1 && sM2.pending === sMiss.pending + 1, "late create + further update do not count it again");

  // ---- cancel ----
  s = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(await post("orders/cancelled", order(7000000000001, "#B260163491")) === 200, "orders/cancelled → 200");
  ok((await db.doc("orders/7000000000001").get()).data().status === "cancelled", "order marked cancelled");
  let s2 = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(s2.pending === s.pending - 1 && s2.cancelled === s.cancelled + 1, "dailyStats pending −1, cancelled +1");
  ok(await post("orders/cancelled", order(7000000000001, "#B260163491")) === 200, "repeat cancel → 200");
  const s3 = (await db.doc(`dailyStats/${today()}`).get()).data();
  ok(s3.cancelled === s2.cancelled && s3.pending === s2.pending, "repeat cancel does not double-count");
  ok(await post("orders/cancelled", order(1000000000001, "#B999")) === 200, "cancel of a delivered order → 200");
  ok(JSON.stringify((await db.doc("orders/1000000000001").get()).data()) === keep, "delivered order untouched by cancel");
  ok(await post("orders/cancelled", order(7000000000099, "#B0")) === 200 && !(await db.doc("orders/7000000000099").get()).exists, "cancel of unknown order → 200, nothing created");

  // ---- other topics ----
  ok(await post("orders/fulfilled", order(7000000000004, "#B4")) === 200 && !(await db.doc("orders/7000000000004").get()).exists, "unhandled topic → 200, ignored");

  // ---- processing error → 500 (Shopify retries) ----
  ok(await post("orders/create", {name: "#Bnoid"}) === 400, "payload without id → 400 (a retry can't fix it)");
  ok(await post("orders/create", order(7000000000005, "#B5", {created_at: "not-a-date"})) === 500, "Firestore write error → 500 so Shopify retries");
  ok(!(await db.doc("orders/7000000000005").get()).exists, "failed create left no partial order");

  console.log(`\n${n - fails}/${n} passed`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
