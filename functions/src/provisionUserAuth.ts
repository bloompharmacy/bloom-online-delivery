/**
 * ============================================================================
 * provisionUserAuth — link a /users account to a Firebase Auth identity
 * ONLINE STORE PORT (2026-12-08): logic unchanged from the branches
 * functions/src version; the `passcode` it takes/reads is the /users doc ID.
 * ============================================================================
 * Phase 2 (Hybrid Auth). Companion to setUserStatus.ts. Creates (or links) a
 * Firebase Auth Email/Password user for an EXISTING /users/{passcode} doc, mints
 * the same custom claims the passcode path mints, and writes the Auth `uid` back
 * onto the /users doc. Dual-auth: the passcode `login()` path is left untouched,
 * so a provisioned account can sign in by EITHER email/password OR passcode
 * during the transition.
 *
 * CLAIMS CONTRACT — identical shape to login.ts (so rules + self-reads are
 * unaffected): { role, store_id, user_id } with **user_id = passcode**. The
 * /users doc ID stays the passcode (decision 2026-12-04: no re-keying).
 *
 * PASSWORD BOOTSTRAP (decision 2026-12-04, Option A): a NEW Auth user is created
 * with a random password the admin never sees; the user sets their own password
 * via the self-service reset email. This callable returns a password-reset LINK
 * (best-effort) so the client can surface/send it; the built-in Firebase reset
 * EMAIL is delivered by the client SDK's sendPasswordResetEmail() (wired in the
 * admin.html / handover.html UI step, not here).
 *
 * AUTHORIZATION: the CALLER's minted claims are the authority (same model as
 * createAgent) — a store_admin may only provision STAFF in their OWN branch;
 * super_admin may provision any /users account. Works pre- and post-A5.
 *
 * ⚠️ WIRING / DEPLOY — TARGETED ONLY (index.ts still holds the deleted Phase-2
 * triggers; a broad deploy would resurrect the read bleed):
 *   1. functions/src/index.ts:  export {provisionUserAuth} from "./provisionUserAuth";
 *   2. firebase deploy --only functions:provisionUserAuth
 *
 * Import-order-safe: no admin.initializeApp() here (index.ts owns it); the Admin
 * SDK is resolved lazily at request time.
 * ============================================================================
 */

import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {randomBytes} from "crypto";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USER_ROLES = ["staff", "data_entry", "store_admin", "super_admin"];

/** Caller must be a logged-in manager; returns their {role, storeId} claims. */
function requireManager(req: any): {role: string; storeId: string} {
  const token = req.auth?.token as any;
  const role = token?.role;
  if (role !== "store_admin" && role !== "super_admin") {
    throw new HttpsError("permission-denied", "Manager access required.");
  }
  return {role, storeId: token?.store_id};
}

/**
 * A random password the admin never sees. The user replaces it via the
 * self-service reset email. base64url of 24 bytes clears Firebase's 6-char min.
 */
function randomPassword(): string {
  return randomBytes(24).toString("base64url");
}

export const provisionUserAuth = onCall(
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

    const db = admin.firestore();
    const userRef = db.doc(`users/${passcode}`);
    const snap = await userRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "User not found.");
    }
    const user = snap.data() as any;

    const role = String(user.role || "");
    if (!USER_ROLES.includes(role)) {
      throw new HttpsError(
        "failed-precondition", "User has no valid role to provision.");
    }
    const storeId = user.store_id || null;
    const email = String(user.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new HttpsError(
        "failed-precondition",
        "User has no valid email — add one before provisioning.");
    }

    // ---- Branch / role scope (mirrors the admin.html user-CRUD rules) ----
    // store_admin: STAFF in their OWN branch only. super_admin: anyone.
    if (caller.role === "store_admin") {
      if (role !== "staff" && role !== "data_entry") {
        throw new HttpsError(
          "permission-denied", "You can only provision staff accounts.");
      }
      if (storeId !== caller.storeId) {
        throw new HttpsError(
          "permission-denied", "You can only manage users in your branch.");
      }
    }

    const auth = admin.auth();
    // `user_id` is a RESERVED ID-token field (= the Auth UID) and is shadowed, so
    // we also mint the passcode under the non-reserved `passcode` claim that the
    // apps read back reliably. user_id is kept for backward-compat.
    const claims = {role, store_id: storeId, user_id: passcode, passcode};

    // ---- Create, link, or RE-SYNC the Firebase Auth identity (idempotent) ----
    // If the /users doc is already linked to an Auth uid, keep THAT identity and
    // sync its email to the (possibly just-edited) doc email. This is what keeps
    // an admin email edit in admin.html from drifting out of sync with Auth —
    // and stops a second, orphaned Auth account being created for the new email.
    // Only when there is no (valid) uid do we fall back to the original
    // create-or-link-by-email path.
    let uid: string | undefined;
    let created = false;
    const linkedUid = String(user.uid || "").trim();
    if (linkedUid) {
      try {
        const current = await auth.getUser(linkedUid);
        uid = current.uid;
        const patch: {disabled: boolean; email?: string} = {disabled: false};
        if ((current.email || "").toLowerCase() !== email) patch.email = email;
        await auth.updateUser(uid, patch);
      } catch (e: any) {
        if (e?.code === "auth/user-not-found") {
          uid = undefined; // stale uid → fall through to link/create by email
        } else if (e?.code === "auth/email-already-exists") {
          throw new HttpsError(
            "already-exists",
            "That email is already used by another account.");
        } else {
          throw new HttpsError(
            "internal", `Auth email sync failed: ${e?.message || e}`);
        }
      }
    }
    if (uid === undefined) {
      try {
        const existing = await auth.getUserByEmail(email);
        uid = existing.uid;
        // Re-link an email that is already a Firebase Auth user (e.g. re-run, or
        // an email reused across environments). Clear any prior disable.
        await auth.updateUser(uid, {disabled: false});
      } catch (e: any) {
        if (e?.code === "auth/user-not-found") {
          const createdUser = await auth.createUser({
            email,
            password: randomPassword(),
            displayName: user.display_name || user.username || undefined,
            emailVerified: false,
            disabled: false,
          });
          uid = createdUser.uid;
          created = true;
        } else {
          throw new HttpsError(
            "internal", `Auth lookup failed: ${e?.message || e}`);
        }
      }
    }
    if (!uid) {
      throw new HttpsError("internal", "Could not resolve an Auth uid.");
    }

    // ---- Mint claims (idempotent re-sync on every run) ----
    await auth.setCustomUserClaims(uid, claims);

    // ---- Write the Auth uid + normalized email back onto the /users doc ----
    await userRef.set({
      uid,
      email,
      auth_provisioned_at: FieldValue.serverTimestamp(),
      last_updated: FieldValue.serverTimestamp(),
    }, {merge: true});

    // ---- Best-effort reset link (actual email is sent client-side) ----
    let resetLink: string | null = null;
    try {
      resetLink = await auth.generatePasswordResetLink(email);
    } catch {
      resetLink = null; // non-fatal; client sendPasswordResetEmail() still works
    }

    return {ok: true, uid, email, created, role, store_id: storeId, resetLink};
  });
