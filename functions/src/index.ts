/**
 * Bloom Online Delivery — Cloud Functions entry (Firebase project
 * `bloom-online-delivery`).
 *
 * Step 6a (2026-12-09) adds saveUser + setOwnPasscode (Username + Passcode).
 *
 * Ported 2026-12-08 from the branches system (`bloom-delivery-f9540`,
 * functions/src) as Step 2 of the branches-parity plan. The auth callables
 * are exported. The branches' dailyStats triggers
 * (onHandoverWrite / onConfirmWrite / nightlyReconcile / backfillStats) are
 * deliberately NOT ported: in this project the admin client is the sole
 * dailyStats writer, exactly like production branches.
 *
 * Deploy each function by name (house rule, even though no triggers exist here):
 *   firebase deploy --only functions:login
 *   firebase deploy --only functions:createAgent
 *   ...
 *
 * Only shopifyWebhook (ported from Vercel 2026-12-09) writes the
 * Shopify-synced `orders` collection; nothing else here touches it.
 */
import * as admin from "firebase-admin";

export {login} from "./login";
export {createAgent} from "./createAgent";
export {provisionUserAuth} from "./provisionUserAuth";
export {setUserStatus} from "./setUserStatus";
export {selfEnrollEmail} from "./selfEnrollEmail";
export {saveUser} from "./saveUser";
export {setOwnPasscode} from "./setOwnPasscode";
export {translateAddress} from "./translateAddress";
export {shopifyWebhook} from "./shopifyWebhook";

if (!admin.apps.length) admin.initializeApp();
