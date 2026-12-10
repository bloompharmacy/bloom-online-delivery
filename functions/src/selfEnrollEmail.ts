/**
 * ============================================================================
 * selfEnrollEmail — self-service Email/Password enrollment (dual-auth soak)
 * ONLINE STORE PORT (2026-12-08): logic unchanged from the branches
 * functions/src version; the `passcode` it takes/reads is the /users doc ID.
 * ============================================================================
 * Phase 2 (Hybrid Auth) companion to provisionUserAuth.ts. Lets a passcode-only
 * /users account bind ITS OWN email + password during the dual-auth soak period,
 * without a manager having to pre-seed an email first. The CALLER enrolls only
 * THEMSELVES — authority is the caller's own minted `user_id` claim, never input.
 *
 * This is a strictly ONE-TIME operation. It refuses the moment the caller's
 * /users doc already carries a `uid` OR a non-empty `email`, so it can never
 * overwrite or hijack an account a manager already provisioned (provisionUserAuth)
 * nor a second enrollment from another device. Once it writes {uid,email} back,
 * the frontend trigger condition (no email AND no uid) is permanently false.
 *
 * CLAIMS CONTRACT — identical shape to login.ts / provisionUserAuth.ts (so rules
 * + self-reads are unaffected): { role, store_id, user_id } with
 * **user_id = passcode** (the /users doc ID; decision 2026-12-04: no re-keying).
 *
 * ⚠️ WIRING / DEPLOY — TARGETED ONLY (index.ts still holds the deleted Phase-2
 * triggers; a broad deploy would resurrect the read bleed):
 *   1. functions/src/index.ts:  export {selfEnrollEmail} from "./selfEnrollEmail";
 *   2. firebase deploy --only functions:selfEnrollEmail
 *
 * Import-order-safe: no admin.initializeApp() here (index.ts owns it); the Admin
 * SDK is resolved lazily at request time.
 * ============================================================================
 */

import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USER_ROLES = ["staff", "data_entry", "store_admin", "super_admin"];
const MIN_PASSWORD_LEN = 6;

export const selfEnrollEmail = onCall(
  {region: "europe-west1"},
  async (req) => {
    // ---- 0. Authenticated caller with a valid /users identity claim ----
    if (!req.auth?.uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const token = req.auth.token as any;
    const role = String(token?.role || "");
    // Read the passcode from the non-reserved `passcode` claim. NOT `user_id`:
    // that name is a RESERVED Firebase ID-token field (= the Auth UID), so the
    // custom user_id claim is shadowed and reads back as the UID server-side.
    const passcode = String(token?.passcode || "").trim();
    if (!USER_ROLES.includes(role) || !passcode) {
      // Drivers (role 'agent') and unprovisioned callers are rejected here.
      throw new HttpsError(
        "permission-denied", "This account cannot self-enroll.");
    }

    const db = admin.firestore();
    const userRef = db.doc(`users/${passcode}`);

    // ---- 1. The caller's own /users doc must exist and be active ----
    const snap = await userRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "User not found.");
    }
    const user = snap.data() as any;
    if ((user.status || "active") !== "active") {
      throw new HttpsError(
        "failed-precondition", "This account is not active.");
    }

    // ---- 2. One-time guarantee: refuse if already bound to an identity ----
    const hasUid = typeof user.uid === "string" && user.uid.length > 0;
    const hasEmail =
      typeof user.email === "string" && user.email.trim().length > 0;
    if (hasUid || hasEmail) {
      throw new HttpsError(
        "failed-precondition",
        "This account already has email login set up.");
    }

    // ---- 3. Validate input ----
    const email = String(req.data?.email || "").trim().toLowerCase();
    const password = String(req.data?.password || "");
    if (!EMAIL_RE.test(email)) {
      throw new HttpsError(
        "invalid-argument", "Enter a valid email address.");
    }
    if (password.length < MIN_PASSWORD_LEN) {
      throw new HttpsError(
        "invalid-argument",
        `Password must be at least ${MIN_PASSWORD_LEN} characters.`);
    }

    const auth = admin.auth();

    // ---- 4. Email must not already belong to a Firebase Auth user ----
    try {
      await auth.getUserByEmail(email);
      // getUserByEmail resolved → the email is taken.
      throw new HttpsError(
        "already-exists",
        "This email is already registered. Use \"Forgot password?\" " +
        "to sign in, or contact your admin.");
    } catch (e: any) {
      if (e instanceof HttpsError) throw e;
      if (e?.code !== "auth/user-not-found") {
        throw new HttpsError(
          "internal", `Email lookup failed: ${e?.message || e}`);
      }
      // auth/user-not-found → good, the email is free.
    }

    const storeId = user.store_id || null;
    const displayName =
      user.name || user.display_name || user.username || undefined;

    // ---- 5. Create the Auth identity ----
    let uid: string;
    try {
      const created = await auth.createUser({
        email,
        password,
        displayName,
        emailVerified: false,
        disabled: false,
      });
      uid = created.uid;
    } catch (e: any) {
      if (e?.code === "auth/email-already-exists") {
        throw new HttpsError(
          "already-exists",
          "This email is already registered. Use \"Forgot password?\" " +
          "to sign in, or contact your admin.");
      }
      throw new HttpsError(
        "internal", `Could not create account: ${e?.message || e}`);
    }

    // ---- 6. Mint claims + write {uid,email} back; roll back Auth on failure --
    const claims = {role, store_id: storeId, user_id: passcode, passcode};
    try {
      await auth.setCustomUserClaims(uid, claims);
      await userRef.set({
        uid,
        email,
        auth_provisioned_at: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        last_updated: FieldValue.serverTimestamp(),
      }, {merge: true});
    } catch (e: any) {
      // Roll back the orphaned Auth user so a retry can re-create cleanly.
      await auth.deleteUser(uid).catch(() => undefined);
      throw new HttpsError(
        "internal", `Enrollment failed, please try again: ${e?.message || e}`);
    }

    // ---- 7. Audit (best-effort; never fails the enrollment) ----
    try {
      await db.collection("audit_log").add({
        actor_passcode: passcode,
        actor_username: user.username || user.display_name || passcode,
        actor_role: role,
        actor_store_id: storeId || "unknown",
        action: "self_enroll_email",
        target_collection: "users",
        target_id: passcode,
        details: JSON.stringify({email, uid}).slice(0, 4000),
        ts: FieldValue.serverTimestamp(),
        source: "selfEnrollEmail",
      });
    } catch (e: any) {
      // Non-fatal: the enrollment already succeeded.
      // eslint-disable-next-line no-console
      console.warn("[selfEnrollEmail] audit write failed:", e?.message || e);
    }

    return {ok: true, uid, email, role, store_id: storeId};
  });
