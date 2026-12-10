/**
 * ============================================================================
 * saveUser — create or update a staff / manager account (Step 6a)
 * ============================================================================
 * Server-authoritative replacement for admin.html's direct /users writes.
 *   create: {username, display_name?, email, role, status?, passcode}
 *   update: {docId, username, display_name?, email, role, status?, passcode?}
 *           (blank passcode = keep the current one)
 *
 * - Username: unique (case-insensitive), 3–32 chars [a-z0-9._-].
 * - Email: required — it is where the passcode reset link goes.
 * - Passcode: 4–10 digits, stored ONLY as a hash in /user_secrets.
 * - New accounts get a random /users doc id (never the passcode).
 * - Role hierarchy (same as the admin UI and provisionUserAuth):
 *     nobody creates/promotes a super_admin here; a store_admin manages staff
 *     in their own store only; super_admin rows are not editable here.
 * - Provisions/syncs the Firebase Auth identity (uid, email, claims, disabled).
 * ============================================================================
 */
import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {
  EMAIL_RE, PASSCODE_RE, USERNAME_RE, ensureAuthIdentity, normUsername,
  setUserPasscode, usernameTaken,
} from "./userCredentials";

const ONLINE_STORE_ID = "Online";

export const saveUser = onCall({region: "europe-west1"}, async (req) => {
  const token = req.auth?.token as any;
  const callerRole = token?.role;
  if (!req.auth?.uid || (callerRole !== "store_admin" && callerRole !== "super_admin")) {
    throw new HttpsError("permission-denied", "Manager access required.");
  }
  const callerDocId = String(token?.passcode || "");
  const callerStore = token?.store_id;

  const d = req.data || {};
  const docIdIn = String(d.docId || "").trim();
  const editing = !!docIdIn;
  const username = String(d.username || "").trim();
  const usernameLc = normUsername(username);
  const displayName = String(d.display_name || "").trim();
  const email = String(d.email || "").trim().toLowerCase();
  const role = String(d.role || "");
  const status = d.status === "inactive" ? "inactive" : "active";
  const passcode = String(d.passcode || "").trim();

  if (docIdIn.includes("/")) throw new HttpsError("invalid-argument", "Bad user id.");
  if (!USERNAME_RE.test(usernameLc)) {
    throw new HttpsError("invalid-argument",
      "Username must be 3–32 letters, numbers, dots, dashes or underscores.");
  }
  if (!EMAIL_RE.test(email)) {
    throw new HttpsError("invalid-argument", "A valid email is required (used for passcode resets).");
  }
  // data_entry = desk staff + limited dashboard (Orders, Transfers, Payout, Settlements read-only).
  if (role !== "staff" && role !== "data_entry" && role !== "store_admin") {
    throw new HttpsError("permission-denied",
      "Super Admin accounts cannot be created or promoted from the dashboard.");
  }
  if (callerRole === "store_admin" && role !== "staff" && role !== "data_entry") {
    throw new HttpsError("permission-denied", "You can only manage staff accounts.");
  }
  if (!editing && !PASSCODE_RE.test(passcode)) {
    throw new HttpsError("invalid-argument", "Passcode must be 4–10 digits.");
  }
  if (editing && passcode && !PASSCODE_RE.test(passcode)) {
    throw new HttpsError("invalid-argument", "Passcode must be 4–10 digits.");
  }

  const db = admin.firestore();
  let ref: FirebaseFirestore.DocumentReference;
  let before: any = null;
  if (editing) {
    ref = db.doc(`users/${docIdIn}`);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "User not found.");
    before = snap.data();
    if (before.role === "super_admin") {
      throw new HttpsError("permission-denied", "Super Admin accounts cannot be edited from the dashboard.");
    }
    if (callerRole === "store_admin" &&
        (!["staff", "data_entry"].includes(before.role) || before.store_id !== callerStore)) {
      throw new HttpsError("permission-denied", "You can only edit staff in your store.");
    }
    if (docIdIn === callerDocId && before.role !== role) {
      throw new HttpsError("failed-precondition", "You cannot change your own role.");
    }
    if (docIdIn === callerDocId && status !== "active") {
      throw new HttpsError("failed-precondition", "You cannot deactivate your own account.");
    }
  } else {
    ref = db.collection("users").doc();
  }

  if (await usernameTaken(usernameLc, editing ? ref.id : undefined)) {
    throw new HttpsError("already-exists", "That username is already taken.");
  }
  // Email must be unique across /users too (it identifies the reset target).
  const sameEmail = await db.collection("users").where("email", "==", email).limit(3).get();
  if (sameEmail.docs.some((x) => x.id !== ref.id)) {
    throw new HttpsError("already-exists", "That email is already used by another user.");
  }

  const profile: Record<string, unknown> = {
    username,
    username_lc: usernameLc,
    display_name: displayName,
    email,
    role,
    store_id: ONLINE_STORE_ID,
    store_name: ONLINE_STORE_ID,
    status,
    last_updated: FieldValue.serverTimestamp(),
  };
  if (!editing) profile.created_at = FieldValue.serverTimestamp();
  // Never keep a readable passcode on the profile once a new one is set.
  if (passcode) profile.passcode = FieldValue.delete();
  await ref.set(profile, {merge: true});
  if (passcode) await setUserPasscode(ref.id, passcode);

  const merged = {...(before || {}), ...profile};
  const ident = await ensureAuthIdentity(ref.id, merged, {disabled: status !== "active"});
  if (status !== "active") await admin.auth().revokeRefreshTokens(ident.uid);
  // A changed passcode ends every live session of that user.
  if (editing && passcode) await admin.auth().revokeRefreshTokens(ident.uid);

  return {ok: true, docId: ref.id, uid: ident.uid, created: !editing};
});
