# Shopify ↔ Firestore contract (Online Store Delivery)

> **Purpose:** the frozen list of everything the three apps read from Shopify-synced data
> and write around it. Any parity upgrade must keep every item below working unchanged.
> Recorded at baseline commit `4bac96d` on `main` (Step 0 of the parity plan; roll back to it if needed).
> If a change needs to break an item here, stop and get an explicit decision first.

## 1. Who writes what

| Collection | Writer | Apps' access |
|---|---|---|
| `orders` | **External Shopify sync** (Vercel webhook; not in this repo; SDK type unverified) | **Read only.** No app ever writes `orders`. |
| `order_index/{order_id}_{UTC YYYY-MM-DD}` | `handover.html` `submitHandover()` (create only, never updated) | handover reads in the same transaction |
| `handover_log/{order_id}_{UTC YYYY-MM-DD}[_r<ms>]` | `handover.html` (create), `delivery.html` (update `status` + `last_updated` only), `admin.html` (void/reopen) | all three |
| `delivery_confirm/{same key as handover_log}` | `delivery.html` `submitConfirmation()` | delivery, admin |
| `agent_payout/{agent_id}_{docKey}` | `admin.html` Payout Matrix (`savePayoutRow` / save-all) | admin (Payout + Driver Payroll) |

## 2. The `orders` lookup (load-bearing)

- `orders` **doc id = Shopify's internal long id** (e.g. `6784571605300`), **not** the barcode.
- The scanned barcode is matched through the field **`shopifyOrderName`**, which holds `"#B" + barcode`
  (e.g. `#B260136718`).
- Barcode → name rule (identical in delivery and admin):
  ```js
  const shopifyName = /^\d+$/.test(orderId) ? '#B' + orderId : orderId;
  query(collection(db, 'orders'), where('shopifyOrderName', '==', shopifyName), limit(1))
  ```
- Callers:
  - `delivery.html` → `loadAssignedOrders()` (hydrates every `Handed Over` row of the driver) and
    `selectOrderForConfirm()` (order summary), both through `mapShopifyOrder()`.
  - `admin.html` → Payout Matrix loader (`loadPayoutOrders` area, ~L4940) for the order total.
- `handover.html` does **not** read `orders`; it stores the raw scanned barcode as `order_id`.

## 3. `orders` fields the apps read (any one of each group is enough)

`mapShopifyOrder()` in `delivery.html` is the single mapper; admin reads totals only.

| Display field | Field names tried, in order |
|---|---|
| Customer name | `customer_name`, `customerName`, `client_name`, `contact_name`, `fullName`, `full_name`, `customer.name`, `customer.first_name + last_name`, `customer.firstName + lastName`, `shipping_address.name`, `shippingAddress.name`, `billing_address.name`, `billingAddress.name` |
| Phone | `phone`, `contact_phone`, `customer_phone`, `shipping_address.phone`, `shippingAddress.phone`, `billing_address.phone`, `customer.phone` |
| Address | `totalAddress`, `address`, `fullAddress`, `full_address`, then `shipping_address`/`shippingAddress` or `billing_address`/`billingAddress` → `address1, address2, city, province, country` |
| Total | `total_price`, `totalPrice`, `total`, `order_total`, `orderTotal`, `totalAmount`, `total_amount`, `amount`, `subtotal_price`, `subtotalPrice` (admin: same list without the subtotals) |
| Paid / COD | `financial_status`, `financialStatus`, `payment_status`, `paymentStatus` — `paid` / `مدفوع` = paid, anything else = cash on delivery |
| Item count | length of `line_items` / `lineItems` / `items` / `products`, else `product_count`, `productCount`, `items_count`, `itemsCount`, `line_items_count`, `lineItemsCount` |
| Lookup key | `shopifyOrderName` |

Index needed: single-field equality on `orders.shopifyOrderName` (automatic).

## 4. Handover → driver payload

`handover_log` document written by `submitHandover()`:
```js
{ order_id, store_id: 'Online', zone_id, zone_name /* a MAIN_ROUTES line */, agent_id,
  handover_by, handover_ts: serverTimestamp(), status: 'Handed Over', notes }
```
- Doc key `` `${order_id}_${UTC date}` ``; a re-entry after `Returned` / `No Answer` / `Postponed` / `Voided`
  uses `` `${order_id}_${UTC date}_r${Date.now()}` ``. `order_index` keeps the first-seen key only.
- The driver feed queries `handover_log where agent_id == <driver> and status == 'Handed Over'`.
- `delivery_confirm` reuses the **same key** (`handover_ref` = key) so admin can join them.

## 5. Online-only invariants

- `store_id` is hard-coded `'Online'` (handover session, admin forms, `agent_payout`).
- Handover routes are the hard-coded `MAIN_ROUTES` list (10 lines), stored as `zone_name`.
- Payout pricing: `deliveryAreas` (area metadata, `selfFee`) + `config/shippingMatrix` (47×47 EGP matrix).

## 6. Regression pass (run after every parity step)

1. Handover: scan or type a real recent `#B` barcode → pick route + driver → **Complete Handover** → toast "saved".
2. Delivery (that driver): the order appears in the assigned list **with customer, phone, address, total
   and paid/COD filled in** (not `—`) → confirm Delivered.
3. Admin: the order appears in Orders with the confirm joined; Payout Matrix shows its total; saving the row
   writes `agent_payout`.
4. Re-scan the same barcode in handover → blocked as duplicate.
5. `node tools/check-syntax.mjs` → 0 failed.
