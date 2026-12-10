/**
 * ============================================================================
 * setUserStatus — activate / deactivate a /users account (server-authoritative)
 * ONLINE STORE PORT (2026-12-08): logic unchanged from the branches
 * functions/src version; the `passcode` it takes/reads is the /users doc ID.
 * ============================================================================
 * Phase 2 (Hybrid Auth). Replaces the client-side status toggle in admin.html.
 * Deactivation is now a HARD lock:
 *   1. /users/{passcode}.status = 'inactive'  (the flag login() + the handover
 *      heartbeat already honor — keeps passcode-only accounts locked too), AND
 *   2. Firebase Auth user disabled: true       (blocks email/password sign-in
 *      AND the self-service password reset), AND
 *   3. revokeRefreshTokens(uid)                 (kills every live session at the
 *      next token refresh, ≤1h, without waiting on the client heartbeat).
 * Reactivation reverses 1 + 2 (tokens are already gone; the user signs in
 * fresh). A still-passcode-only account (no `uid` yet) just flips the flag.
 *
 * AUTHORIZATION: the CALLER's claims are the authority (same model as
 * createAgent) — store_admin may only touch STAFF in their OWN branch;
 * super_admin anyone. A manager can never deactivate their own account.
 *
 * ⚠️ WIRING / DEPLOY — TARGETED ONLY (index.ts still holds the deleted Phase-2
 * triggers; a broad deploy would resurrect the read bleed):
 *   1. functions/src/index.ts:  export {setUserStatus} from "./setUserStatus";
 *   2. firebase deploy --only functions:setUserStatus
 *
 * Import-order-safe: no admin.initializeApp() here (index.ts owns it); the Admin
 * SDK is resolved lazily at request time.
 * ============================================================================
 */

import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";

/** Caller must be a logged-in manager; returns their {role, storeId, userId}. */
function requireManager(
  req: any,
): {role: string; storeId: string; userId: string} {
  const token = req.auth?.token as any;
  const role = token?.role;
  if (role !== "store_admin" && role !== "super_admin") {
    throw new HttpsError("permission-denied", "Manager access required.");
  }
  // Prefer the non-reserved `passcode` claim: token.user_id is the reserved Auth
  // UID (shadowed), so it is NOT the caller's passcode. Fall back to user_id only
  // for legacy tokens minted before the passcode claim existed.
  return {role, storeId: token?.store_id, userId: token?.passcode || token?.user_id};
}

export const setUserStatus = onCall(
  {region: "europe-west1"},
  async (req) => {
    if (!req.auth?.uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const caller = requireManager(req);

    const passcode = String(req.data?.passcode || "").trim();
    if (!passcode || passcode.includes("/")) {
      throw new HttpsError("invalid-argument", "passcode is required.");
    }
    if (typeof req.data?.active !== "boolean") {
      throw new HttpsError("invalid-argument", "active (boolean) is required.");
    }
    const active = req.data.active as boolean;

    // A manager may never deactivate (or lock) their own account.
    if (passcode === caller.userId) {
      throw new HttpsError(
        "failed-precondition", "You cannot change your own status.");
    }

    const db = admin.firestore();
    const userRef = db.doc(`users/${passcode}`);
    const snap = await userRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "User not found.");
    }
    const user = snap.data() as any;
    const role = String(user.role || "");
    const storeId = user.store_id || null;
    const uid: string | undefined = user.uid;

    // ---- Branch / role scope (mirrors the admin.html user-CRUD rules) ----
    if (caller.role === "store_admin") {
      if (role !== "staff" && role !== "data_entry") {
        throw new HttpsError(
          "permission-denied", "You can only manage staff accounts.");
      }
      if (storeId !== caller.storeId) {
        throw new HttpsError(
          "permission-denied", "You can only manage users in your branch.");
      }
    }

    const newStatus = active ? "active" : "inactive";

    // ---- Flip the Firestore flag (authoritative for passcode-only accts) ----
    await userRef.set({
      status: newStatus,
      last_updated: FieldValue.serverTimestamp(),
    }, {merge: true});

    // ---- Enforce on the Firebase Auth identity, when one exists ----
    let authEnforced = false;
    if (uid) {
      const auth = admin.auth();
      if (active) {
        await auth.updateUser(uid, {disabled: false});
      } else {
        await auth.updateUser(uid, {disabled: true});
        await auth.revokeRefreshTokens(uid);
      }
      authEnforced = true;
    }

    return {ok: true, status: newStatus, uid: uid || null, authEnforced};
  });
