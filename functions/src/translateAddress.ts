/**
 * ============================================================================
 * translateAddress — English → Arabic for Egyptian delivery addresses
 * ============================================================================
 * Called on demand by delivery.html ("🌐 ترجمة" button), only for addresses
 * that contain Latin letters. The English address always stays on screen;
 * this only adds an Arabic line under it.
 *
 * • Callers: drivers (role 'agent') and staff/managers.
 * • Cache: /address_translations/{sha256(normalised address)} — the same
 *   address is sent to Gemini once, ever. Server-only (rules deny clients).
 * • Quota: at most DAILY_LIMIT Gemini calls per caller per day
 *   (/translate_quota/{uid}_{YYYY-MM-DD}); cache hits are free and unlimited.
 * • Model: Gemini via the REST API, key in the GEMINI_API_KEY secret
 *   (firebase functions:secrets:set GEMINI_API_KEY). Model id is the
 *   GEMINI_MODEL param (default below) so it can change without code edits.
 * • Nothing here reads or writes Shopify `orders`.
 * ============================================================================
 */
import {onCall, HttpsError} from "firebase-functions/https";
import {defineSecret, defineString} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {createHash} from "crypto";

const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");
const GEMINI_MODEL = defineString("GEMINI_MODEL", {default: "gemini-3.1-flash-lite"});
// Tests point this at a local mock; production uses Google's endpoint.
const GEMINI_BASE = process.env.GEMINI_BASE_URL ||
  "https://generativelanguage.googleapis.com/v1beta";

const ROLES = new Set(["agent", "staff", "data_entry", "store_admin", "super_admin"]);
const MAX_LEN = 500;
const DAILY_LIMIT = 150;

/** Lowercase, unify separators and whitespace so trivial variants share a cache entry. */
export function normaliseAddress(a: string): string {
  return a.normalize("NFKC").toLowerCase()
    .replace(/[،,;]+/g, ",")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,]+|[\s,]+$/g, "");
}

export const PROMPT = `You translate Egyptian delivery addresses from English (often mixed with Arabic or Franco-Arabic) into clear Egyptian Arabic for a delivery driver.

Rules:
- Output ONLY the Arabic address on one line. No quotes, no notes, no English.
- Keep every number exactly (building, floor, apartment, street numbers, villa, plot, block).
- Use the names Egyptians actually use; never translate a place name literally. If unsure of a name, transliterate it into Arabic letters.
- Keep the original order of the parts.

Glossary (English → Arabic):
1st Settlement → التجمع الأول; 3rd Settlement → التجمع الثالث; 5th Settlement / Fifth Settlement / Tagamoa → التجمع الخامس
New Cairo → القاهرة الجديدة; Nasr City → مدينة نصر; Heliopolis → مصر الجديدة; Maadi → المعادي; Zamalek → الزمالك
Mohandessin → المهندسين; Dokki → الدقي; Agouza → العجوزة; Sheikh Zayed → الشيخ زايد; 6th of October / October → السادس من أكتوبر
Madinaty → مدينتي; Rehab / Al Rehab → الرحاب; Shorouk → الشروق; Obour → العبور; New Capital → العاصمة الإدارية
Mokattam → المقطم; Downtown → وسط البلد; Garden City → جاردن سيتي; Haram → الهرم; Faisal → فيصل
Compound → كمبوند; Gate → بوابة; District → الحي; Neighborhood / Neighbourhood → المجاورة; Zone → المنطقة; Area → منطقة
Street / St. / St → شارع; Road / Rd → طريق; Axis → محور; Square / Sq → ميدان; Corniche → الكورنيش; Ring Road → الطريق الدائري
Building / Bldg / Bld / B. → عمارة; Tower → برج; Villa → فيلا; Floor / Fl / Fl. → الدور; Apartment / Apt / Flat → شقة; Unit → وحدة; Block → بلوك; Plot → قطعة
Ground floor → الدور الأرضي; Basement → البدروم; Roof → الروف; Mall → مول; Club → نادي; Mosque → مسجد; Church → كنيسة; School → مدرسة; Hospital → مستشفى; Pharmacy → صيدلية
Next to / Beside → بجوار; In front of / Opposite → أمام; Behind → خلف; Near → بالقرب من; Above → فوق; Cairo → القاهرة; Giza → الجيزة; Alexandria → الإسكندرية

Examples:
"Bldg 12, Fl 3, Apt 7, 90th St, 5th Settlement, New Cairo" → "عمارة 12، الدور 3، شقة 7، شارع التسعين، التجمع الخامس، القاهرة الجديدة"
"Villa 45, Mivida Compound, Gate 3, New Cairo" → "فيلا 45، كمبوند ميفيدا، بوابة 3، القاهرة الجديدة"
"El Nozha st, in front of Merryland, Heliopolis" → "شارع النزهة، أمام الميريلاند، مصر الجديدة"

Address:
`;

function cairoDay(): string {
  return new Intl.DateTimeFormat("en-CA", {timeZone: "Africa/Cairo"}).format(new Date());
}

async function callGemini(address: string): Promise<string> {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(GEMINI_MODEL.value())}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: {"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY.value()},
    body: JSON.stringify({
      contents: [{role: "user", parts: [{text: PROMPT + address}]}],
      generationConfig: {temperature: 0, maxOutputTokens: 300},
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    logger.error("[translateAddress] Gemini HTTP " + res.status, {body});
    throw new HttpsError("unavailable", "Translation service unavailable.");
  }
  const json: any = await res.json();
  const text: string = (json?.candidates?.[0]?.content?.parts || [])
    .map((p: any) => p?.text || "").join("").trim();
  const arabic = text.split("\n").map((l) => l.trim()).filter(Boolean)[0] || "";
  const clean = arabic.replace(/^["'«“]+|["'»”]+$/g, "").trim();
  // Must actually be Arabic; otherwise treat as a failure (English stays).
  if (!clean || !/[؀-ۿ]/.test(clean) || clean.length > 1000) {
    logger.warn("[translateAddress] unusable model output", {text: text.slice(0, 200)});
    throw new HttpsError("unavailable", "Translation service unavailable.");
  }
  return clean;
}

export const translateAddress = onCall(
  {region: "europe-west1", secrets: [GEMINI_API_KEY], timeoutSeconds: 30, maxInstances: 5},
  async (req) => {
    const uid = req.auth?.uid;
    const role = (req.auth?.token as any)?.role;
    if (!uid || !ROLES.has(role)) {
      throw new HttpsError("permission-denied", "Sign in to translate addresses.");
    }
    const address = String(req.data?.address ?? "").trim();
    if (!address || address.length > MAX_LEN) {
      throw new HttpsError("invalid-argument", "Address missing or too long.");
    }
    if (!/[A-Za-z]/.test(address)) {
      throw new HttpsError("invalid-argument", "Address has no English text to translate.");
    }

    const db = admin.firestore();
    const norm = normaliseAddress(address);
    const key = createHash("sha256").update(norm).digest("hex");
    const ref = db.doc(`address_translations/${key}`);

    const cached = await ref.get();
    if (cached.exists && cached.get("arabic")) {
      ref.update({hits: FieldValue.increment(1), last_used_at: FieldValue.serverTimestamp()})
        .catch(() => undefined);
      return {arabic: cached.get("arabic") as string, cached: true};
    }

    // Per-caller daily quota (only Gemini calls count).
    const quotaRef = db.doc(`translate_quota/${uid}_${cairoDay()}`);
    const used = await db.runTransaction(async (tx) => {
      const q = await tx.get(quotaRef);
      const n = (q.exists ? (q.get("count") as number) : 0) || 0;
      if (n >= DAILY_LIMIT) return -1;
      tx.set(quotaRef, {count: n + 1, uid, updated_at: FieldValue.serverTimestamp()}, {merge: true});
      return n + 1;
    });
    if (used < 0) {
      throw new HttpsError("resource-exhausted", "Daily translation limit reached.");
    }

    const arabic = await callGemini(address);
    await ref.set({
      source: norm, arabic, model: GEMINI_MODEL.value(),
      created_at: FieldValue.serverTimestamp(), created_by: uid, hits: 1,
    });
    return {arabic, cached: false};
  },
);
