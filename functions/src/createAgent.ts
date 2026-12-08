/**
 * ============================================================================
 * createAgent — server-side driver create/edit  (Phase-A security hardening)
 * ============================================================================
 * ONLINE STORE PORT (2026-12-08, from the branches functions/src/createAgent.ts).
 * Online-specific differences:
 *   - Legacy secret field on /agents is `passcode` (admin.html also mirrors it
 *     into `password`); uniqueness checks cover both, plus /users docs keyed by
 *     passcode OR carrying a `passcode` field.
 *   - LEGACY_MIRROR (zero-downtime): while the pre-Step-3 delivery.html is still
 *     live it logs drivers in by reading /agents.passcode in the browser. So for
 *     now this callable KEEPS writing the secret onto the profile as well as into
 *     /agent_secrets, and never strips it. Flip LEGACY_MIRROR to false in the
 *     cleanup step after every app uses login(); then the legacy fields are
 *     stripped on the next save, exactly like branches.
 * Companion to login.ts. Exists because under rules v3 the browser can no
 * longer:
 *   - read  /agent_secrets (read: if false)  → can't check password uniqueness
 *   - write the password into /agents (create/update whitelist excludes it)
 * So driver create/edit + the uniqueness check MUST run server-side. The Admin
 * SDK bypasses rules, so this callable reads secrets (for the uniqueness check)
 * and writes the split profile/secret atomically.
 *
 * AUTHORIZATION: the CALLER's minted claims are the authority — a store_admin
 * may only manage drivers in their OWN branch; super_admin any branch. Does not
 * depend on rules being published, so it works pre- AND post-A5.
 *
 * ⚠️ WIRING / DEPLOY — TARGETED ONLY:
 *   index.ts still contains the deleted Phase-2 triggers (onHandoverWrite,
 *   onConfirmWrite, nightlyReconcile). A broad `deploy --only functions` would
 *   RESURRECT the read-bleed. Deploy this ONE function by name:
 *     1. functions/src/index.ts:  export {createAgent} from "./createAgent";
 *     2. firebase deploy --only functions:createAgent
 *
 * Import-order-safe: no admin.initializeApp() here (index.ts owns it).
 * Firestore is resolved lazily at request time.
 *
 * LATER (hashing fast-follow): store bcrypt hashes in /agent_secrets.password
 * and swap login.ts's verifyAgentSecret compare; the uniqueness check here then
 * moves to a hash lookup (or is dropped — hashes aren't range-queryable).
 * ============================================================================
 */

import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
// Modular import: the Functions emulator's proxied admin SDK drops the
// namespaced statics (admin.firestore.FieldValue/Timestamp → undefined), while
// this modular reference works in BOTH the emulator and production.
import {FieldValue} from "firebase-admin/firestore";

type Mode = "create" | "update";

const ID_RE = /^[A-Za-z0-9_-]{2,30}$/;
// See header: keep the legacy /agents.passcode + .password copy until Step 3 is live.
const LEGACY_MIRROR = true;
const PW_RE = /^\d{3,10}$/;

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
 * True if `secret` is already used by a DIFFERENT agent — checks the separated
 * secrets store first, then the legacy /agents.password fallback. `selfId` is
 * excluded so re-saving a driver never collides with itself.
 */
async function secretTakenByOtherAgent(
  secret: string, selfId: string | null,
): Promise<boolean> {
  const db = admin.firestore();
  const secQ = await db.collection("agent_secrets")
    .where("password", "==", secret).limit(2).get();
  for (const d of secQ.docs) if (d.id !== selfId) return true;
  for (const field of ["passcode", "password"]) {
    const agQ = await db.collection("agents")
      .where(field, "==", secret).limit(2).get();
    for (const d of agQ.docs) if (d.id !== selfId) return true;
  }
  return false;
}

/** Online store: a /users doc keyed by the passcode OR carrying it as a field. */
async function secretTakenByUser(secret: string): Promise<boolean> {
  const db = admin.firestore();
  if ((await db.doc(`users/${secret}`).get()).exists) return true;
  const q = await db.collection("users")
    .where("passcode", "==", secret).limit(1).get();
  return !q.empty;
}

export const createAgent = onCall({region: "europe-west1"}, async (req) => {
  if (!req.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in first.");
  }
  const caller = requireManager(req);

  const mode = req.data?.mode as Mode;
  const agentId = String(req.data?.agent_id || "").trim();
  const name = String(req.data?.name || "").trim();
  const storeId = String(req.data?.store_id || "").trim();
  const phone = String(req.data?.phone || "").trim();
  const status = String(req.data?.status || "active");
  const password = req.data?.password == null ?
    "" : String(req.data.password).trim();

  // ---- Validate shape (server authoritative; client pre-validates too) ----
  if (mode !== "create" && mode !== "update") {
    throw new HttpsError("invalid-argument", "mode must be create|update.");
  }
  if (!ID_RE.test(agentId)) {
    throw new HttpsError(
      "invalid-argument",
      "Driver ID must be 2–30 chars (letters/digits/_-).");
  }
  if (!name) throw new HttpsError("invalid-argument", "Name is required.");
  if (!storeId) throw new HttpsError("invalid-argument", "Branch is required.");
  if (status !== "active" && status !== "inactive") {
    throw new HttpsError("invalid-argument", "Invalid status.");
  }
  // Branch scope: a store_admin may only touch their own branch.
  if (caller.role === "store_admin" && storeId !== caller.storeId) {
    throw new HttpsError(
      "permission-denied", "You can only manage drivers in your branch.");
  }
  // Password: required on create; optional on update (blank = keep existing).
  const managerSetSecret = password.length > 0;
  if ((mode === "create" || managerSetSecret) && !PW_RE.test(password)) {
    throw new HttpsError("invalid-argument", "Passcode must be 3–10 digits.");
  }

  const db = admin.firestore();
  const profileRef = db.doc(`agents/${agentId}`);
  const secretRef = db.doc(`agent_secrets/${agentId}`);

  const [existing, secretSnap] = await Promise.all([
    profileRef.get(), secretRef.get(),
  ]);

  if (mode === "create" && existing.exists) {
    throw new HttpsError(
      "already-exists", "A driver with this ID already exists.");
  }
  if (mode === "update") {
    if (!existing.exists) {
      throw new HttpsError("not-found", "Driver not found.");
    }
    // A store_admin can't edit a driver that belongs to another branch.
    if (caller.role === "store_admin" &&
        (existing.data() as any)?.store_id !== caller.storeId) {
      throw new HttpsError(
        "permission-denied", "You can only manage drivers in your branch.");
    }
  }

  // ---- Uniqueness (server-only reads) — only when a NEW secret is given ----
  // Legacy rule preserved: a driver passcode may collide with neither a user
  // passcode nor another driver's passcode.
  if (mode === "create" || managerSetSecret) {
    if (await secretTakenByUser(password)) {
      throw new HttpsError(
        "already-exists", "Passcode collides with a user account.");
    }
    const selfId = mode === "update" ? agentId : null;
    if (await secretTakenByOtherAgent(password, selfId)) {
      throw new HttpsError(
        "already-exists", "Passcode already used by another driver.");
    }
  }

  // ---- Decide what secret to persist (migration-safe on update) ----
  // create           → the supplied password
  // update + new pw   → the supplied password (and strip any legacy field)
  // update + blank pw:
  //   secret exists   → keep it (strip the now-redundant legacy field)
  //   only legacy pw  → migrate legacy → /agent_secrets, then strip it
  //   nothing at all  → leave as-is (pre-existing broken state; don't worsen)
  let secretToWrite: string | null = null;
  let stripLegacy = false;
  if (mode === "create") {
    secretToWrite = password;
  } else if (managerSetSecret) {
    secretToWrite = password;
    stripLegacy = true;
  } else if (secretSnap.exists) {
    stripLegacy = true;
  } else {
    const prof = existing.data() as any;
    const legacyPw = [prof?.passcode, prof?.password]
      .find((v) => typeof v === "string" && v.length > 0);
    if (legacyPw) {
      secretToWrite = legacyPw;
      stripLegacy = true;
    }
  }
  if (LEGACY_MIRROR) stripLegacy = false; // never strip during the transition

  // ---- Atomic split write: profile → /agents, secret → /agent_secrets ----
  const now = FieldValue.serverTimestamp();
  const batch = db.batch();

  // Transition mirror: only when the manager supplied a (new) secret.
  const mirror: any = (LEGACY_MIRROR && (mode === "create" || managerSetSecret)) ?
    {passcode: password, password} : {};

  if (mode === "create") {
    batch.set(profileRef, {
      agent_id: agentId, name, store_id: storeId, status, phone,
      created_at: now, last_updated: now, ...mirror,
    });
  } else {
    const profileUpdate: any = {
      name, store_id: storeId, status, phone, last_updated: now, ...mirror,
    };
    if (stripLegacy) {
      profileUpdate.password = FieldValue.delete();
      profileUpdate.passcode = FieldValue.delete();
    }
    batch.set(profileRef, profileUpdate, {merge: true});
  }

  if (secretToWrite !== null) {
    batch.set(secretRef, {
      agent_id: agentId, store_id: storeId,
      password: secretToWrite, last_updated: now,
    }, {merge: true});
  }

  await batch.commit();
  return {ok: true, agent_id: agentId, mode};
});
