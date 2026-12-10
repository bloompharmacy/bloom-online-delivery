/**
 * ============================================================================
 * User credentials — Username + Passcode (Step 6a, online store)
 * ============================================================================
 * Staff / managers sign in with a USERNAME + PASSCODE. The passcode is never
 * stored on the readable /users profile any more: it lives as a salted scrypt
 * hash in /user_secrets/{userDocId} (server-only; rules deny all client access).
 *
 *   /users/{docId}          profile: username, username_lc, email, role, ...
 *   /user_secrets/{docId}   { algo:'scrypt', salt, hash, updated_at }
 *
 * Legacy profiles (doc id = passcode, or a `passcode` field) keep working: the
 * first successful login writes the hash (lazy migration), and
 * scripts/migrate-user-secrets.js does the rest in one pass.
 *
 * Firebase's 6-character password minimum does NOT apply: the passcode is
 * verified here, never used as a Firebase Auth password.
 *
 * Import-order-safe: no admin.initializeApp() here (index.ts owns it).
 * ============================================================================
 */
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {HttpsError} from "firebase-functions/https";
import {randomBytes, scrypt, timingSafeEqual} from "crypto";

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
/** New / reset passcodes: 4–10 digits (legacy 3-digit codes still verify). */
export const PASSCODE_RE = /^\d{4,10}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const USER_ROLES = ["staff", "data_entry", "store_admin", "super_admin"];

const SCRYPT_N = 16384;
const KEYLEN = 32;

/** Lower-cased, trimmed username (the unique key). */
export function normUsername(u: unknown): string {
  return String(u ?? "").trim().toLowerCase();
}

function scryptAsync(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, KEYLEN, {N: SCRYPT_N, r: 8, p: 1}, (err, key) =>
      err ? reject(err) : resolve(key));
  });
}

export async function hashPasscode(passcode: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(passcode, salt);
  return {algo: "scrypt", salt: salt.toString("base64"), hash: hash.toString("base64")};
}

async function matchesHash(passcode: string, stored: any): Promise<boolean> {
  if (!stored || stored.algo !== "scrypt" || !stored.salt || !stored.hash) return false;
  const expected = Buffer.from(String(stored.hash), "base64");
  const got = await scryptAsync(passcode, Buffer.from(String(stored.salt), "base64"));
  return expected.length === got.length && timingSafeEqual(expected, got);
}

/** Write (or replace) the passcode hash for a /users doc. */
export async function setUserPasscode(docId: string, passcode: string): Promise<void> {
  await admin.firestore().doc(`user_secrets/${docId}`).set({
    ...(await hashPasscode(passcode)),
    updated_at: FieldValue.serverTimestamp(),
  });
}

/**
 * Verify a passcode for a /users doc. Primary: the hash in /user_secrets.
 * Legacy fallback (no hash yet): the passcode equals the doc id or the legacy
 * `passcode` field — on success the hash is written so the fallback is used at
 * most once per user.
 */
export async function verifyUserPasscode(
  docId: string, profile: any, passcode: string,
): Promise<boolean> {
  const sec = await admin.firestore().doc(`user_secrets/${docId}`).get();
  if (sec.exists) return matchesHash(passcode, sec.data());
  const legacy = [docId, typeof profile?.passcode === "string" ? profile.passcode : ""];
  if (passcode && legacy.includes(passcode)) {
    await setUserPasscode(docId, passcode);
    return true;
  }
  return false;
}

/**
 * Find a /users doc by username (case-insensitive). Uses `username_lc`, then an
 * exact `username` match for profiles saved before username_lc existed.
 * Returns null on no match OR on a duplicate — it never guesses.
 */
export async function findUserByUsername(
  username: string,
): Promise<{id: string; data: any} | null> {
  const lc = normUsername(username);
  if (!lc) return null;
  const users = admin.firestore().collection("users");
  const q = await users.where("username_lc", "==", lc).limit(2).get();
  if (q.empty) {
    const raw = String(username).trim();
    const [a, b] = await Promise.all([
      users.where("username", "==", raw).limit(2).get(),
      raw === lc ? Promise.resolve(null) : users.where("username", "==", lc).limit(2).get(),
    ]);
    const docs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    for (const d of [...a.docs, ...(b ? b.docs : [])]) docs.set(d.id, d);
    if (docs.size !== 1) return null;
    const d = [...docs.values()][0];
    return {id: d.id, data: d.data()};
  }
  if (q.size !== 1) return null;
  return {id: q.docs[0].id, data: q.docs[0].data()};
}

/** True when another /users doc already uses this username. */
export async function usernameTaken(username: string, exceptDocId?: string): Promise<boolean> {
  const lc = normUsername(username);
  const users = admin.firestore().collection("users");
  const [byLc, byRaw] = await Promise.all([
    users.where("username_lc", "==", lc).limit(3).get(),
    users.where("username", "==", lc).limit(3).get(),
  ]);
  const ids = new Set([...byLc.docs, ...byRaw.docs].map((d) => d.id));
  // Legacy profiles may hold a mixed-case username without username_lc.
  if (ids.size === 0) {
    const all = await users.select("username").get();
    for (const d of all.docs) {
      if (normUsername(d.get("username")) === lc) ids.add(d.id);
    }
  }
  if (exceptDocId) ids.delete(exceptDocId);
  return ids.size > 0;
}

/** Claims minted for a /users account (same shape as before Step 6a). */
export function userClaims(docId: string, profile: any) {
  return {
    role: profile.role || "staff",
    store_id: profile.store_id || null,
    user_id: docId,
    passcode: docId, // the /users DOC ID (apps read /users/{claims.passcode})
  };
}

function randomPassword(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Make sure a /users doc has a Firebase Auth identity, and return its uid.
 * - Linked uid → keep it (sync email, set disabled).
 * - Else a valid email → link the existing Auth user with that email, or create
 *   one (random password nobody sees; email is used only for passcode reset).
 * - Else → create an email-less Auth user.
 * Mints the claims on that uid and writes uid (+ normalized email) back.
 */
export async function ensureAuthIdentity(
  docId: string, profile: any, opts: {disabled?: boolean} = {},
): Promise<{uid: string; created: boolean}> {
  const auth = admin.auth();
  const email = String(profile.email || "").trim().toLowerCase();
  const hasEmail = EMAIL_RE.test(email);
  const disabled = !!opts.disabled;
  const displayName = profile.display_name || profile.username || undefined;
  let uid: string | undefined;
  let created = false;

  const linkedUid = String(profile.uid || "").trim();
  if (linkedUid) {
    try {
      const current = await auth.getUser(linkedUid);
      uid = current.uid;
      const patch: {disabled: boolean; email?: string} = {disabled};
      if (hasEmail && (current.email || "").toLowerCase() !== email) patch.email = email;
      await auth.updateUser(uid, patch);
    } catch (e: any) {
      if (e?.code === "auth/user-not-found") {
        uid = undefined;
      } else if (e?.code === "auth/email-already-exists") {
        throw new HttpsError("already-exists", "That email is already used by another account.");
      } else {
        throw new HttpsError("internal", `Auth sync failed: ${e?.message || e}`);
      }
    }
  }
  if (uid === undefined && hasEmail) {
    try {
      const existing = await auth.getUserByEmail(email);
      // Never hijack an Auth user already linked to a DIFFERENT /users doc.
      const other = await admin.firestore().collection("users")
        .where("uid", "==", existing.uid).limit(2).get();
      if (other.docs.some((d) => d.id !== docId)) {
        throw new HttpsError("already-exists", "That email is already used by another account.");
      }
      uid = existing.uid;
      await auth.updateUser(uid, {disabled});
    } catch (e: any) {
      if (e instanceof HttpsError) throw e;
      if (e?.code !== "auth/user-not-found") {
        throw new HttpsError("internal", `Auth lookup failed: ${e?.message || e}`);
      }
    }
  }
  if (uid === undefined) {
    const u = await auth.createUser({
      ...(hasEmail ? {email, emailVerified: false} : {}),
      password: randomPassword(),
      displayName,
      disabled,
    });
    uid = u.uid;
    created = true;
  }

  await auth.setCustomUserClaims(uid, userClaims(docId, profile));
  await admin.firestore().doc(`users/${docId}`).set({
    uid,
    ...(hasEmail ? {email} : {}),
    auth_provisioned_at: FieldValue.serverTimestamp(),
  }, {merge: true});
  return {uid, created};
}
