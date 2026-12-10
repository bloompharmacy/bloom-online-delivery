/**
 * ============================================================================
 * A1 — Server-side login + custom-claim minting  (Phase-A security hardening)
 * ============================================================================
 * ONLINE STORE PORT (2026-12-08, from the branches functions/src/login.ts).
 * Online-specific differences, all additive:
 *   - Drivers: the legacy secret on /agents lives in `passcode` (and a mirrored
 *     `password`), so both fields are accepted as the transition fallback.
 *   - Users: a /users doc may be keyed by the passcode (original schema) OR carry
 *     it in a `passcode` field (migrated schema) — the same two paths admin.html
 *     and handover.html use today. The minted `passcode` claim is the resolved
 *     DOC ID, because the apps read /users/{claims.passcode}.
 * Branches notes below are kept for reference.
 *
 * (branches) Present in the project but NOT YET WIRED and NOT YET DEPLOYED. To activate:
 *
 *   1. Add to functions/src/index.ts:   export {login} from "./login";
 *   2. Make index.ts's init idempotent (order-safe once this is imported):
 *        change  admin.initializeApp();
 *        to      if (!admin.apps.length) admin.initializeApp();
 *   3. Deploy ONLY this function (NEVER a broad `--only functions` while the
 *      deleted Phase-2 triggers still live in index.ts — that would resurrect
 *      the read bleed):
 *        firebase deploy --only functions:login
 *
 * This file does NOT call admin.initializeApp() and resolves Firestore lazily
 * (admin.firestore() at request time), so it's import-order-safe: index.ts owns
 * initialization, and no admin call runs at this module's load time.
 *
 * CLAIMS CONTRACT (what rules v3 reads):
 *   user  → { role: 'staff'|'data_entry'|'store_admin'|'super_admin', store_id, user_id }
 *           user_id = passcode → self-read of own /users doc (staff heartbeat)
 *   agent → { role: 'agent', store_id, agent_id }
 *           agent_id → self-read of own /agents doc (driver heartbeat)
 *
 * DECISIONS (locked 2026-07-27):
 *   - "Claims first, hash later": verifySecret() is a PLAINTEXT compare today;
 *     swap the marked agent line for bcrypt.compare(secret, data.password_hash)
 *     in the hashing fast-follow. Nothing else changes.
 *   - Users authenticate by passcode only (no separate secret). Safe once reads
 *     are locked (no enumeration) + rate-limited here. Separate user passwords
 *     are a deferred fast-follow.
 *
 * DEPLOY DEPENDENCIES:
 *   - Lock /login_attempts to server-only in rules v3 (allow read,write: false).
 *   - Client, after a successful call: `await user.getIdToken(true)` to force
 *     the new claims into the token BEFORE any claim-dependent query.
 *   - App Check on this callable (Phase C) blocks scripted brute-force from
 *     outside the app; the per-identifier lockout below is the in-band defense.
 * ============================================================================
 */

import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
// Modular refs: emulator's proxied admin SDK drops admin.firestore.FieldValue/
// Timestamp; these work in both the emulator and production.
import {FieldValue, Timestamp} from "firebase-admin/firestore";
import {
  ensureAuthIdentity, findUserByUsername, normUsername, userClaims,
  verifyUserPasscode,
} from "./userCredentials";

/**
 * Step 6a transition switch. true = a user may still sign in with the old
 * passcode-only call ({kind:'user', identifier: passcode}, no secret), but ONLY
 * while that account has no hashed passcode in /user_secrets yet. Once the
 * migration (scripts/migrate-user-secrets.js --commit) has run, every account
 * has a hash and this path is closed in practice. Flip to false in the cleanup
 * step.
 */
const LEGACY_PASSCODE_ONLY = true;

// NOTE: no admin.initializeApp() here — index.ts owns it. Firestore is resolved
// lazily inside handlers so nothing runs before index.ts initializes the app.

// ---- Rate-limit / lockout config -------------------------------------------
const MAX_FAILS = 5; // failed attempts within the window before lockout
const WINDOW_MS = 15 * 60 * 1000; // rolling failure window
const LOCKOUT_MS = 15 * 60 * 1000; // how long a locked identifier stays locked

type LoginKind = "user" | "agent";
const USER_ROLES_SET = new Set(["staff", "data_entry", "store_admin", "super_admin"]);

/**
 * Verify an agent's password against the SEPARATED credential store.
 * Primary: /agent_secrets/{agentId}.password. Transition fallback: the legacy
 * password still on the /agents profile (until the cleanup step removes it) —
 * so drivers created by the not-yet-updated admin CRUD still log in.
 * LATER: swap the comparison for bcrypt.compare(secret, stored.password).
 */
async function verifyAgentSecret(
  agentId: string, secret: string, profile: any,
): Promise<boolean> {
  const sec = await admin.firestore().doc(`agent_secrets/${agentId}`).get();
  if (sec.exists) {
    const stored = sec.data() as any;
    // <<< SWAP FOR bcrypt.compare(secret, stored.password) WHEN HASHING >>>
    if (typeof stored.password === "string") return stored.password === secret;
  }
  // Transition fallback: legacy secret still on the /agents profile doc.
  // Online store: admin.html writes it as `passcode` (+ mirrored `password`).
  for (const legacy of [profile?.passcode, profile?.password]) {
    if (typeof legacy === "string" && legacy.length > 0 && legacy === secret) return true;
  }
  return false;
}

/**
 * Resolve an agent_id from a password alone (password-only driver login on a
 * fresh device / after a reset). Server-side query (Admin SDK bypasses rules).
 * Checks the separated secrets store first, then the legacy /agents profile.
 * Returns null on no-match OR a collision (two agents sharing a password) —
 * it NEVER guesses.
 */
async function findAgentByPassword(secret: string): Promise<string | null> {
  const db = admin.firestore();
  const q = await db.collection("agent_secrets")
    .where("password", "==", secret).limit(2).get();
  if (q.size === 1) return q.docs[0].id;
  if (q.size > 1) return null; // collision — refuse
  // Transition fallback: legacy secret still on /agents profiles.
  // Online store: `passcode` is the primary legacy field, `password` a mirror.
  // Union both by doc id so a driver carrying both fields counts once.
  const [byPasscode, byPassword] = await Promise.all([
    db.collection("agents").where("passcode", "==", secret).limit(2).get(),
    db.collection("agents").where("password", "==", secret).limit(2).get(),
  ]);
  const ids = new Set([...byPasscode.docs, ...byPassword.docs].map((d) => d.id));
  if (ids.size === 1) return [...ids][0];
  return null; // none, or a collision — refuse
}

/**
 * Online store: resolve a /users doc from the typed passcode. Primary path is
 * the doc ID (original schema); fallback is the `passcode` field (migrated
 * schema), refusing a collision. Returns the doc ID or null.
 */
async function resolveUserDocId(identifier: string): Promise<string | null> {
  const db = admin.firestore();
  if (!identifier.includes("/")) {
    const direct = await db.doc(`users/${identifier}`).get();
    if (direct.exists) return direct.id;
  }
  const q = await db.collection("users")
    .where("passcode", "==", identifier).limit(2).get();
  if (q.size === 1) return q.docs[0].id;
  return null;
}

/** Reject early if this identifier is currently locked out. */
async function assertNotLockedOut(key: string): Promise<void> {
  const snap = await admin.firestore().doc(`login_attempts/${key}`).get();
  const d = snap.exists ? (snap.data() as any) : null;
  if (d?.lockedUntil && d.lockedUntil.toMillis() > Date.now()) {
    throw new HttpsError(
      "resource-exhausted",
      "Too many attempts. Please wait and try again."
    );
  }
}

/** Record a failed attempt; lock the identifier once MAX_FAILS is reached. */
async function recordFailure(key: string): Promise<void> {
  const ref = admin.firestore().doc(`login_attempts/${key}`);
  await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const d = snap.exists ? (snap.data() as any) : null;

    let count = 1;
    let firstAtMs = now;
    if (d?.firstAt && now - d.firstAt.toMillis() < WINDOW_MS) {
      count = (d.count || 0) + 1;
      firstAtMs = d.firstAt.toMillis();
    }

    const update: any = {
      count,
      firstAt: Timestamp.fromMillis(firstAtMs),
      lastAt: FieldValue.serverTimestamp(),
    };
    if (count >= MAX_FAILS) {
      update.lockedUntil = Timestamp.fromMillis(now + LOCKOUT_MS);
      update.count = 0; // reset the window once locked
    }
    tx.set(ref, update, {merge: true});
  });
}

/** Clear the failure record on a successful login. */
async function clearFailures(key: string): Promise<void> {
  await admin.firestore().doc(`login_attempts/${key}`).delete().catch(() => undefined);
}

export const login = onCall({region: "europe-west1"}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) {
    // The client must be anonymously signed in before calling login().
    throw new HttpsError("unauthenticated", "Sign in before logging in.");
  }

  const kind = req.data?.kind as LoginKind;
  let identifier = String(req.data?.identifier || "").trim();
  const secret = String(req.data?.secret || "");
  if (kind !== "user" && kind !== "agent") {
    throw new HttpsError("invalid-argument", "kind is required.");
  }
  if (kind === "user" && !identifier) {
    throw new HttpsError("invalid-argument", "identifier is required.");
  }

  // Agent password-only (fresh device / password reset): the client can't
  // resolve the agent_id under v3, so the server does. Throttle by uid since
  // there is no identifier to key the lockout on yet.
  if (kind === "agent" && !identifier) {
    if (!secret) throw new HttpsError("invalid-argument", "password is required.");
    await assertNotLockedOut(`agentpw:${uid}`);
    const found = await findAgentByPassword(secret);
    if (!found) {
      await recordFailure(`agentpw:${uid}`);
      throw new HttpsError("permission-denied", "Invalid credentials.");
    }
    identifier = found;
  }

  // Reject path-like identifiers outright (doc() would treat "/" as a path).
  if (identifier.includes("/")) {
    throw new HttpsError("permission-denied", "Invalid credentials.");
  }

  // ---- Step 6a: Username + Passcode → custom token for the user's own uid ----
  if (kind === "user" && secret) {
    const userKey = `user:${normUsername(identifier)}`;
    await assertNotLockedOut(userKey);
    const found = await findUserByUsername(identifier);
    const okUser = !!found && (found.data.status || "active") === "active" &&
      USER_ROLES_SET.has(String(found.data.role || "")) &&
      await verifyUserPasscode(found.id, found.data, secret);
    if (!okUser || !found) {
      await recordFailure(userKey);
      throw new HttpsError("permission-denied", "Invalid credentials.");
    }
    await clearFailures(userKey);
    const ident = await ensureAuthIdentity(found.id, found.data, {disabled: false});
    const token = await admin.auth().createCustomToken(ident.uid);
    if (!found.data.username_lc && found.data.username) {
      await admin.firestore().doc(`users/${found.id}`)
        .set({username_lc: normUsername(found.data.username)}, {merge: true});
    }
    return {ok: true, token, uid: ident.uid, username: found.data.username || "",
      ...userClaims(found.id, found.data)};
  }

  const lockKey = `${kind}:${identifier}`;
  await assertNotLockedOut(lockKey);

  // Online store: a user's typed passcode may be the doc ID or a field value.
  let docId: string | null = identifier;
  if (kind === "user") docId = await resolveUserDocId(identifier);
  if (kind === "user" && docId) {
    const hashed = (await admin.firestore().doc(`user_secrets/${docId}`).get()).exists;
    if (!LEGACY_PASSCODE_ONLY || hashed) docId = null; // must use username + passcode
  }

  const snap = docId ?
    await admin.firestore()
      .doc(kind === "user" ? `users/${docId}` : `agents/${docId}`).get() :
    null;
  const data = snap?.exists ? (snap.data() as any) : null;

  const active = !!data && (data.status || "active") === "active";
  const valid = active &&
    (kind === "user" ? true : await verifyAgentSecret(identifier, secret, data));

  if (!valid) {
    await recordFailure(lockKey);
    // Uniform message — never reveal whether the identifier exists.
    throw new HttpsError("permission-denied", "Invalid credentials.");
  }

  await clearFailures(lockKey);

  // Minimal claim set (custom claims cap ~1000 bytes).
  // NOTE: `user_id` is a RESERVED field in Firebase ID tokens (it always equals
  // the Auth UID), so a custom claim of that name is SHADOWED server-side —
  // request.auth.token.user_id reads back as the UID, not the passcode. We keep
  // user_id for backward-compat but also mint the passcode under the
  // non-reserved `passcode` claim, which callables can read reliably.
  const claims: Record<string, unknown> =
    kind === "user" ?
      {role: data.role || "staff", store_id: data.store_id || null,
        user_id: docId, passcode: docId} :
      {role: "agent", store_id: data.store_id || null, agent_id: identifier};

  await admin.auth().setCustomUserClaims(uid, claims);

  // Client MUST call getIdToken(true) next to pick up these claims.
  return {ok: true, ...claims};
});
