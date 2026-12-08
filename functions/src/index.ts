/**
 * Bloom Online Delivery — Cloud Functions entry (Firebase project
 * `bloom-online-delivery`).
 *
 * Ported 2026-12-08 from the branches system (`bloom-delivery-f9540`,
 * functions/src) as Step 2 of the branches-parity plan. Only the five auth
 * callables are exported. The branches' dailyStats triggers
 * (onHandoverWrite / onConfirmWrite / nightlyReconcile / backfillStats) are
 * deliberately NOT ported: in this project the admin client is the sole
 * dailyStats writer, exactly like production branches.
 *
 * Deploy each function by name (house rule, even though no triggers exist here):
 *   firebase deploy --only functions:login
 *   firebase deploy --only functions:createAgent
 *   ...
 *
 * Nothing here touches the Shopify-synced `orders` collection.
 */
import * as admin from "firebase-admin";

export {login} from "./login";
export {createAgent} from "./createAgent";
export {provisionUserAuth} from "./provisionUserAuth";
export {setUserStatus} from "./setUserStatus";
export {selfEnrollEmail} from "./selfEnrollEmail";

if (!admin.apps.length) admin.initializeApp();
