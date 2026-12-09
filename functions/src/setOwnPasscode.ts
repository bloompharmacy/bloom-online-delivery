/**
 * ============================================================================
 * setOwnPasscode — finish a passcode reset from the emailed link (Step 6a)
 * ============================================================================
 * Flow (reset-passcode.html):
 *   1. "Forgot passcode?" / admin "Send Reset Link" send Firebase's email
 *      SIGN-IN link (sendSignInLinkToEmail). Its continue URL is
 *      reset-passcode.html, so no email-template change is needed (the
 *      password-reset template's action URL cannot be edited on this project).
 *   2. The page signs in with that link (signInWithEmailLink). This proves the
 *      person owns the account's mailbox.
 *   3. The page calls this callable with the new passcode.
 *
 * Accepted ONLY from a fresh email sign-in (sign_in_provider 'password' — the
 * email-link and email/password methods both report it — auth_time < 10 min),
 * so a passcode (custom-token) session cannot use it.
 * The passcode is hashed into /user_secrets and every session of the user is
 * revoked. A link sent to an email with no Bloom account creates a bare Auth
 * user on sign-in; that orphan is deleted here.
 * ============================================================================
 */
import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {PASSCODE_RE, normUsername, setUserPasscode} from "./userCredentials";

const FRESH_SIGNIN_S = 10 * 60;

export const setOwnPasscode = onCall({region: "europe-west1"}, async (req) => {
  const uid = req.auth?.uid;
  const tok = req.auth?.token as any;
  if (!uid || tok?.firebase?.sign_in_provider !== "password") {
    throw new HttpsError("permission-denied", "Open the reset link from your email first.");
  }
  const nowS = Math.floor(Date.now() / 1000);
  if (!tok.auth_time || nowS - Number(tok.auth_time) > FRESH_SIGNIN_S) {
    throw new HttpsError("permission-denied", "This reset has expired. Request a new link.");
  }
  const passcode = String(req.data?.passcode || "").trim();
  if (!PASSCODE_RE.test(passcode)) {
    throw new HttpsError("invalid-argument", "Passcode must be 4–10 digits.");
  }

  const db = admin.firestore();
  const q = await db.collection("users").where("uid", "==", uid).limit(2).get();
  if (q.size !== 1) {
    if (q.empty) {
      // Email-link sign-in for an address with no Bloom account created a bare
      // Auth user. Remove it, unless some /users doc carries that email (then
      // an admin must re-save that user to link it).
      const email = String(tok?.email || "").toLowerCase();
      const byEmail = email ?
        await db.collection("users").where("email", "==", email).limit(1).get() : null;
      if (!byEmail || byEmail.empty) await admin.auth().deleteUser(uid).catch(() => undefined);
    }
    throw new HttpsError("not-found", "No Bloom account is linked to this email.");
  }
  const docSnap = q.docs[0];
  const user = docSnap.data();
  if ((user.status || "active") !== "active") {
    throw new HttpsError("permission-denied", "This account is inactive. Contact your admin.");
  }

  await setUserPasscode(docSnap.id, passcode);
  await docSnap.ref.set({
    passcode: FieldValue.delete(),
    passcode_reset_at: FieldValue.serverTimestamp(),
  }, {merge: true});
  // Unlock a username that was locked by failed attempts.
  if (user.username) {
    await db.doc(`login_attempts/user:${normUsername(user.username)}`).delete().catch(() => undefined);
  }
  // The passcode changed: end every existing session of this user.
  await admin.auth().revokeRefreshTokens(uid);

  return {ok: true, username: user.username || ""};
});
