/**
 * ============================================================================
 * setOwnPasscode — finish a passcode reset from the emailed link (Step 6a)
 * ============================================================================
 * Flow (reset-passcode.html):
 *   1. The user opens the Firebase password-reset link from their email.
 *   2. The page confirms the reset code with a throwaway random password and
 *      signs in with email + that password. This proves they own the mailbox.
 *   3. The page calls this callable with the new passcode.
 *
 * Accepted ONLY from a fresh email/password sign-in (sign_in_provider
 * 'password', auth_time < 10 min), so a stolen passcode session cannot use it.
 * The passcode is hashed into /user_secrets; the throwaway Auth password is
 * replaced with another random one and every session of the user is revoked.
 * ============================================================================
 */
import {onCall, HttpsError} from "firebase-functions/https";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {randomBytes} from "crypto";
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
  // Nobody keeps the throwaway password; end every existing session.
  await admin.auth().updateUser(uid, {password: randomBytes(24).toString("base64url")});
  await admin.auth().revokeRefreshTokens(uid);

  return {ok: true, username: user.username || ""};
});
