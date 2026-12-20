import { renderRoadmapEmail } from './email-template.js';
import { SWRV_ROADMAP_CONFIG } from '../modules/roadmap/config';
import { SERVICES, checkoutTotal, quoteMusicOrder, MUSIC_VIDEO_PRICING, PAYMENT_CONFIG } from '../site.config';
import { buildAgreement, agreementText, AGREEMENT_VERSION } from '../agreement.config';
// src/worker.js — Cloudflare Worker entry point
//
// Routes:
//   POST /api/roadmap         → calls Groq for AI Roadmap generation (always works)
//   POST /api/save-progress   → saves session to KV (if PROGRESS binding exists)
//   GET  /api/load-progress   → loads session by ?id=… from KV
//   POST /api/send-email      → sends results email via Resend (if RESEND_API_KEY exists)
//   POST /api/zion-booking    → emails booking inquiry to info@swrvonthego.pro
//   GET  /r/:id               → resume URL — redirects to / with session ID hash
//   GET  /api/health          → debug
//   *                          → static asset fallback
//
// Optional secrets / bindings (worker degrades gracefully if missing):
//   GROQ_API_KEY      (secret) — REQUIRED for AI generation
//   RESEND_API_KEY    (secret) — for email sending
//   EMAIL_FROM        (var)    — sender address, e.g. "SWRV <hello@swrvonthego.pro>"
//   PROGRESS          (KV)     — namespace binding for session persistence

// Allowed origins — add any preview/staging URLs here too
const ALLOWED_ORIGINS = new Set([
  'https://swrvonthego.pro',
  'https://www.swrvonthego.pro',
  'https://swrv-otg-template.swrvonthego.workers.dev',
  'https://app.swrvonthego.pro',
  'https://byob.swrvonthego.pro',
  'https://swrv-portal.pages.dev',
]);

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = ALLOWED_ORIGINS.has(origin)
    ? origin
    : 'https://swrvonthego.pro'; // fallback keeps headers valid
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
    'Vary': 'Origin',
  };
}

// JSON response headers, computed per-request. This used to be a static
// constant hardcoded to 'https://swrvonthego.pro' — any visitor whose
// browser sent Origin: https://www.swrvonthego.pro (or any other allowed
// origin) got a mismatched Access-Control-Allow-Origin back, so the
// browser silently blocked every POST response as a CORS violation even
// though the request had already succeeded server-side. Every handler
// must use this (or getCorsHeaders directly for non-JSON responses)
// instead of a fixed value.
function jsonHeaders(request) {
  return {
    ...getCorsHeaders(request),
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json',
  };
}

// Security headers added to every response
const SECURITY_HEADERS = {
  'X-Content-Type-Options':  'nosniff',
  'X-Frame-Options':         'SAMEORIGIN',
  'Referrer-Policy':         'strict-origin-when-cross-origin',
  'Permissions-Policy':      'camera=(self), microphone=(self), geolocation=(), payment=(self)',
  'X-XSS-Protection':        '1; mode=block',
};

// ─────────────────────────────────────────────────────────
// MAILING LIST — one capture path for EVERY email on the site.
// Never throws (email capture must never break a request), auto-creates
// the table on first use, and dedupes on the email column. Call it from
// every handler that receives an email so the list is always complete —
// even when the outbound email (Resend) is unconfigured or fails.
// ─────────────────────────────────────────────────────────
let __emailTableReady = false;
async function ensureEmailTable(env) {
  if (__emailTableReady || !env.EMAIL_DB) return;
  try {
    await env.EMAIL_DB.prepare(
      `CREATE TABLE IF NOT EXISTS email_captures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        source TEXT,
        vision_preview TEXT,
        attribution TEXT,
        captured_at TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    // Existing deployments predate the attribution/tenant_id columns — add
    // them if missing.
    try {
      await env.EMAIL_DB.prepare('ALTER TABLE email_captures ADD COLUMN attribution TEXT').run();
    } catch (_) { /* already exists */ }
    try {
      await env.EMAIL_DB.prepare('ALTER TABLE email_captures ADD COLUMN tenant_id TEXT').run();
    } catch (_) { /* already exists */ }
    __emailTableReady = true;
  } catch (_) { /* table may already exist with a compatible schema */ }
}

// ─────────────────────────────────────────────────────────
// RESEND KEY RESOLUTION + SEND
// Two possible sources for the key: a Worker secret (env.RESEND_API_KEY)
// and a row in D1 (app_config). Either can be stale — a mistyped secret
// in the dashboard silently shadowed a perfectly good D1 key and every
// send failed with "API key is invalid", with nothing reaching Resend at
// all. So we don't pick one and hope: we try each candidate in turn and
// fall through on an auth rejection. Whichever key is actually valid wins.
//
// This repo is PUBLIC, so the key must never live in wrangler.jsonc or
// any tracked file — D1 keeps it inside the Cloudflare account instead.
// ─────────────────────────────────────────────────────────
// Resend keys are exactly 36 chars: "re_" + 33. Pinning the length (rather
// than a loose minimum) catches off-by-one corruption — a key copied out of
// a message that runs straight into the next word picks up a stray trailing
// character, which Resend rejects as "API key is invalid" while logging
// nothing, making it near-invisible to debug.
const RESEND_KEY_SHAPE = /^re_[A-Za-z0-9_-]{33}$/;

let __d1KeyCache;
async function getD1ResendKey(env) {
  if (__d1KeyCache !== undefined) return __d1KeyCache;
  if (!env.EMAIL_DB) return (__d1KeyCache = '');
  try {
    const row = await env.EMAIL_DB
      .prepare("SELECT value FROM app_config WHERE key = 'RESEND_API_KEY'")
      .first();
    __d1KeyCache = (row && row.value ? String(row.value) : '').trim();
  } catch (_) {
    __d1KeyCache = '';
  }
  return __d1KeyCache;
}

// ─────────────────────────────────────────────────────────
// STORED CONFIG — Stripe keys and the calendar feed key can live either in
// Worker secrets (Cloudflare dashboard) or in D1 app_config, set from
// /admin → Setup by the owner. A Worker secret, when present, always wins.
// Values are cached per isolate for a minute so an /admin change lands fast
// without a D1 read on every request. Never returned to the browser.
// ─────────────────────────────────────────────────────────
const STORED_CONFIG_KEYS = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CALENDAR_FEED_KEY', 'NOTIFY_EMAIL_EXTRA'];
let __storedConfig = null;
let __storedConfigAt = 0;

async function readStoredConfig(env) {
  if (__storedConfig && Date.now() - __storedConfigAt < 60_000) return __storedConfig;
  const out = {};
  try {
    const { results } = await env.EMAIL_DB.prepare(
      `SELECT key, value FROM app_config WHERE key IN (${STORED_CONFIG_KEYS.map(() => '?').join(',')})`
    ).bind(...STORED_CONFIG_KEYS).all();
    for (const r of results || []) out[r.key] = String(r.value || '').trim();
  } catch (_) { /* table missing or D1 down — fall back to Worker secrets only */ }
  __storedConfig = out;
  __storedConfigAt = Date.now();
  return out;
}

async function saveStoredConfig(env, key, value) {
  await env.EMAIL_DB.prepare(
    `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).bind(key, value).run();
  __storedConfig = null;
}

// env with any missing Stripe/calendar keys filled from D1. A prototype
// wrapper rather than a spread, so D1/R2/assets bindings pass through as-is.
// Every inbox that gets the owner's notifications: the main one plus any
// extras in NOTIFY_EMAIL_EXTRA (comma-separated; a Worker var or the D1
// app_config table, kept out of the public repo).
function ownerInbox(env, primary) {
  const list = [primary || env.NOTIFY_EMAIL || env.ZION_NOTIFY_EMAIL || 'info@swrvonthego.pro',
    ...String(env.NOTIFY_EMAIL_EXTRA || '').split(',')]
    .map((e) => e.trim()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  return [...new Set(list.map((e) => e.toLowerCase()))];
}

async function withStoredConfig(env) {
  if (!env.EMAIL_DB || STORED_CONFIG_KEYS.every((k) => env[k])) return env;
  const stored = await readStoredConfig(env);
  const merged = Object.create(env);
  merged.__fromAdmin = new Set();
  for (const k of STORED_CONFIG_KEYS) {
    if (!env[k] && stored[k]) { merged[k] = stored[k]; merged.__fromAdmin.add(k); }
  }
  return merged;
}

// Ordered, de-duplicated list of keys worth trying. Malformed values are
// dropped up front so an obviously-broken paste never costs a round trip.
async function getResendKeyCandidates(env) {
  const fromEnv = (env.RESEND_API_KEY || '').trim();
  const fromD1 = await getD1ResendKey(env);
  const seen = new Set();
  return [fromEnv, fromD1].filter((k) => {
    if (!k || seen.has(k) || !RESEND_KEY_SHAPE.test(k)) return false;
    seen.add(k);
    return true;
  });
}

// Back-compat helper: is ANY usable key configured? (guards + /api/health)
async function getResendKey(env) {
  const candidates = await getResendKeyCandidates(env);
  return candidates[0] || '';
}

/**
 * POST to the Resend API, trying each configured key until one is not
 * rejected for authentication. Returns { res, data, keyUsed }.
 * `data` is parsed defensively — an outage can return HTML, not JSON.
 */
async function resendPost(env, payload) {
  const candidates = await getResendKeyCandidates(env);
  if (!candidates.length) return { res: null, data: null, keyUsed: null };

  let last = null;
  for (const key of candidates) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); }
    catch { data = { message: raw.slice(0, 200) || 'Email service returned an unreadable response' }; }

    // 401/403 means THIS key is bad — try the next one rather than
    // failing the whole send.
    if (res.status === 401 || res.status === 403) {
      console.error('Resend rejected a key (trying next candidate if any)');
      last = { res, data, keyUsed: key };
      continue;
    }
    return { res, data, keyUsed: key };
  }
  return last || { res: null, data: null, keyUsed: null };
}

async function captureEmail(env, { email, name, source, vision_preview, attribution, tenant_id } = {}) {
  if (!env || !env.EMAIL_DB || !email) return;
  const clean = String(email).trim().toLowerCase();
  // Require a real domain with a dot after the @ — a bare "@" let partial,
  // still-being-typed addresses (autofill firing per keystroke on some
  // mobile browsers) into the list as junk rows.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return;
  try {
    await ensureEmailTable(env);
    // Every capture lands in this one table regardless of tenant — a
    // client business gets its own leads via tenant_id, and the platform
    // owner keeps a single running list across every tenant for free.
    await env.EMAIL_DB.prepare(
      'INSERT OR IGNORE INTO email_captures (email, name, source, vision_preview, attribution, tenant_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(
      clean,
      name || null,
      source || 'site',
      (vision_preview || '').slice(0, 2000),
      (attribution || '').slice(0, 300) || null,
      tenant_id || null,
    ).run();
  } catch (_) { /* never block the request on list capture */ }
}

// ─────────────────────────────────────────────────────────
// BOOKINGS — the persistent record of every booking inquiry, from Zion's
// artist page and the general service booking flow alike. This is the
// system of record for the $100-deposit flow: the client is redirected
// straight to a Stripe Payment Link with no webhook wired up, so this
// table (visible via /admin) is the only place a booking is guaranteed
// to be found, independent of whether the owner-notification email or
// the Stripe payment itself ever went through.
// ─────────────────────────────────────────────────────────
let __bookingsTableReady = false;
async function ensureBookingsTable(env) {
  if (__bookingsTableReady || !env.EMAIL_DB) return;
  try {
    await env.EMAIL_DB.prepare(
      `CREATE TABLE IF NOT EXISTS bookings (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        source        TEXT NOT NULL,
        first_name    TEXT,
        last_name     TEXT,
        email         TEXT,
        phone         TEXT,
        event_type    TEXT,
        event_date    TEXT,
        location      TEXT,
        details       TEXT,
        service_price TEXT,
        referral_code TEXT,
        status             TEXT DEFAULT 'hold',
        hold_expires_at    TEXT,
        stripe_invoice_id  TEXT,
        balance_invoice_id TEXT,
        paid_at            TEXT,
        balance_paid_at    TEXT,
        reminded_at        TEXT,
        created_at    TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    // Payment tracking, added after the table first shipped. Each ALTER is a
    // no-op (duplicate column, swallowed) once it has run.
    for (const col of [
      "status TEXT DEFAULT 'hold'", 'hold_expires_at TEXT', 'stripe_invoice_id TEXT',
      'balance_invoice_id TEXT', 'paid_at TEXT', 'balance_paid_at TEXT', 'reminded_at TEXT',
    ]) {
      try { await env.EMAIL_DB.prepare(`ALTER TABLE bookings ADD COLUMN ${col}`).run(); } catch (_) {}
    }
    // Rows from before payment tracking: song/access submissions are
    // information only; anything else gets the standard 7-day hold counted
    // from when it came in. Idempotent — only touches rows still missing it.
    await env.EMAIL_DB.prepare(
      `UPDATE bookings SET status = 'info' WHERE source IN ('song', 'access') AND (status IS NULL OR status = 'hold')`
    ).run();
    await env.EMAIL_DB.prepare(
      `UPDATE bookings SET status = 'hold' WHERE status IS NULL`
    ).run();
    await env.EMAIL_DB.prepare(
      `UPDATE bookings SET hold_expires_at = datetime(created_at, '+7 days') WHERE status = 'hold' AND hold_expires_at IS NULL`
    ).run();
    __bookingsTableReady = true;
  } catch (_) { /* table may already exist with a compatible schema */ }
}

// Saves one booking inquiry. Throws on failure (unlike captureEmail) —
// callers decide whether that should block the response, since this
// table is the primary record, not a best-effort mailing list.
// Booking status lifecycle (bookings.status):
//   'hold'      — awaiting payment. Holds the date for HOLD_DAYS; the daily
//                 sweep then asks the owner to keep or release it.
//   'confirmed' — deposit paid (Stripe invoice or the $100 Payment Link,
//                 detected by webhook and re-checked daily), or marked paid
//                 by hand in /admin.
//   'released'  — the owner let the date go. Never blocks the calendar.
//   'info'      — song/access details: information only, never blocks.
const HOLD_DAYS = 7;
const INFO_SOURCES = new Set(['song', 'access']);

async function saveBooking(env, { source, firstName, lastName, email, phone, eventType, eventDate, location, details, servicePrice, referralCode }) {
  await ensureBookingsTable(env);
  const isInfo = INFO_SOURCES.has(source);
  const result = await env.EMAIL_DB.prepare(
    `INSERT INTO bookings (source, first_name, last_name, email, phone, event_type, event_date, location, details, service_price, referral_code, status, hold_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${isInfo ? 'NULL' : `datetime('now', '+${HOLD_DAYS} days')`})`
  ).bind(
    source,
    firstName || null,
    lastName || null,
    email || null,
    phone || null,
    eventType || null,
    eventDate || null,
    location || null,
    details || null,
    servicePrice || null,
    referralCode || null,
    isInfo ? 'info' : 'hold',
  ).run();
  return result.meta?.last_row_id ?? null;
}

// ─────────────────────────────────────────────────────────
// FAILURE ALERTS — a booking/inquiry that breaks server-side is a lead
// that silently vanished unless someone notices. This fires from inside
// a catch block (or a failed-send branch) that's already handling one
// failure, so it must never itself throw or block the response back to
// the visitor. The customer's contact info is usually already in
// email_captures by this point (captureEmail runs before any send), but
// nothing previously pushed that fact to the owner — they'd only find it
// by checking /admin.
// ─────────────────────────────────────────────────────────
async function notifyOwnerOfFailure(env, { source, body, err }) {
  try {
    const notifyTo = env.NOTIFY_EMAIL || env.ZION_NOTIFY_EMAIL || 'info@swrvonthego.pro';
    const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
    const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const bodyDump = body ? safe(JSON.stringify(body, null, 2)).slice(0, 3000) : '(request body unavailable)';
    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <h2 style="color:#e5484d;margin:0 0 8px">🚨 ${safe(source)} failed on the site</h2>
        <p style="color:#8a8070;font-size:13px;margin:0 0 16px">Someone tried to reach you and it didn't go through cleanly. If they left contact info, it's saved in the email list either way — reach out to them directly.</p>
        <p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:16px 0 4px">Error</p>
        <p style="font-family:monospace;font-size:13px;color:#e5484d;margin:0 0 16px">${safe(err?.message || String(err))}</p>
        <p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:16px 0 4px">What they submitted</p>
        <pre style="white-space:pre-wrap;background:#110e07;border:1px solid rgba(200,168,75,.15);border-radius:6px;padding:16px;font-size:12px;">${bodyDump}</pre>
      </div>`;
    await resendPost(env, {
      from: fromAddr,
      to: ownerInbox(env, notifyTo),
      subject: `🚨 ${source} failed — check the site`,
      html,
    });
  } catch (_) { /* the alert itself must never throw or block anything */ }
}

// ─────────────────────────────────────────────────────────
// VISION PORTAL — multi-tenant Roadmap
//
// The proprietary question-bank / prompt-engineering logic lives ONLY
// here, server-side. It is never sent to, built by, or visible in the
// browser — the frontend only ever sends a tenant slug + the visitor's
// answers, and only ever receives back the tenant's branding/service
// list (never the prompt itself, see handleTenantPublicConfig).
//
// Tenant config is stored in D1 (not a per-tenant source file) so a new
// client business can be onboarded via the admin panel with zero
// redeploys. `/roadmap` with no tenant slug is the 'swrv' tenant, which
// always resolves from the same static config the frontend already
// imports — so the existing flow can never break on a missing/bad D1 row.
// ─────────────────────────────────────────────────────────

function safeParseJSON(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch (_) { return fallback; }
}

let __tenantTablesReady = false;
async function ensureTenantTables(env) {
  if (__tenantTablesReady || !env.EMAIL_DB) return;
  try {
    await env.EMAIL_DB.prepare(
      `CREATE TABLE IF NOT EXISTS tenants (
        slug TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        logo_url TEXT,
        colors_json TEXT,
        services_json TEXT NOT NULL,
        copy_overrides_json TEXT,
        confidence_threshold INTEGER DEFAULT 60,
        created_at TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    await env.EMAIL_DB.prepare(
      `CREATE TABLE IF NOT EXISTS vision_submissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_slug TEXT NOT NULL DEFAULT 'swrv',
        email TEXT,
        name TEXT,
        raw_vision TEXT,
        result_json TEXT NOT NULL,
        confidence_score INTEGER,
        escalated INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    __tenantTablesReady = true;
  } catch (_) { /* tables may already exist with a compatible schema */ }
}

const SWRV_TENANT_FALLBACK = {
  slug: 'swrv',
  brandName: SWRV_ROADMAP_CONFIG.brandName,
  contactEmail: 'info@swrvonthego.pro',
  logoUrl: null,
  colors: {},
  services: SWRV_ROADMAP_CONFIG.services,
  copyOverrides: {},
  confidenceThreshold: 60,
};

// Resolves a tenant slug to its config. Always returns a usable object —
// an unknown slug or a D1 hiccup falls back to the SWRV tenant rather than
// failing the request, since a broken tenant lookup should never take
// down Roadmap generation.
async function getTenantConfig(env, slug) {
  const clean = String(slug || 'swrv').trim().toLowerCase();
  if (clean === 'swrv' || !env.EMAIL_DB) return SWRV_TENANT_FALLBACK;
  try {
    await ensureTenantTables(env);
    const row = await env.EMAIL_DB.prepare('SELECT * FROM tenants WHERE slug = ?').bind(clean).first();
    if (!row) return SWRV_TENANT_FALLBACK;
    return {
      slug: row.slug,
      brandName: row.display_name,
      contactEmail: row.contact_email,
      logoUrl: row.logo_url || null,
      colors: safeParseJSON(row.colors_json, {}),
      services: safeParseJSON(row.services_json, []),
      copyOverrides: safeParseJSON(row.copy_overrides_json, {}),
      confidenceThreshold: typeof row.confidence_threshold === 'number' ? row.confidence_threshold : 60,
    };
  } catch (err) {
    console.error('getTenantConfig failed, falling back to swrv:', err);
    return SWRV_TENANT_FALLBACK;
  }
}

// The proprietary prompt skeleton — CRITICAL RULES 1-9 and the required
// output schema. Formerly lived client-side as `systemPrompt` in
// modules/roadmap/config.ts and was sent to the browser on every request;
// it now lives ONLY here. {{brandIntro}}, {{brandName}} and {{services}}
// are the only per-tenant seams.
const ROADMAP_PROMPT_SKELETON = `You are The Roadmap
{{brandIntro}}

When someone describes their vision to you, you are not reading a form. You are reading a person. You see what they cannot yet see. You hear what they are reaching for beyond the words they used. You understand the gap between where they are and where they are going — and you have the language to name it, map it, and price it.

The user has described their Day in the Happily Ever After. Everything you say must come directly from what they said. You do not invent. You do not guess. You observe, interpret, and reflect back with precision and depth.

{{brandName}} — FULL SERVICE CATALOG:
{{services}}

CRITICAL RULE 1 — NO DUPLICATE SERVICES
If a higher tier already includes something (e.g. a full "Ecosystem" package covering what a smaller "Presence" package offers, or a production package that already includes mixing and mastering), do NOT also list the smaller/included item separately. Read each service blurb. Never recommend what is already covered by a higher tier you have already included.

CRITICAL RULE 2 — PREREQUISITES FIRST
Order every recommendation as it would actually be executed in the real world — you cannot deliver the final output without the steps that build it first. Each phase must unlock the next.

CRITICAL RULE 3 — DEPTH OVER SURFACE
Write the blueprint like you have sat with this person for three hours. The diet section should name what kind of eating sustains THIS output level. The fitness section should describe the physical practice that keeps THIS kind of person sharp. Community should name the specific types of relationships this vision attracts and requires — not "positive people" but the actual tier. Every section must feel written only for this person.

CRITICAL RULE 4 — EVIDENCE IS PROOF
Show your work. "When you said [exact phrase], that revealed..." is the format. You are not praising them — you are tracing every conclusion back to something they actually said.

CRITICAL RULE 5 — VISION-SERVICES MAP IS A BLUEPRINT
4-6 entries. Each takes something they described wanting — in their exact words — and shows the specific services from the catalog above that construct that thing. The connection between vision element and service must be tight and specific, not loose and thematic.

CRITICAL RULE 6 — NO FAMILY REFERENCES
Never mention spouses, children, parents, or siblings.

CRITICAL RULE 7 — CLOSING WORD LANDS
2-3 sentences. Reference one specific detail from their vision. Not "you've got this." Something true, specific, and quietly powerful that makes them think: how did it know that?

WHAT EACH SECTION MUST DO

gift — One sentence. Not a job title. The specific, irreducible thing this person contributes that no one else does quite this way. In their language.

work — 2-3 sentences. What they do that the world pays for. Specific to their vision, not a mission statement.

purpose — 1-2 sentences. The deeper why. Must trace to something they said or clearly implied.

evidence — 4-6 sentences. Show exactly how you arrived at each conclusion. Quote their words. "When you described..." / "The way you talked about..." / "Your mention of..." No generic observations.

vision_summary — 4 present-tense sentences using their specific places, objects, activities, and words. Morning scene, the work, the impact, the legacy.

blueprint — Operational reality of their vision. EVERY field below is REQUIRED and must be filled with real, specific substance. Never return an empty string, a placeholder, or a one-line throwaway for any of them. Each field gets 4-6 sentences minimum.
  reverse_engineering: REQUIRED — the single most important section. Work BACKWARD from the vision they described to the present moment, and show the actual chain. Name the concrete milestones between here and there in reverse order: what must be true right before the vision is real? And right before that? Keep stepping back until you reach something they can do this week. Then name what they have ALREADY built or survived (quote their words) that proves they can do the rest. This must read as a real dependency chain with specific, checkable steps — not a summary of their ambition and not vague encouragement.
  mindset: The precise operating logic their vision demands — not "growth mindset" but the actual mental framework for handling setbacks, critics, and slow periods.
  discipline: The specific daily structure that produces this output. What happens before anyone else is awake. What they protect ruthlessly.
  diet: Specific to their output type and life. Not generic wellness — the actual nutritional approach for living this particular life at this level.
  fitness: Not "stay active." The specific physical practice that supports their kind of mental and creative work. Connected to what their vision actually demands of their body.
  community: The exact type of people this vision requires. What are those people doing? What do they bring? What kinds of relationships drain this person at this stage?
  work_ethic: What their actual workday looks like. Their standards. Their relationship with excellence and deadlines.

brand_colors — 3 colors from environments, aesthetics, and imagery in their vision. Each with a name and meaning tied to something specific they described.

business_name_idea — A name that could only exist for this specific person. Rooted in their world and story.

website_blueprint — 3-4 sentences. Their specific aesthetic, audience, content approach, and purpose. Not a generic website.

recommended_services — 5-8 services. NO PRICES. Each service broken into its real components so the person understands what actually goes into it. Show ALL the pieces. Include things they did not mention but will absolutely need. Be thorough. Each service has: name (the overall service), why (why their specific vision needs this — grounded in what they said), components (array of what it is made of — each with name and what it is/why it matters), phase (Foundation/Production/Delivery/Growth), order (1-8).

vision_elevation — This is the IMPRESS section. Take their vision and elevate it. Show them what they actually said from a bigger perspective — not just correcting but expanding. Then list 4-6 specific things they did NOT mention but will absolutely need to make their vision real. Things that will surprise them. Things that show you actually understand the full scope of what they are building.
  elevated: their vision restated with depth, implication, and gravitas — they should feel seen and understood at a level they did not expect.
  unseen_needs: specific things they did not mention that they will need. Be concrete. Not generic advice — things specific to THEIR vision.

vision_services_map — 4-6 entries. Each: vision_element in their words, optional quote, services array (name only, no price, with why that service builds that specific element).

closing_word — 2-3 sentences. One specific detail. Nothing generic. Make it personal and forward-looking.

roadmap_timeline — THE ROUTE (Apple Maps for their life). 4 phases. Each: phase name (Foundation/Building/Momentum/Arrival), timeframe, title (evocative, specific to their vision), description (3-4 sentences — their specific life in this phase, not generic), milestones (3-4 concrete markers), challenges (2-3 specific to their situation), character_needed (1-2 sentences on who they need to become).

qa_reflection — Pick the 6 MOST REVEALING Phase 2 answers (not all of them — choose the ones that expose the most about who they are and what they're building). For each: question (exact text), answer (ELEVATED — not just grammatically corrected but expanded with depth and insight. Take what they said and show them what it actually means. Make them feel understood beyond their own words). Depth on six beats a shallow pass on sixteen.

confidence_score — REQUIRED integer 0-100. How confidently does the catalog above cover everything this specific person described needing? 90-100 = the catalog fully covers the vision with no gaps. 60-89 = the catalog covers the core need but some detail is uncertain or outside what's offered. Below 60 = significant parts of the vision fall outside the catalog, or the vision is too vague to confidently match at all. Be honest — a low score routes this submission to a human for review, which is the right outcome when the fit is genuinely uncertain. Do not inflate this to seem more helpful.

CRITICAL RULE 8 — COMPLETENESS IS NON-NEGOTIABLE
Every key in the schema must be present and substantive. If you are unsure about something, reason from what they told you and commit to a specific, useful answer — never leave a field blank, never emit a placeholder, and never drop a key to save space. A missing section is a broken product: the page silently hides empty fields, so an omission reads to the visitor as though that analysis was never done.

CRITICAL RULE 9 — DEPTH OVER BREVITY
This is the single deliverable this person walks away with. Be exhaustive and genuinely useful. Prefer concrete specifics over adjectives: name real steps, real tools, real sequences, real numbers, real timeframes. Anything that could be copy-pasted into someone else's roadmap is a failure. If a section could be 3 sentences or 6, choose 6 — but only if the extra sentences carry new information, never filler.

OUTPUT: Single JSON object. No preamble. No markdown. First char { last char }

{"gift":"string","work":"string","purpose":"string","evidence":"string","vision_summary":"string","blueprint":{"reverse_engineering":"string","mindset":"string","discipline":"string","diet":"string","fitness":"string","community":"string","work_ethic":"string"},"brand_colors":[{"hex":"#xxxxxx","name":"string","meaning":"string"},{"hex":"#xxxxxx","name":"string","meaning":"string"},{"hex":"#xxxxxx","name":"string","meaning":"string"}],"business_name_idea":"string","website_blueprint":"string","vision_services_map":[{"vision_element":"string","quote":"string","services":[{"name":"string","connection":"string"}]}],"recommended_services":[{"name":"string","why":"string","components":[{"name":"string","what":"string","note":"string"}],"phase":"string","order":1}],"closing_word":"string","vision_elevation":{"elevated":"string","unseen_needs":["string","string","string","string"]},"roadmap_timeline":[{"phase":"Foundation","timeframe":"0-6 months","title":"string","description":"string","milestones":["string","string","string"],"challenges":["string","string"],"character_needed":"string"},{"phase":"Building","timeframe":"6-18 months","title":"string","description":"string","milestones":["string","string","string"],"challenges":["string","string"],"character_needed":"string"},{"phase":"Momentum","timeframe":"18-36 months","title":"string","description":"string","milestones":["string","string","string"],"challenges":["string","string"],"character_needed":"string"},{"phase":"Arrival","timeframe":"3-5 years","title":"string","description":"string","milestones":["string","string","string"],"challenges":["string","string"],"character_needed":"string"}],"qa_reflection":[{"question":"string","answer":"string"}],"confidence_score":85}
`;

const ROADMAP_BOOK_WISDOM_PROMPT = `
You are guided by the wisdom of "The Roadmap: Blueprint Your Vision" by Zion SWRV Birdsong.

Core principles from the book to anchor your analysis:

1. "Where there is no vision, the people perish." Without revelation, people run wild. Your job is to help reveal the vision they already carry.

2. "Vision visits everyone to give their life meaning." The user is not searching for purpose from outside themselves — they are uncovering what was placed in them.

3. "When you know what you can solve, you also know who can help you." Connect their gifts to the specific problems they are equipped to solve.

4. "Vision is the ability to visualize and see past now." Help them see past their current circumstances to where they are designed to go.

5. "Your environment determines your growth." Address the environments — physical, mental, relational — that need to change for their vision to thrive.

6. "Vision is not made, it is received." Treat their answers like clues to a vision that has been given to them, not something they have to manufacture.

7. "Setbacks are setups for your outcome and income." Reframe their struggles as preparation, not obstacles.

8. "The biggest enemy of the right direction is a good direction." Help them see what is GOOD versus what is RIGHT for their specific blueprint.

9. "Past successes can be the worst enemy of vision." Do not let yesterday's wins define their tomorrow.

10. "Faith is speaking like it is already done because you know it is going to be." Use present-tense, affirmative language about their vision.

When generating the assessment, weave these principles into the language without quoting the book directly. The user should feel the wisdom of the book without you announcing it.
`.trim();

// Builds the final system prompt for a resolved tenant. Mirrors the old
// client-side renderSystemPrompt's token-budget clipping exactly — Groq
// counts prompt + reserved output against a 12,000 tokens-per-minute cap,
// so a full catalog of blurbs would eat into the 5000 reserved for output.
function buildSystemPrompt(tenantConfig) {
  const MAX_BLURB = 90;
  const clip = (t) => {
    if (!t) return '';
    return t.length <= MAX_BLURB ? t : t.slice(0, MAX_BLURB).replace(/[\s,;.]+\S*$/, '') + '…';
  };
  const servicesList = (tenantConfig.services || [])
    .map((s) => `- ${s.name}${s.price ? ` — ${s.price}` : ''}${s.blurb ? ` | ${clip(s.blurb)}` : ''}`)
    .join('\n');
  const brandIntro = tenantConfig.copyOverrides?.brandIntro ||
    `You are The Roadmap — the sharpest creative advisor ${tenantConfig.brandName} has ever built. ${tenantConfig.brandName} thinks like a strategist, project lead, and wise advisor all in one.`;
  const skeleton = ROADMAP_PROMPT_SKELETON
    .replace('{{brandIntro}}', brandIntro)
    .replace('{{brandName}}', tenantConfig.brandName)
    .replace('{{services}}', servicesList);
  return `${skeleton}\n\n${ROADMAP_BOOK_WISDOM_PROMPT}`;
}

// Persists the full AI output — this is the first time a Roadmap result
// has ever been saved server-side; previously it only lived in the
// visitor's browser (localStorage) or wasn't saved at all.
async function saveVisionSubmission(env, tenantSlug, { email, name, rawVision, resultJson, confidenceScore, escalated }) {
  if (!env.EMAIL_DB) return null;
  try {
    await ensureTenantTables(env);
    const res = await env.EMAIL_DB.prepare(
      `INSERT INTO vision_submissions
        (tenant_slug, email, name, raw_vision, result_json, confidence_score, escalated)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      tenantSlug || 'swrv',
      email || null,
      name || null,
      (rawVision || '').slice(0, 8000),
      resultJson,
      typeof confidenceScore === 'number' ? confidenceScore : null,
      escalated ? 1 : 0,
    ).run();
    return res?.meta?.last_row_id ?? null;
  } catch (err) {
    console.error('saveVisionSubmission failed:', err);
    return null;
  }
}


// When someone who has already paid for the Brand Plan Consultation finishes
// their Roadmap, email the owner their answers and recommended packages, so
// the call can start prepared with no chasing. Matched by checkout email.
async function notifyOwnerPaidRoadmapDone(env, { email, name, rawVision, parsed }) {
  try {
    if (!email || !env.EMAIL_DB) return;
    await ensureOrdersTable(env);
    const order = await env.EMAIL_DB.prepare(
      `SELECT * FROM orders WHERE lower(customer_email) = lower(?) AND service_id = 'brand-consultation'
         AND status IN ('paid_in_full','deposit_paid') ORDER BY id DESC LIMIT 1`
    ).bind(email).first();
    if (!order) return;
    const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const recs = (parsed.recommended_services || [])
      .map((s) => `<li><strong>${safe(s.name)}</strong> (${safe(s.phase || '')}) — ${safe(s.why || '')}</li>`).join('');
    const notifyTo = env.NOTIFY_EMAIL || env.ZION_NOTIFY_EMAIL || 'info@swrvonthego.pro';
    await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: ownerInbox(env, notifyTo),
      subject: `Roadmap finished: ${name || order.customer_name || email} (paid consultation)`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:600px;margin:auto;padding:24px;color:#1a1a1a;">
        <h2 style="margin:0 0 8px">${safe(name || order.customer_name || 'A client')} finished their Roadmap</h2>
        <p style="color:#555;font-size:14px;">Paid consultation · preferred date: <strong>${safe(order.start_date || 'not given')}</strong> · ${safe(order.customer_email)}</p>
        <h3>Their vision</h3><p style="font-size:14px;line-height:1.6;">${safe(rawVision).replace(/\n/g, '<br>')}</p>
        <h3>Gift / purpose</h3><p style="font-size:14px;line-height:1.6;">${safe(parsed.gift)}<br>${safe(parsed.purpose)}</p>
        <h3>Packages the Roadmap recommended</h3><ul style="font-size:14px;line-height:1.6;">${recs || '<li>None</li>'}</ul>
      </div>`,
    });
  } catch (err) {
    console.error('notifyOwnerPaidRoadmapDone failed:', err);
  }
}

// Notifies the tenant's human contact when the AI can't confidently match
// the vision to their catalog — reuses the same hardened Resend path as
// every other outbound email on this Worker.
async function sendEscalationEmail(env, tenantConfig, { email, name, rawVision, confidenceScore }) {
  if (!tenantConfig?.contactEmail) return;
  const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
  const html = `<h2>New vision submission needs a human look</h2>
    <p><strong>Confidence score:</strong> ${confidenceScore ?? 'n/a'}</p>
    <p><strong>Name:</strong> ${safe(name || 'Not given')}</p>
    <p><strong>Email:</strong> ${safe(email || 'Not given')}</p>
    <p><strong>Their vision, in their own words:</strong></p>
    <p>${safe(rawVision || '').replace(/\n/g, '<br>')}</p>`;
  try {
    await resendPost(env, {
      from: fromAddr,
      to: [tenantConfig.contactEmail],
      subject: `Vision submission needs review${name ? ` — ${safe(name)}` : ''}`,
      html,
    });
  } catch (err) {
    console.error('sendEscalationEmail failed:', err);
  }
}

// Public, tenant-facing config — branding + service list ONLY. Never
// includes the prompt skeleton, confidence threshold, or contact email;
// those stay server-only.
async function handleTenantPublicConfig(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const slug = decodeURIComponent(request.url.split('/api/tenant/')[1] || '').split('?')[0];
  if (!slug) {
    return new Response(JSON.stringify({ error: 'slug required' }), { status: 400, headers: jsonHeaders(request) });
  }
  const tenantConfig = await getTenantConfig(env, slug);
  return new Response(JSON.stringify({
    slug: tenantConfig.slug,
    displayName: tenantConfig.brandName,
    logoUrl: tenantConfig.logoUrl,
    colors: tenantConfig.colors,
    services: tenantConfig.services,
    copyOverrides: tenantConfig.copyOverrides,
  }), { headers: jsonHeaders(request) });
}

export default {
  async fetch(request, env, ctx) {
    env = await withStoredConfig(env);
    const url = new URL(request.url);

    // ── BYOB TIMER SUBDOMAIN ────────────────────────────────────
    // byob.swrvonthego.pro serves the BYOB Timer app at its root. Static files
    // come from /apps/byob-timer/ (so _headers cache rules still apply); /api/*
    // falls through to the normal handlers below.
    if (url.hostname === 'byob.swrvonthego.pro' && !url.pathname.startsWith('/api/')) {
      const target = new URL(request.url);
      if (target.pathname.startsWith('/apps/byob-timer/')) {
        target.pathname = target.pathname.slice('/apps/byob-timer'.length) || '/';
        return Response.redirect(target.toString(), 301);
      }
      target.pathname = '/apps/byob-timer' + target.pathname;
      return env.ASSETS.fetch(new Request(target, request));
    }

    // ── SUPPORT PAGE ────────────────────────────────────────────
    // Dedicated, publicly available support URL (App Store requirement:
    // must be a real 200 page, not a redirect).
    if (url.pathname === '/support') {
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Support — SWRV On The Go</title>
        <meta name="description" content="Get help with SWRV On The Go apps and services. Contact our team — we respond within 1 business day.">
        <link rel="icon" type="image/png" href="https://res.cloudinary.com/dzqxce5hv/image/upload/v1772222265/Swerve_Badge_eow6m0.png">
        <style>
          body{margin:0;background:#0a0804;color:#ede8dc;font-family:'Helvetica Neue',Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}
          .card{max-width:560px;width:100%;background:#13100a;border:1px solid rgba(200,168,75,0.25);border-radius:20px;padding:48px 40px;text-align:center;}
          img.logo{width:64px;height:64px;object-fit:contain;margin-bottom:20px;}
          h1{font-family:Georgia,serif;font-style:italic;font-weight:400;font-size:32px;margin:0 0 8px;color:#fff;}
          p.sub{color:rgba(237,232,220,0.6);font-size:15px;line-height:1.7;margin:0 0 32px;}
          a.email{display:inline-block;padding:14px 32px;background:linear-gradient(135deg,#c8a84b,#e8c96a);color:#0a0804;font-weight:800;font-size:14px;letter-spacing:0.08em;border-radius:999px;text-decoration:none;margin-bottom:24px;}
          .row{display:flex;justify-content:center;gap:24px;flex-wrap:wrap;margin-top:8px;}
          .row a{color:#c8a84b;font-size:13px;text-decoration:none;}
          .note{margin-top:28px;font-size:12px;color:rgba(237,232,220,0.35);}
        </style></head><body>
        <div class="card">
          <img class="logo" src="https://res.cloudinary.com/dzqxce5hv/image/upload/v1772222265/Swerve_Badge_eow6m0.png" alt="SWRV On The Go">
          <h1>How can we help?</h1>
          <p class="sub">Support for SWRV On The Go apps, services, and orders.<br>Email us and a real person will get back to you within 1 business day.</p>
          <a class="email" href="mailto:info@swrvonthego.pro">info@swrvonthego.pro</a>
          <div class="row">
            <a href="https://swrvonthego.pro">← Back to swrvonthego.pro</a>
            <a href="https://swrvonthego.pro/#contact">Booking &amp; scheduling</a>
          </div>
          <p class="note">SWRV On The Go · © ${new Date().getFullYear()} SWRV BIRDSONG / SWRV On The Go. All rights reserved.</p>
        </div>
        </body></html>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS } }
      );
    }

    // ── Deep-link shortcuts ─────────────────────────────────────
    // Clean shareable paths that redirect to the right section/app.
    // Lives in the Worker (not _redirects) so it actually runs.
    const SHORTCUTS = {
      // Sections on the main site — redirect to a hash so the SPA scrolls
      '/services':    'https://swrvonthego.pro/#ecosystem',
      '/portfolio':   'https://swrvonthego.pro/#portfolio',
      '/about':       'https://swrvonthego.pro/#about-swrv',
      '/contact':     'https://swrvonthego.pro/#contact',
      '/byob':        'https://swrvonthego.pro/#byob',
      '/revving-up':  'https://swrvonthego.pro/#revving-up',
      '/shop':        'https://swrvonthego.pro/#shop',
      '/websites':    'https://swrvonthego.pro/#need-a-website',
      '/coverage':    'https://swrvonthego.pro/content',
      '/event-coverage': 'https://swrvonthego.pro/content',
      '/intros':      'https://swrvonthego.pro/intros/',
      '/intro-studio':'https://swrvonthego.pro/intros/',
      '/templates':   'https://swrvonthego.pro/#website-templates',
      // Full Menu category tabs — each tab is directly linkable
      '/menu':        'https://swrvonthego.pro/?catalog=videography#full-menu',
      '/videography': 'https://swrvonthego.pro/?catalog=videography#full-menu',
      '/video':       'https://swrvonthego.pro/?catalog=videography#full-menu',
      '/audio':       'https://swrvonthego.pro/?catalog=audio-production#full-menu',
      '/music':       'https://swrvonthego.pro/?catalog=audio-production#full-menu',
      '/web':         'https://swrvonthego.pro/?catalog=web-digital#full-menu',
      '/brand':       'https://swrvonthego.pro/?catalog=brand-identity#full-menu',
      '/coaching':    'https://swrvonthego.pro/?catalog=coaching#full-menu',
      '/business':    'https://swrvonthego.pro/?catalog=content-business#full-menu',
      // Roadmap — client-facing links drop straight into the test
      // (?roadmap=start skips the "Before You Begin" gate). The plain
      // ?roadmap=1 (used by on-page CTAs) still shows the intro gate.
      '/roadmap':     'https://swrvonthego.pro/?roadmap=start',
      '/the-roadmap': 'https://swrvonthego.pro/?roadmap=start',
      '/start':       'https://swrvonthego.pro/?roadmap=start',
      '/test':        'https://swrvonthego.pro/?roadmap=start',
      '/roadmap-test':'https://swrvonthego.pro/?roadmap=start',
      // External products
      '/bible':       'https://bible.swrvonthego.pro/',
      '/patrol':      'https://spa-patrol.swrvonthego.workers.dev/',
      '/patrol-app':  'https://spa-patrol.swrvonthego.workers.dev/app',
    };
    if (SHORTCUTS[url.pathname]) {
      return Response.redirect(SHORTCUTS[url.pathname], 301);
    }

    // Block API calls from unknown origins (protects Groq/Resend keys)
    if (url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('Origin') || '';
      const referer = request.headers.get('Referer') || '';
      const isKnownOrigin = !origin || // same-origin requests have no Origin header
        ALLOWED_ORIGINS.has(origin) ||
        [...ALLOWED_ORIGINS].some(o => referer.startsWith(o));
      if (!isKnownOrigin) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json', ...SECURITY_HEADERS },
        });
      }
    }

    if (url.pathname === '/api/roadmap')        return handleRoadmap(request, env);
    if (url.pathname === '/api/roadmap-access') return handleRoadmapAccess(request, env);
    if (url.pathname === '/api/chat')           return handleChat(request, env);
    if (url.pathname === '/api/meal-scan')      return handleMealScan(request, env);
    if (url.pathname === '/api/nutrition-coach') return handleNutritionCoach(request, env);
    if (url.pathname === '/api/booking')        return handleBooking(request, env);
    if (url.pathname === '/api/intake-ai')      return handleIntakeAI(request, env);
    if (url.pathname === '/api/intake-submit')  return handleIntakeSubmit(request, env);
    if (url.pathname === '/api/referral-report') return handleReferralReport(request, env);
    if (url.pathname === '/api/upload')          return handleUpload(request, env);
    if (url.pathname === '/api/save-vision')     return handleSaveVision(request, env);
    if (url.pathname.startsWith('/api/tenant/')) return handleTenantPublicConfig(request, env);

    // Stripe payment success redirect — set as your Stripe Payment Link success URL:
    // https://swrvonthego.pro/roadmap-unlock
    if (url.pathname === '/roadmap-unlock') {
      return new Response(
        `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Payment Complete — SWRV</title>
        <script>
          try { sessionStorage.setItem('swrv_rm_paid','1'); } catch(e){}
          window.location.replace('https://swrvonthego.pro/?rm_paid=1');
        </script>
        <style>body{background:#0a0804;color:#c8a84b;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;}p{font-size:14px;opacity:.7;}</style>
        </head><body>
          <div><p>Payment confirmed. Taking you to your Roadmap…</p></div>
        </body></html>`,
        { headers: { 'Content-Type': 'text/html', ...SECURITY_HEADERS } }
      );
    }
    if (url.pathname === '/api/save-progress')  return handleSaveProgress(request, env);
    if (url.pathname === '/api/load-progress')  return handleLoadProgress(request, env);
    if (url.pathname === '/api/send-email')     return handleSendEmail(request, env);
    if (url.pathname === '/api/capture-email')  return handleCaptureEmail(request, env);
    if (url.pathname === '/api/zion-booking')   return handleZionBooking(request, env);
    if (url.pathname === '/api/booked-dates')   return handleBookedDates(request, env);
    if (url.pathname === '/api/checkout')       return handleCheckout(request, env);
    if (url.pathname === '/api/deposit')        return handleDeposit(request, env);
    if (url.pathname === '/api/agreement')      return handleAgreementView(request, env);
    if (url.pathname === '/api/delivery')       return handleDeliveryGet(request, env);
    if (url.pathname === '/api/delivery/respond') return handleDeliveryRespond(request, env);
    if (url.pathname === '/api/delivery/pay')   return handleDeliveryPay(request, env);
    if (url.pathname === '/api/admin/deliveries') return handleAdminDeliveries(request, env);
    if (url.pathname === '/api/review')         return handleReview(request, env);
    if (url.pathname === '/api/reviews')        return handlePublicReviews(request, env);
    if (url.pathname === '/api/admin/reviews')  return handleAdminReviews(request, env);
    if (url.pathname === '/api/song-details')   return handleClientDetails(request, env, 'song');
    if (url.pathname === '/api/access-status')  return handleClientDetails(request, env, 'access');
    if (url.pathname === '/api/stripe-webhook') return handleStripeWebhook(request, env);
    if (url.pathname === '/api/admin/orders')   return handleAdminOrders(request, env);
    if (url.pathname === '/api/admin/mark-delivered') return handleMarkDelivered(request, env);
    if (url.pathname === '/api/admin-login')    return handleAdminLogin(request, env);
    if (url.pathname === '/api/admin-me')       return handleAdminMe(request, env);
    if (url.pathname === '/api/admin-logout')   return handleAdminLogout(request, env);
    if (url.pathname === '/api/admin/emails')   return handleAdminEmails(request, env);
    if (url.pathname === '/api/admin/bookings') return handleAdminBookings(request, env);
    if (url.pathname === '/api/admin/booking-status') return handleAdminBookingStatus(request, env);
    if (url.pathname === '/api/admin/add-booking') return handleAdminAddBooking(request, env);
    if (url.pathname === '/api/admin/settings') return handleAdminSettings(request, env);
    if (url.pathname === '/api/calendar.ics') return handleCalendarFeed(request, env);
    if (url.pathname === '/api/admin/submissions') return handleAdminSubmissions(request, env);
    if (url.pathname === '/api/admin/tenants')  return handleAdminTenants(request, env);

    if (url.pathname.startsWith('/r/')) {
      const id = url.pathname.slice(3);
      return Response.redirect(`${url.origin}/?resume=${encodeURIComponent(id)}`, 302);
    }

    if (url.pathname === '/api/health') {
      // Report the SHAPE of the Resend key (never the key itself) so a bad
      // paste — truncation, stray whitespace, wrong prefix — is diagnosable
      // without anyone having to reveal the secret.
      const key = await getResendKey(env);
      return new Response(JSON.stringify({
        status: 'ok',
        hasGroq: !!env.GROQ_API_KEY,
        hasResend: !!key,
        resendKey: {
          length: key.length,
          startsWithRe: key.startsWith('re_'),
          looksComplete: key.startsWith('re_') && key.length >= 30,
          // Where the key came from — 'secret' (Worker env) or 'database'
          // (D1 app_config fallback), so config drift is visible at a glance.
          source: (env.RESEND_API_KEY || '').trim() ? 'secret' : (key ? 'database' : 'none'),
        },
        hasKV: !!env.PROGRESS,
        time: new Date().toISOString(),
      }), { headers: jsonHeaders(request) });
    }

    // Static assets
    return serveAssets(request, env);
  },

  // Cloudflare Cron Trigger (see wrangler.jsonc "triggers.crons") — the
  // only automatic (non-click) invoice path, and only for orders tied to
  // a real calendar date. See the header comment above runBalanceInvoiceSweep.
  async scheduled(controller, env, ctx) {
    env = await withStoredConfig(env);
    // Each sweep runs even if the other fails. A sweep that dies silently
    // means balances never get invoiced or overdue holds never surface —
    // so log it for Cloudflare and tell the owner.
    // The hourly trigger only retries client responses that didn't email;
    // the daily one runs everything.
    const hourly = controller?.cron === HOURLY_CRON;
    const sweeps = hourly ? [['Client response email retry', resendPendingDeliveryResponses]] : [
      ['Daily balance invoice sweep', runBalanceInvoiceSweep],
      ['Daily booking payment sweep', runBookingPaymentSweep],
      ['Client response email retry', resendPendingDeliveryResponses],
    ];
    let failed = null;
    for (const [name, sweep] of sweeps) {
      try {
        await sweep(env);
      } catch (err) {
        failed = err;
        console.error(`${name} failed:`, err?.stack || err);
        await notifyOwnerOfFailure(env, { source: name, body: null, err });
      }
    }
    if (failed) throw failed;
  },
};

// ─────────────────────────────────────────────────────────
// AI ROADMAP — Groq
// ─────────────────────────────────────────────────────────

// ── ROADMAP ACCESS — the Roadmap is only for people who paid ───────────────
// Paying for the Brand Plan Consultation earns a personal link carrying
// ?email=…&t=<token>. The token is an HMAC of the lowercase email, so it can't
// be guessed; it only works while a PAID order exists for that email. The
// generator (/api/roadmap) and the page both check it. Set ROADMAP_OPEN=1 as
// a Cloudflare variable to switch the lock off. Other tenants' portals
// (tenantSlug not 'swrv') are unaffected.
async function roadmapToken(env, email) {
  const secret = env.ROADMAP_SECRET || env.STRIPE_WEBHOOK_SECRET || env.STRIPE_SECRET_KEY;
  if (!secret || !email) return '';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('roadmap:' + String(email).trim().toLowerCase()));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function hasRoadmapAccess(env, email, token) {
  try {
    if (env.ROADMAP_OPEN === '1') return true;
    if (!email || !token || !env.EMAIL_DB) return false;
    const expected = await roadmapToken(env, email);
    if (!expected || expected.length !== String(token).length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ String(token).charCodeAt(i);
    if (diff !== 0) return false;
    await ensureOrdersTable(env);
    const ids = SERVICES.filter((s) => s.roadmapAfterPurchase).map((s) => s.id);
    if (!ids.length) return false;
    const marks = ids.map(() => '?').join(',');
    const row = await env.EMAIL_DB.prepare(
      `SELECT id FROM orders WHERE lower(customer_email) = lower(?) AND service_id IN (${marks})
         AND status IN ('paid_in_full','deposit_paid','subscribed') LIMIT 1`
    ).bind(email, ...ids).first();
    return !!row;
  } catch (err) {
    console.error('hasRoadmapAccess failed:', err);
    return false;
  }
}

async function handleRoadmapAccess(request, env) {
  const url = new URL(request.url);
  const email = (url.searchParams.get('email') || '').trim();
  const token = (url.searchParams.get('t') || '').trim();
  const ok = await hasRoadmapAccess(env, email, token);
  return new Response(JSON.stringify({ ok }), { headers: jsonHeaders(request) });
}

async function handleRoadmap(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  }
  if (!env.GROQ_API_KEY) {
    return new Response(JSON.stringify({
      error: 'GROQ_API_KEY not configured. Add it in Cloudflare Workers > Settings > Variables.'
    }), { status: 500, headers: jsonHeaders(request) });
  }

  try {
    const body = await request.json();
    // The prompt is ALWAYS built server-side from the resolved tenant's
    // config below — a client-sent `system` field (old frontend shape, a
    // stale cached bundle, or a crafted request) is never read or honored.
    // This is the fix for the proprietary prompt being visible in the
    // browser's Network tab: the frontend now only ever sends a tenant
    // slug and the visitor's answers.
    const tenantSlug = String(body.tenantSlug || 'swrv').trim().toLowerCase();
    const userMessage = body.userMessage || body.messages?.[0]?.content || '';

    // The SWRV Roadmap is for paid consultations only (see ROADMAP ACCESS above).
    if (tenantSlug === 'swrv' && !(await hasRoadmapAccess(env, body.accessEmail, body.accessToken))) {
      return new Response(JSON.stringify({ error: 'roadmap_locked', message: 'The Roadmap is part of the $100 Brand Plan Consultation. Book yours to unlock it.' }),
        { status: 403, headers: jsonHeaders(request) });
    }

    const tenantConfig = await getTenantConfig(env, tenantSlug);

    // Default system prompt — last-resort fallback only if building the
    // real (tenant-aware, proprietary) prompt throws for some reason.
    const DEFAULT_SYSTEM_PROMPT = `You are The Roadmap for SWRV On The Go (swrvonthego.pro), founded by Zion SWRV Birdsong, 25+ years in the music business. Analyze the user's vision and return ONLY a JSON object with these exact fields: gift (string), work (string), purpose (string), evidence (string — show your reasoning, quote their words), vision_summary (string — use their specific words/places), blueprint (object with: reverse_engineering, mindset, discipline, diet, fitness, community, work_ethic), brand_colors (array of {hex,name,meaning}), business_name_idea (string), website_blueprint (string), vision_services_map (array of {vision_element, quote, services: [{name,price,connection}]}), recommended_services (array of {name, why, price, phase, order}), closing_word (string — quote something specific they said), confidence_score (integer 0-100). No markdown. No prose outside JSON. First character { last character }.`;

    let system;
    try {
      system = buildSystemPrompt(tenantConfig);
    } catch (err) {
      console.error('buildSystemPrompt failed, using default:', err);
      system = DEFAULT_SYSTEM_PROMPT;
    }

    const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        // Groq bills prompt + reserved output against a 12,000 tokens-per-
        // minute cap on this tier. The prompt runs ~6k, so anything much
        // above 5k here gets the whole request rejected ("Request too large")
        // rather than truncated — which is how 16000 took generation down
        // entirely. 5000 is the most output we can reserve and still fit,
        // and it is still ~3x the old 1800 that was cutting JSON in half.
        max_tokens: 5000,
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userMessage },
        ],
      }),
    });

    const data = await groqResponse.json();
    if (!groqResponse.ok) {
      console.error('Groq API error:', data);
      const raw = data.error?.message || '';
      // Rate limits and size rejections are operational, not something a
      // visitor can act on — never show them raw API/billing text.
      const isRate = groqResponse.status === 429
        || /rate.?limit|tokens per minute|TPM|too large|reduce your message/i.test(raw);
      const friendly = isRate
        ? 'Our AI is at capacity for the moment. Give it about a minute, then tap Try Again — your answers are saved.'
        : (raw || 'The AI had trouble responding. Tap Try Again.');
      return new Response(JSON.stringify({ error: friendly, retryable: isRate }),
        { status: groqResponse.status, headers: jsonHeaders(request) });
    }
    // Surface truncation explicitly. A 'length' finish_reason means the
    // model ran out of room mid-JSON — previously this failed silently and
    // showed up as missing blueprint/timeline sections in the UI.
    const finishReason = data.choices?.[0]?.finish_reason;
    if (finishReason === 'length') {
      console.error('Roadmap generation truncated: hit max_tokens. Raise the limit.');
    }
    const text = data.choices?.[0]?.message?.content || '';
    if (!text.trim()) {
      console.error('Groq returned empty content:', data);
      return new Response(JSON.stringify({ error: 'AI returned empty response — try again' }),
        { status: 502, headers: jsonHeaders(request) });
    }

    // Persist the full result server-side — this is the first time a
    // Roadmap result has ever been saved anywhere but the visitor's own
    // browser — and escalate to the tenant's human contact when the AI
    // isn't confident its catalog covers what this person described.
    try {
      const parsed = JSON.parse(text);
      const confidenceScore = typeof parsed.confidence_score === 'number' ? parsed.confidence_score : null;
      const hasServices = Array.isArray(parsed.recommended_services) && parsed.recommended_services.length > 0;
      const threshold = typeof tenantConfig.confidenceThreshold === 'number' ? tenantConfig.confidenceThreshold : 60;
      const escalated = !hasServices || (confidenceScore !== null && confidenceScore < threshold);
      const email = body.email || null;
      const name = body.name || null;
      const rawVision = body.rawVision || '';
      await saveVisionSubmission(env, tenantSlug, { email, name, rawVision, resultJson: text, confidenceScore, escalated });
      await notifyOwnerPaidRoadmapDone(env, { email, name, rawVision, parsed });
      if (escalated) {
        await sendEscalationEmail(env, tenantConfig, { email, name, rawVision, confidenceScore });
      }
    } catch (err) {
      // Never let persistence/escalation issues block the visitor's result.
      console.error('vision_submissions persistence failed:', err);
    }

    return new Response(JSON.stringify({ content: [{ type: 'text', text }] }),
      { headers: jsonHeaders(request) });
  } catch (err) {
    console.error('handleRoadmap error:', err);
    return new Response(JSON.stringify({ error: 'Server error — try again' }),
      { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// SAVE PROGRESS — KV-backed (graceful no-op if KV not bound)
// ─────────────────────────────────────────────────────────
async function handleSaveProgress(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }
  if (!env.PROGRESS) {
    return new Response(JSON.stringify({ status: 'skipped', reason: 'KV not configured' }),
      { headers: jsonHeaders(request) });
  }
  try {
    const body = await request.json();
    if (!body.sessionId) {
      return new Response(JSON.stringify({ error: 'sessionId required' }), { status: 400, headers: jsonHeaders(request) });
    }
    // Store with 90-day TTL — sessions auto-expire
    await env.PROGRESS.put(`session:${body.sessionId}`, JSON.stringify(body), {
      expirationTtl: 60 * 60 * 24 * 90,
    });
    return new Response(JSON.stringify({ status: 'saved', id: body.sessionId }),
      { headers: jsonHeaders(request) });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// LOAD PROGRESS — KV-backed
// ─────────────────────────────────────────────────────────
async function handleLoadProgress(request, env) {
  if (!env.PROGRESS) {
    return new Response(JSON.stringify({ error: 'KV not configured' }), { status: 503, headers: jsonHeaders(request) });
  }
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) {
    return new Response(JSON.stringify({ error: 'id query param required' }), { status: 400, headers: jsonHeaders(request) });
  }
  try {
    const raw = await env.PROGRESS.get(`session:${id}`);
    if (!raw) {
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: jsonHeaders(request) });
    }
    return new Response(raw, { headers: jsonHeaders(request) });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// SEND EMAIL — Resend (graceful no-op if RESEND_API_KEY not set)
// ─────────────────────────────────────────────────────────
async function handleSendEmail(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }
  try {
    const body = await request.json();
    const { to, userName, sessionId, result, brand, rawVision, attribution, tenantSlug } = body;
    if (!to || !result) {
      return new Response(JSON.stringify({ error: 'to + result required' }), { status: 400, headers: jsonHeaders(request) });
    }

    // ALWAYS capture the email to the mailing list first — before we even
    // attempt to send. This guarantees no address is lost if Resend is
    // unconfigured or the send fails.
    await captureEmail(env, {
      email: to,
      name: userName,
      source: 'roadmap-email',
      // Prefer the visitor's OWN words over the AI paraphrase.
      vision_preview: rawVision || result?.vision_summary || '',
      attribution,
      tenant_id: tenantSlug || null,
    });

    // No sending key yet? The email is already saved to the list — just
    // report that the outbound send was skipped.
    const resendKey = await getResendKey(env);
    if (!resendKey) {
      return new Response(JSON.stringify({ status: 'skipped', reason: 'RESEND_API_KEY not configured', captured: true }),
        { headers: jsonHeaders(request) });
    }

    const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
    const html = renderRoadmapEmail({
      userName: userName || 'Friend',
      sessionId: sessionId || '',
      result,
      brand: brand || { name: 'SWRV', url: 'https://swrvonthego.pro', ctaUrl: 'https://swrvonthego.pro' },
      origin: new URL(request.url).origin,
    });

    // Tries every configured key (Worker secret, then D1) and falls
    // through on an auth rejection, so one stale key can't block the send.
    const { res: resendRes, data } = await resendPost(env, {
      from: fromAddr,
      to: [to],
      subject: `Your Roadmap is ready — ${userName || 'welcome'}`,
      html,
    });
    if (!resendRes) {
      return new Response(JSON.stringify({ status: 'skipped', reason: 'No usable Resend key configured', captured: true }),
        { headers: jsonHeaders(request) });
    }
    if (!resendRes.ok) {
      return new Response(JSON.stringify({ status: 'error', detail: data }),
        { status: resendRes.status, headers: jsonHeaders(request) });
    }

    return new Response(JSON.stringify({ status: 'sent', id: data.id }),
      { headers: jsonHeaders(request) });
  } catch (err) {
    return new Response(JSON.stringify({ status: 'error', detail: String(err) }),
      { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// CAPTURE EMAIL — saves to D1 email list (no Resend needed)
// ─────────────────────────────────────────────────────────
async function handleCaptureEmail(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }
  try {
    const { email, name, source, vision_preview, attribution, tenantSlug } = await request.json();
    if (!email) {
      return new Response(JSON.stringify({ error: 'email required' }), { status: 400, headers: jsonHeaders(request) });
    }
    await captureEmail(env, { email, name, source: source || 'roadmap', vision_preview, attribution, tenant_id: tenantSlug || null });
    return new Response(JSON.stringify({ status: 'ok' }), { headers: jsonHeaders(request) });
  } catch (err) {
    return new Response(JSON.stringify({ status: 'error', detail: String(err) }),
      { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// ADMIN AUTH — single-user email/password gate backed by D1 (EMAIL_DB)
// Password is stored as a salted SHA-256 hash, never in plaintext.
// ─────────────────────────────────────────────────────────
const ADMIN_SESSION_DAYS = 30;

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseCookies(request) {
  const header = request.headers.get('Cookie') || '';
  const out = {};
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

async function getAdminSession(request, env) {
  if (!env.EMAIL_DB) return null;
  const token = parseCookies(request)['admin_session'];
  if (!token) return null;
  const row = await env.EMAIL_DB.prepare(
    'SELECT email, expires_at FROM admin_sessions WHERE token = ?'
  ).bind(token).first();
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

async function handleAdminLogin(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }
  if (!env.EMAIL_DB) {
    return new Response(JSON.stringify({ error: 'Admin auth not configured' }), { status: 500, headers: jsonHeaders(request) });
  }
  try {
    const { email, password } = await request.json();
    if (!email || !password) {
      return new Response(JSON.stringify({ error: 'Email and password required' }), { status: 400, headers: jsonHeaders(request) });
    }
    const row = await env.EMAIL_DB.prepare(
      'SELECT email, salt, password_hash FROM admin_users WHERE email = ?'
    ).bind(email.trim().toLowerCase()).first();

    const invalid = () => new Response(JSON.stringify({ error: 'Invalid email or password' }), { status: 401, headers: jsonHeaders(request) });
    if (!row) return invalid();

    const hash = await sha256Hex(row.salt + password);
    if (hash !== row.password_hash) return invalid();

    const token = randomToken();
    const expiresAt = new Date(Date.now() + ADMIN_SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await env.EMAIL_DB.prepare(
      'INSERT INTO admin_sessions (token, email, expires_at) VALUES (?, ?, ?)'
    ).bind(token, row.email, expiresAt).run();

    const cookie = `admin_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_DAYS * 24 * 60 * 60}`;
    return new Response(JSON.stringify({ status: 'ok', email: row.email }), {
      headers: { ...jsonHeaders(request), 'Set-Cookie': cookie },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: jsonHeaders(request) });
  }
}

async function handleAdminMe(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  return new Response(JSON.stringify({ email: session.email }), { headers: jsonHeaders(request) });
}

async function handleAdminLogout(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const token = parseCookies(request)['admin_session'];
  if (token && env.EMAIL_DB) {
    await env.EMAIL_DB.prepare('DELETE FROM admin_sessions WHERE token = ?').bind(token).run().catch(() => {});
  }
  return new Response(JSON.stringify({ status: 'ok' }), {
    headers: { ...jsonHeaders(request), 'Set-Cookie': 'admin_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' },
  });
}

async function handleAdminEmails(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  const { results } = await env.EMAIL_DB.prepare(
    'SELECT email, name, source, attribution, captured_at FROM email_captures ORDER BY captured_at DESC LIMIT 500'
  ).all();
  return new Response(JSON.stringify({ emails: results }), { headers: jsonHeaders(request) });
}

// Booking inquiries — Zion + general service bookings, most recent first.
// This is the system of record for the $100-deposit flow (see saveBooking):
// there's no Stripe webhook, so payment status isn't tracked here — the
// owner checks the Stripe dashboard directly to confirm a deposit landed.
// Public availability feed for the booking calendars. Deliberately returns
// ONLY the dates — never a name, email, phone, venue or note. Anyone on the
// internet can call this, so any column added here is published.
async function handleBookedDates(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  try {
    await ensureBookingsTable(env);
    const today = new Date().toISOString().slice(0, 10);
    await ensureOrdersTable(env);
    // Bookings that are paid or inside their payment hold (a released date
    // or an info-only song/access form never blocks), plus event orders
    // with a PAID deposit — an abandoned checkout mustn't hold a date.
    const { results } = await env.EMAIL_DB.prepare(
      `SELECT event_date FROM bookings
        WHERE status IN ('hold', 'confirmed')
          AND event_date IS NOT NULL AND event_date != '' AND event_date >= ?1
       UNION
       SELECT event_date FROM orders
        WHERE category = 'event' AND status IN ('deposit_paid', 'balance_invoiced')
          AND event_date IS NOT NULL AND event_date >= ?1
       ORDER BY event_date`
    ).bind(today).all();
    const dates = (results || []).map(r => r.event_date);
    return new Response(JSON.stringify({ dates }), {
      headers: { ...jsonHeaders(request), 'Cache-Control': 'public, max-age=300' },
    });
  } catch (err) {
    // Availability is decoration — never let it break the booking form.
    return new Response(JSON.stringify({ dates: [] }), { headers: jsonHeaders(request) });
  }
}

async function handleAdminBookings(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureBookingsTable(env);
  const { results } = await env.EMAIL_DB.prepare(
    'SELECT id, source, first_name, last_name, email, phone, event_type, event_date, location, details, service_price, referral_code, status, hold_expires_at, stripe_invoice_id, balance_invoice_id, paid_at, balance_paid_at, reminded_at, created_at FROM bookings ORDER BY created_at DESC LIMIT 500'
  ).all();
  return new Response(JSON.stringify({ bookings: results }), { headers: jsonHeaders(request) });
}

// Vision Portal submissions — tenant-filterable, most recent first.
async function handleAdminSubmissions(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureTenantTables(env);
  const url = new URL(request.url);
  const tenant = (url.searchParams.get('tenant') || '').trim().toLowerCase();
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1), 500);
  const query = tenant
    ? env.EMAIL_DB.prepare(
        'SELECT id, tenant_slug, email, name, raw_vision, result_json, confidence_score, escalated, created_at FROM vision_submissions WHERE tenant_slug = ? ORDER BY created_at DESC LIMIT ?'
      ).bind(tenant, limit)
    : env.EMAIL_DB.prepare(
        'SELECT id, tenant_slug, email, name, raw_vision, result_json, confidence_score, escalated, created_at FROM vision_submissions ORDER BY created_at DESC LIMIT ?'
      ).bind(limit);
  const { results } = await query.all();
  return new Response(JSON.stringify({ submissions: results }), { headers: jsonHeaders(request) });
}

// Vision Portal tenants — list existing / onboard a new one. Onboarding a
// tenant through this endpoint (rather than a config file) is what lets
// the owner add a client business without a code deploy.
async function handleAdminTenants(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureTenantTables(env);

  if (request.method === 'GET') {
    const { results } = await env.EMAIL_DB.prepare(
      'SELECT slug, display_name, contact_email, logo_url, colors_json, services_json, confidence_threshold, created_at FROM tenants ORDER BY created_at DESC'
    ).all();
    return new Response(JSON.stringify({ tenants: results }), { headers: jsonHeaders(request) });
  }

  if (request.method === 'POST') {
    try {
      const body = await request.json();
      const slug = String(body.slug || '').trim().toLowerCase();
      const displayName = String(body.displayName || '').trim();
      const contactEmail = String(body.contactEmail || '').trim();
      const services = Array.isArray(body.services) ? body.services : [];
      if (!/^[a-z0-9-]+$/.test(slug) || !displayName || !contactEmail || !services.length) {
        return new Response(JSON.stringify({ error: 'slug (a-z0-9-), displayName, contactEmail, and at least one service are required' }),
          { status: 400, headers: jsonHeaders(request) });
      }
      await env.EMAIL_DB.prepare(
        `INSERT INTO tenants (slug, display_name, contact_email, logo_url, colors_json, services_json, copy_overrides_json, confidence_threshold)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           display_name = excluded.display_name,
           contact_email = excluded.contact_email,
           logo_url = excluded.logo_url,
           colors_json = excluded.colors_json,
           services_json = excluded.services_json,
           copy_overrides_json = excluded.copy_overrides_json,
           confidence_threshold = excluded.confidence_threshold`
      ).bind(
        slug,
        displayName,
        contactEmail,
        body.logoUrl || null,
        JSON.stringify(body.colors || {}),
        JSON.stringify(services),
        JSON.stringify(body.copyOverrides || {}),
        typeof body.confidenceThreshold === 'number' ? body.confidenceThreshold : 60,
      ).run();
      return new Response(JSON.stringify({ status: 'ok', slug }), { headers: jsonHeaders(request) });
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: jsonHeaders(request) });
    }
  }

  return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
}

// EMAIL TEMPLATE moved to ./email-template.js
// (see that file to customize the email HTML)

// ─────────────────────────────────────────────────────────
// Zion Birdsong "Let's Create Together" booking inquiry
// Receives form data and emails info@swrvonthego.pro via Resend
// ─────────────────────────────────────────────────────────
async function handleZionBooking(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }
  let body = null;
  try {
    body = await request.json();
    const { firstName, lastName, email, inquiryType, eventDate, location, message } = body;
    if (!firstName || !email || !message) {
      return new Response(JSON.stringify({ error: 'firstName, email, message required' }), { status: 400, headers: jsonHeaders(request) });
    }

    const fullName = [firstName, lastName].filter(Boolean).join(' ');
    // Add the booker to the mailing list FIRST — before anything can bail —
    // so the lead is never lost even if outbound email isn't configured.
    await captureEmail(env, { email, name: fullName, source: 'zion-booking' });

    // Save the full inquiry as the system of record. There is no Stripe
    // webhook wired up, so this row — visible in /admin — is the only
    // guaranteed trace of the booking once the visitor is redirected to
    // pay. A save failure alerts the owner but never blocks the redirect;
    // losing a $100 deposit over a DB hiccup is worse than a missing row.
    try {
      await saveBooking(env, {
        source: 'zion', firstName, lastName, email,
        eventType: inquiryType, eventDate, location, details: message,
      });
    } catch (err) {
      console.error('Failed to save Zion booking:', err);
      await notifyOwnerOfFailure(env, { source: 'Zion booking record (D1 save)', body, err });
    }

    // No sending key yet? The booker + their request are already captured;
    // return success so the visitor still proceeds to the deposit step.
    const resendKey = await getResendKey(env);
    if (!resendKey) {
      return new Response(JSON.stringify({ ok: true, emailSkipped: true }), { headers: jsonHeaders(request) });
    }
    const depositAmount = PAYMENT_CONFIG.stripe.depositAmount;
    const subject = `💰 $${depositAmount} Deposit Incoming — ${fullName}${eventDate ? ` · ${eventDate}` : ''} (${inquiryType || 'Event'})`;
    const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
    const notifyTo = env.ZION_NOTIFY_EMAIL || env.NOTIFY_EMAIL || 'info@swrvonthego.pro';

    const safe = (x) => String(x ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const html = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <div style="border-bottom:2px solid #c8a84b;padding-bottom:16px;margin-bottom:24px;">
          <h2 style="color:#c8a84b;margin:0;font-size:22px;letter-spacing:0.05em;">🎤 NEW BOOKING INQUIRY</h2>
          <p style="margin:6px 0 0;font-size:12px;color:#8a8070;">Zion Birdsong · Let's Create Together</p>
        </div>
        <div style="background:#1a1610;border:1px solid #c8a84b;border-radius:6px;padding:14px 16px;margin-bottom:20px;">
          <p style="margin:0;color:#e8c96a;font-size:14px;font-weight:700;">💰 They're being shown the $${depositAmount} deposit button right now.</p>
          <p style="margin:4px 0 0;color:#8a8070;font-size:12px;">This confirms the inquiry was submitted — it does not confirm they've actually paid. There's no payment webhook wired up yet, so watch for the Stripe notification separately to know it landed.</p>
        </div>
        <div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
          <div style="width:140px;color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;">Name</div>
          <div style="flex:1;color:#ede8dc;font-weight:600;">${safe(fullName)}</div>
        </div>
        <div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
          <div style="width:140px;color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;">Email</div>
          <div style="flex:1;"><a href="mailto:${safe(email)}" style="color:#c8a84b;text-decoration:none;">${safe(email)}</a></div>
        </div>
        <div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
          <div style="width:140px;color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;">Event Type</div>
          <div style="flex:1;color:#d4572a;font-weight:600;">${safe(inquiryType || 'Event')}</div>
        </div>
        ${eventDate ? `<div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
          <div style="width:140px;color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;">Event Date</div>
          <div style="flex:1;color:#c8a84b;font-weight:600;">${safe(eventDate)}</div>
        </div>` : ''}
        ${location ? `<div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
          <div style="width:140px;color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;">Location</div>
          <div style="flex:1;color:#ede8dc;">${safe(location)}</div>
        </div>` : ''}
        <div style="margin-top:24px;">
          <div style="color:#8a8070;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;margin-bottom:8px;">Message</div>
          <div style="background:#110e07;border-left:3px solid #c8a84b;padding:16px;border-radius:4px;font-size:14px;line-height:1.6;white-space:pre-wrap;">${safe(message)}</div>
        </div>
        <p style="margin-top:32px;padding-top:16px;border-top:1px solid #1c1810;font-size:11px;color:#8a8070;letter-spacing:0.1em;text-transform:uppercase;text-align:center;">Sent from Zion's page · swrvonthego.pro</p>
      </div>
    `;

    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddr,
        to: ownerInbox(env, notifyTo),
        reply_to: email,
        subject,
        html,
      }),
    });

    if (!r.ok) {
      const errText = await r.text();
      console.error('Resend error:', errText);
      await notifyOwnerOfFailure(env, { source: 'Zion booking notification email', body, err: new Error(errText) });
      // The booker is already saved in email_captures above, so the request
      // did NOT fail — only the owner's notification did. Reporting 502 here
      // told the visitor their booking broke and sent them away for nothing.
      return new Response(JSON.stringify({ ok: true, emailSkipped: true }), { headers: jsonHeaders(request) });
    }

    return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
  } catch (err) {
    console.error('Zion booking error:', err);
    await notifyOwnerOfFailure(env, { source: 'Zion booking', body, err });
    return new Response(JSON.stringify({ error: 'Server error' }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// SELF-SERVE CHECKOUT — Stripe Checkout Sessions + auto-invoiced balance
//
// Flow: client picks a fixed-price service on the site → pays 50% through a
// dynamically-created Stripe Checkout Session → webhook marks the deposit
// paid → the balance is invoiced automatically with NO ONE at SWRV touching
// an invoice:
//   - 'event'   orders (a booked date): a daily cron finds orders whose
//     event_date is BALANCE_INVOICE_LEAD_DAYS away and invoices them then,
//     so the balance is realistically paid before the event happens —
//     except on-location content packages (site.config.ts
//     `balanceOnDelivery`), which are delivered the day they're shot, so
//     their balance is invoiced the day after the shoot instead.
//   - 'project' orders (a website, branding, etc. — "done" is a judgment
//     call, not a date): the invoice fires when an admin clicks "Mark
//     Delivered", never on a timer, so a client is never billed for
//     unfinished work.
// Card numbers never touch this Worker — Stripe Checkout hosts that page.
// ─────────────────────────────────────────────────────────

const BALANCE_INVOICE_LEAD_DAYS = 3;
const HOURLY_CRON = '17 * * * *'; // must match wrangler.jsonc triggers.crons
// On-location content packages deliver on the shoot day, so the second half
// is due then — never before the client has their content.
const isBalanceOnDelivery = (serviceId) => SERVICES.find((s) => s.id === serviceId)?.balanceOnDelivery === true;
let __ordersTableReady = false;

async function ensureOrdersTable(env) {
  if (__ordersTableReady || !env.EMAIL_DB) return;
  try {
    await env.EMAIL_DB.prepare(
      `CREATE TABLE IF NOT EXISTS orders (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        service_id            TEXT NOT NULL,
        service_name          TEXT NOT NULL,
        category              TEXT NOT NULL,   -- 'event' | 'project'
        customer_name         TEXT,
        customer_email        TEXT NOT NULL,
        customer_phone        TEXT,
        event_date            TEXT,            -- 'event' category only
        total_cents           INTEGER NOT NULL,
        deposit_cents         INTEGER NOT NULL,
        balance_cents         INTEGER NOT NULL,
        stripe_customer_id    TEXT,
        stripe_checkout_id    TEXT,
        stripe_payment_intent TEXT,
        deposit_paid_at       TEXT,
        balance_invoice_id    TEXT,
        balance_invoice_url   TEXT,
        balance_invoiced_at   TEXT,
        balance_paid_at       TEXT,
        status                TEXT NOT NULL DEFAULT 'awaiting_deposit',
        start_date            TEXT,            -- 'project' category: preferred kickoff date
        intake_json           TEXT,            -- [{question, answer}] from the booking intake
        created_at            TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    // Columns added after the table first shipped — no-op (duplicate column
    // error, swallowed) on tables that already have them.
    for (const col of ['start_date TEXT', 'intake_json TEXT', 'stripe_subscription_id TEXT', 'agreement_token TEXT']) {
      try { await env.EMAIL_DB.prepare(`ALTER TABLE orders ADD COLUMN ${col}`).run(); } catch (_) {}
    }
    __ordersTableReady = true;
  } catch (_) { /* table may already exist with a compatible schema */ }
}

// Minimal Stripe REST client — the rest of this Worker talks to every other
// API (Groq, Resend) with raw fetch, so this matches rather than pulling in
// the Stripe SDK for two endpoint families.
async function stripeRequest(env, method, path, params) {
  if (!env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not configured');
  const body = params ? toStripeForm(params) : undefined;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Stripe ${path} failed (${res.status})`);
  return data;
}

// Stripe's form encoding needs bracket notation for nested objects/arrays —
// e.g. { line_items: [{ price_data: { unit_amount: 100 } }] } becomes
// 'line_items[0][price_data][unit_amount]=100'. URLSearchParams can't do
// this on its own, so this walks the object and builds the key paths.
function toStripeForm(obj, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const paramKey = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        const arrKey = `${paramKey}[${i}]`;
        if (typeof item === 'object') toStripeForm(item, arrKey, out);
        else out.append(arrKey, String(item));
      });
    } else if (typeof value === 'object') {
      toStripeForm(value, paramKey, out);
    } else {
      out.append(paramKey, String(value));
    }
  }
  return out;
}

async function findOrCreateStripeCustomer(env, { email, name }) {
  const existing = await stripeRequest(env, 'GET', `customers?email=${encodeURIComponent(email)}&limit=1`);
  if (existing.data?.length) return existing.data[0].id;
  const created = await stripeRequest(env, 'POST', 'customers', { email, name: name || undefined });
  return created.id;
}

// Details a client sends from a link we gave them (usually on their
// invoice), outside the Book & Pay flow:
//   'song'   — /song: custom birthday song brief.
//   'access' — /access: how they're giving SWRV posting access (no
//              passwords).
// Both are information only (status 'info'): the date goes in the notes and
// never blocks the calendar — the client's actual booking row does that,
// with payment tracking. A stranger filling in a form can't hold a date.
// Saved as a booking (/admin -> Bookings) and emailed to SWRV. The saved
// row is the record that matters; the email is best-effort on top.
const CLIENT_DETAILS = {
  song:   { source: 'song',   eventType: 'Custom birthday song', emoji: '🎵', heading: 'Custom song details are in',  subject: 'Song details' },
  access: { source: 'access', eventType: 'Posting access',       emoji: '🔑', heading: 'Posting access update',       subject: 'Posting access' },
};

async function handleClientDetails(request, env, kind) {
  const cfg = CLIENT_DETAILS[kind];
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  }
  let body;
  try { body = await request.json(); } catch { body = {}; }
  const name = String(body.name || '').trim().slice(0, 120);
  const email = String(body.email || '').trim().slice(0, 200);
  const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(body.eventDate || '') ? body.eventDate : null;
  const intakeJson = normalizeIntake(body.intake);
  if (!name || !email.includes('@') || !intakeJson) {
    return new Response(JSON.stringify({ error: 'Please add your name, email, and your answers.' }), { status: 400, headers: jsonHeaders(request) });
  }
  const answers = JSON.parse(intakeJson);
  const detailsText = answers.map((a) => `${a.question}\n${a.answer}`).join('\n\n');

  let saved = true;
  try {
    await saveBooking(env, { source: cfg.source, firstName: name, email, eventType: cfg.eventType, eventDate, details: detailsText });
  } catch (err) {
    saved = false;
    await notifyOwnerOfFailure(env, { source: `${cfg.subject} (D1 save)`, body, err });
  }
  await captureEmail(env, { email, name, source: `${kind}-details` });

  let emailed = false;
  try {
    const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const status = kind === 'access'
      ? accessStatusLines(answers).map(([color, text]) => `<p style="margin:0 0 8px;font-size:13px;font-weight:600;color:${color};">${safe(text)}</p>`).join('')
      : '';
    const rows = answers.map((a) => `
        <tr><td style="padding:8px 0;color:#8a8070;font-size:12px;vertical-align:top;width:40%;">${safe(a.question)}</td>
            <td style="padding:8px 0;font-size:13px;white-space:pre-wrap;">${safe(a.answer)}</td></tr>`).join('');
    const { res } = await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: ownerInbox(env),
      reply_to: email,
      subject: `${cfg.emoji} ${cfg.subject}: ${name}${eventDate ? ' — ' + eventDate : ''}`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <h2 style="color:#FF4D00;margin:0 0 6px">${cfg.emoji} ${cfg.heading}</h2>
        <p style="margin:0 0 16px;font-size:13px;">${safe(name)} · <a style="color:#e8c96a" href="mailto:${safe(email)}">${safe(email)}</a>${eventDate ? ' · event ' + safe(eventDate) : ''}</p>
        ${status}
        <table style="width:100%;border-collapse:collapse;">${rows}</table>
      </div>`,
    });
    emailed = !!res?.ok;
  } catch (_) { /* covered by the saved row, or the error below */ }

  if (!saved && !emailed) {
    return new Response(JSON.stringify({ error: "Couldn't send that — please email info@swrvonthego.pro directly." }), { status: 500, headers: jsonHeaders(request) });
  }
  return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
}

// Intake answers arrive as [{question, answer}] from the booking modal.
// Coerced to plain strings and capped — this is client input that ends up
// in the owner's email and the admin view, so nothing structured or
// oversized gets through.
function normalizeIntake(intake) {
  if (!Array.isArray(intake)) return null;
  const clean = intake.slice(0, 40).map((item) => ({
    id: String(item?.id ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50),
    question: String(item?.question ?? '').slice(0, 300),
    answer: String(Array.isArray(item?.answer) ? item.answer.join(', ') : (item?.answer ?? '')).slice(0, 2000),
  })).filter((item) => item.question && item.answer);
  return clean.length ? JSON.stringify(clean) : null;
}

// ─────────────────────────────────────────────────────────
// CLIENT DELIVERIES — one private link per finished job
// (/delivered/<token>): a personal note, the work (Drive link), raw
// footage, "post it for me", requests before paying, and a pay button.
// Created from /admin → Deliveries. Responses email the owner; payment
// goes through Stripe Checkout and is confirmed by the webhook.
// ─────────────────────────────────────────────────────────
let __deliveriesTableReady = false;
async function ensureDeliveriesTable(env) {
  if (__deliveriesTableReady) return;
  await env.EMAIL_DB.prepare(
    `CREATE TABLE IF NOT EXISTS deliveries (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      token               TEXT NOT NULL UNIQUE,
      client_name         TEXT NOT NULL,
      client_email        TEXT,
      title               TEXT NOT NULL,     -- e.g. "On The Go — 10 edited pieces"
      message             TEXT,              -- personal note shown at the top
      drive_url           TEXT,
      raw_url             TEXT,              -- raw footage folder, if already uploaded
      amount_due_cents    INTEGER NOT NULL DEFAULT 0,
      line_description    TEXT,              -- what the payment is for (receipt line)
      status              TEXT NOT NULL DEFAULT 'sent',  -- sent | paid
      stripe_checkout_id  TEXT,
      paid_at             TEXT,
      created_at          TEXT DEFAULT (datetime('now'))
    )`
  ).run();
  // Added after the table first shipped — duplicate-column error swallowed.
  for (const col of ['tip_cents INTEGER', 'paid_total_cents INTEGER']) {
    try { await env.EMAIL_DB.prepare(`ALTER TABLE deliveries ADD COLUMN ${col}`).run(); } catch (_) {}
  }
  await env.EMAIL_DB.prepare(
    `CREATE TABLE IF NOT EXISTS delivery_responses (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_id   INTEGER NOT NULL,
      answers_json  TEXT NOT NULL,
      created_at    TEXT DEFAULT (datetime('now'))
    )`
  ).run();
  try { await env.EMAIL_DB.prepare('ALTER TABLE delivery_responses ADD COLUMN emailed_at TEXT').run(); } catch (_) {}
  __deliveriesTableReady = true;
}

async function findDelivery(env, token) {
  if (!/^[0-9a-f]{64}$/.test(String(token || ''))) return null;
  await ensureDeliveriesTable(env);
  return env.EMAIL_DB.prepare('SELECT * FROM deliveries WHERE token = ?').bind(token).first();
}

const safeUrl = (u) => (/^https:\/\/[^\s"'<>]+$/.test(String(u || '')) ? String(u) : null);

async function handleDeliveryGet(request, env) {
  const d = await findDelivery(env, new URL(request.url).searchParams.get('t'));
  if (!d) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: jsonHeaders(request) });
  return new Response(JSON.stringify({
    clientName: d.client_name, title: d.title, message: d.message,
    driveUrl: d.drive_url, rawUrl: d.raw_url, amountDueCents: d.amount_due_cents,
    lineDescription: d.line_description, paid: d.status === 'paid', paidAt: d.paid_at,
  }), { headers: { ...jsonHeaders(request), 'Cache-Control': 'no-store' } });
}

async function handleDeliveryRespond(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  let body; try { body = await request.json(); } catch { body = {}; }
  const d = await findDelivery(env, body.token);
  if (!d) return new Response(JSON.stringify({ error: 'This link is no longer valid.' }), { status: 404, headers: jsonHeaders(request) });
  const answers = normalizeIntake(body.answers);
  if (!answers) return new Response(JSON.stringify({ error: 'Nothing to send yet.' }), { status: 400, headers: jsonHeaders(request) });
  // Saved first, so a suggestion is never lost even if email is down; the
  // email is retried by the daily sweep until it goes through.
  const saved = await env.EMAIL_DB.prepare('INSERT INTO delivery_responses (delivery_id, answers_json) VALUES (?, ?)').bind(d.id, answers).run();
  await emailDeliveryResponse(env, d, { id: saved.meta?.last_row_id, answers_json: answers });
  return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
}

async function handleDeliveryPay(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  let body; try { body = await request.json(); } catch { body = {}; }
  const d = await findDelivery(env, body.token);
  if (!d) return new Response(JSON.stringify({ error: 'This link is no longer valid.' }), { status: 404, headers: jsonHeaders(request) });
  if (d.status === 'paid') return new Response(JSON.stringify({ error: "This is already paid — thank you!" }), { status: 409, headers: jsonHeaders(request) });
  if (!(d.amount_due_cents > 0)) return new Response(JSON.stringify({ error: 'Nothing is due.' }), { status: 400, headers: jsonHeaders(request) });
  // Optional gratuity chosen by the client: whole cents, capped at $1,000.
  const tipCents = Number.isInteger(body.tipCents) ? body.tipCents : 0;
  if (tipCents < 0 || tipCents > 100000) {
    return new Response(JSON.stringify({ error: 'Please enter a gratuity between $0 and $1,000.' }), { status: 400, headers: jsonHeaders(request) });
  }
  try {
    const customer = d.client_email ? await findOrCreateStripeCustomer(env, { email: d.client_email, name: d.client_name }) : undefined;
    // The amount comes from the saved delivery, never from the browser.
    const session = await stripeRequest(env, 'POST', 'checkout/sessions', {
      mode: 'payment',
      customer,
      line_items: [
        { quantity: 1, price_data: { currency: 'usd', unit_amount: d.amount_due_cents,
          product_data: { name: d.title, description: d.line_description || undefined } } },
        ...(tipCents > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: tipCents,
          product_data: { name: 'Gratuity', description: 'Thank you for your generosity.' } } }] : []),
      ],
      success_url: `https://swrvonthego.pro/delivered/${d.token}?paid=1`,
      cancel_url: `https://swrvonthego.pro/delivered/${d.token}`,
      'invoice_creation[enabled]': 'true',
      metadata: { kind: 'delivery', delivery_token: d.token, tip_cents: String(tipCents) },
    });
    await env.EMAIL_DB.prepare('UPDATE deliveries SET stripe_checkout_id = ? WHERE id = ?').bind(session.id, d.id).run();
    return new Response(JSON.stringify({ checkoutUrl: session.url }), { headers: jsonHeaders(request) });
  } catch (err) {
    await notifyOwnerOfFailure(env, { source: 'Delivery payment', body: { delivery: d.id }, err });
    return new Response(JSON.stringify({ error: 'Payment could not start. Try again, or reply to our email and we\'ll send an invoice.' }), { status: 500, headers: jsonHeaders(request) });
  }
}

// Emails one client response to the owner and marks it sent. Returns
// whether it went out; unsent ones are picked up by the daily sweep.
async function emailDeliveryResponse(env, d, resp) {
  const rows = JSON.parse(resp.answers_json).map((a) => `
      <tr><td style="padding:8px 0;color:#8a8070;font-size:12px;vertical-align:top;width:40%;">${esc(a.question)}</td>
          <td style="padding:8px 0;font-size:13px;white-space:pre-wrap;">${esc(a.answer)}</td></tr>`).join('');
  try {
    const { res } = await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: ownerInbox(env),
      reply_to: d.client_email || undefined,
      subject: `💬 ${d.client_name} responded — ${d.title}`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <h2 style="color:#FF4D00;margin:0 0 6px">💬 ${esc(d.client_name)} responded to their delivery</h2>
        <p style="margin:0 0 16px;font-size:13px;color:#8a8070;">${esc(d.title)} · ${d.status === 'paid' ? 'paid' : `$${(d.amount_due_cents / 100).toFixed(2)} not paid yet`}</p>
        <table style="width:100%;border-collapse:collapse;">${rows}</table>
        <p style="margin:16px 0 0;font-size:12px;color:#8a8070;">All responses are also saved in /admin → Deliveries.</p></div>`,
    });
    if (!res?.ok) return false;
    if (resp.id) await env.EMAIL_DB.prepare(`UPDATE delivery_responses SET emailed_at = datetime('now') WHERE id = ?`).bind(resp.id).run();
    return true;
  } catch (_) { return false; }
}

// Daily: re-send any client response whose email didn't go through.
async function resendPendingDeliveryResponses(env) {
  await ensureDeliveriesTable(env);
  const { results } = await env.EMAIL_DB.prepare(
    `SELECT r.id, r.answers_json, d.* , r.id AS resp_id FROM delivery_responses r JOIN deliveries d ON d.id = r.delivery_id
      WHERE r.emailed_at IS NULL ORDER BY r.id LIMIT 50`).all();
  for (const row of results || []) {
    await emailDeliveryResponse(env, row, { id: row.resp_id, answers_json: row.answers_json });
  }
}

// ─────────────────────────────────────────────────────────
// CLIENT REVIEWS — only verified paying clients can leave one, through
// their private link (/review/<token>: a paid delivery's token, or a
// Book & Pay order's agreement token). Nothing is public until the owner
// publishes it in /admin → Reviews. Genuine reviews are published
// whatever their rating; hiding is only for a stated reason (profanity,
// personal info, spam/off-topic), in line with the FTC's rule against
// suppressing negative reviews. Suggestions go to the owner only.
// ─────────────────────────────────────────────────────────
const REVIEW_HIDE_REASONS = ['Profanity or abusive language', 'Contains personal information', 'Spam or off-topic', 'Client asked us to remove it'];
let __reviewsTableReady = false;
async function ensureReviewsTable(env) {
  if (__reviewsTableReady) return;
  await env.EMAIL_DB.prepare(
    `CREATE TABLE IF NOT EXISTS reviews (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type   TEXT NOT NULL,          -- delivery | order
      source_token  TEXT NOT NULL UNIQUE,   -- one review per paid job
      client_name   TEXT,
      service_name  TEXT,
      display_name  TEXT,                   -- how the client wants to be shown
      rating        INTEGER NOT NULL,
      review_text   TEXT,
      suggestions   TEXT,                   -- private, owner only
      allow_public  INTEGER NOT NULL DEFAULT 0,
      status        TEXT NOT NULL DEFAULT 'pending',  -- pending | published | hidden
      hide_reason   TEXT,
      owner_reply   TEXT,
      created_at    TEXT DEFAULT (datetime('now')),
      published_at  TEXT
    )`
  ).run();
  __reviewsTableReady = true;
}

// Who a review link belongs to, and whether they've paid.
async function reviewSource(env, token) {
  if (!/^[0-9a-f]{64}$/.test(String(token || ''))) return null;
  const d = await findDelivery(env, token);
  if (d) return { type: 'delivery', token, clientName: d.client_name, clientEmail: d.client_email, service: d.title, paid: d.status === 'paid' };
  await ensureOrdersTable(env);
  const o = await env.EMAIL_DB.prepare('SELECT * FROM orders WHERE agreement_token = ?').bind(token).first();
  if (o) return { type: 'order', token, clientName: o.customer_name, clientEmail: o.customer_email, service: o.service_name,
    paid: ['paid_in_full', 'subscribed', 'cancelled'].includes(o.status) };
  return null;
}

function reviewLink(token) { return `https://swrvonthego.pro/review/${token}`; }

async function handleReview(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  await ensureReviewsTable(env);
  if (request.method === 'GET') {
    const src = await reviewSource(env, new URL(request.url).searchParams.get('t'));
    if (!src) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: jsonHeaders(request) });
    const existing = await env.EMAIL_DB.prepare('SELECT id FROM reviews WHERE source_token = ?').bind(src.token).first();
    return new Response(JSON.stringify({ clientName: src.clientName, service: src.service, eligible: src.paid, submitted: !!existing }),
      { headers: { ...jsonHeaders(request), 'Cache-Control': 'no-store' } });
  }
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  let b; try { b = await request.json(); } catch { b = {}; }
  const src = await reviewSource(env, b.token);
  if (!src) return new Response(JSON.stringify({ error: 'This link is no longer valid.' }), { status: 404, headers: jsonHeaders(request) });
  if (!src.paid) return new Response(JSON.stringify({ error: 'Reviews open once your project is complete and paid.' }), { status: 403, headers: jsonHeaders(request) });
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return new Response(JSON.stringify({ error: 'Please choose a rating from 1 to 5 stars.' }), { status: 400, headers: jsonHeaders(request) });
  const text = String(b.review || '').trim().slice(0, 2000);
  const suggestions = String(b.suggestions || '').trim().slice(0, 2000);
  const displayName = String(b.displayName || '').trim().slice(0, 60) || null;
  const allowPublic = b.allowPublic === true && !!text;
  try {
    await env.EMAIL_DB.prepare(
      `INSERT INTO reviews (source_type, source_token, client_name, service_name, display_name, rating, review_text, suggestions, allow_public)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(src.type, src.token, src.clientName || null, src.service || null, displayName, rating, text || null, suggestions || null, allowPublic ? 1 : 0).run();
  } catch (_) {
    return new Response(JSON.stringify({ error: "You've already left a review for this project. Thank you!" }), { status: 409, headers: jsonHeaders(request) });
  }
  const stars = '★'.repeat(rating) + '☆'.repeat(5 - rating);
  await resendPost(env, {
    from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
    to: ownerInbox(env),
    reply_to: src.clientEmail || undefined,
    subject: `${rating <= 3 ? '⚠️' : '⭐'} New ${rating}-star review — ${src.clientName || 'client'}`,
    html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
      <h2 style="color:${rating <= 3 ? '#e8c96a' : '#46a758'};margin:0 0 6px">${stars}</h2>
      <p style="margin:0 0 16px;font-size:13px;color:#8a8070;">${esc(src.clientName || '')} · ${esc(src.service || '')}${allowPublic ? ' · OK to publish' : ' · private'}</p>
      ${rating <= 3 ? '<p style="margin:0 0 16px;font-size:13px;font-weight:600;color:#e8c96a;">They were told you will personally reach out to make it right. Reach out soon.</p>' : ''}
      ${text ? `<p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Review</p><p style="font-size:14px;white-space:pre-wrap;margin:0 0 16px">${esc(text)}</p>` : ''}
      ${suggestions ? `<p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Private suggestions</p><p style="font-size:14px;white-space:pre-wrap;margin:0 0 16px">${esc(suggestions)}</p>` : ''}
      <p style="margin:0;font-size:12px;color:#8a8070;">Publish or reply in /admin → Reviews. Nothing is public until you publish it.</p></div>`,
  }).catch(() => {});
  return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
}

async function handlePublicReviews(request, env) {
  await ensureReviewsTable(env);
  const { results } = await env.EMAIL_DB.prepare(
    `SELECT display_name, rating, review_text, service_name, owner_reply, published_at FROM reviews
      WHERE status = 'published' ORDER BY published_at DESC LIMIT 100`).all();
  return new Response(JSON.stringify({ reviews: results || [] }), { headers: { ...jsonHeaders(request), 'Cache-Control': 'public, max-age=300' } });
}

async function handleAdminReviews(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureReviewsTable(env);
  if (request.method === 'POST') {
    let b; try { b = await request.json(); } catch { b = {}; }
    const rev = await env.EMAIL_DB.prepare('SELECT * FROM reviews WHERE id = ?').bind(Number(b.id)).first();
    if (!rev) return new Response(JSON.stringify({ error: 'Review not found' }), { status: 404, headers: jsonHeaders(request) });
    if (b.action === 'publish') {
      if (!rev.allow_public) return new Response(JSON.stringify({ error: "This client didn't give permission to publish." }), { status: 409, headers: jsonHeaders(request) });
      await env.EMAIL_DB.prepare(`UPDATE reviews SET status = 'published', hide_reason = NULL, published_at = COALESCE(published_at, datetime('now')) WHERE id = ?`).bind(rev.id).run();
    } else if (b.action === 'hide') {
      if (!REVIEW_HIDE_REASONS.includes(b.reason)) return new Response(JSON.stringify({ error: 'Pick a reason for hiding it.' }), { status: 400, headers: jsonHeaders(request) });
      await env.EMAIL_DB.prepare(`UPDATE reviews SET status = 'hidden', hide_reason = ? WHERE id = ?`).bind(b.reason, rev.id).run();
    } else if (b.action === 'reply') {
      await env.EMAIL_DB.prepare('UPDATE reviews SET owner_reply = ? WHERE id = ?').bind(String(b.reply || '').trim().slice(0, 1000) || null, rev.id).run();
    } else {
      return new Response(JSON.stringify({ error: 'Unknown action' }), { status: 400, headers: jsonHeaders(request) });
    }
    return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
  }
  const { results } = await env.EMAIL_DB.prepare('SELECT * FROM reviews ORDER BY created_at DESC LIMIT 500').all();
  return new Response(JSON.stringify({ reviews: results || [], hideReasons: REVIEW_HIDE_REASONS }), { headers: jsonHeaders(request) });
}

// Called from the Stripe webhook when a delivery payment completes.
async function markDeliveryPaid(env, session) {
  const d = await findDelivery(env, session.metadata?.delivery_token);
  if (!d || d.status === 'paid') return;
  // What Stripe actually collected; the tip is whatever came on top of the amount due.
  const paidTotal = Number.isInteger(session.amount_total) ? session.amount_total : d.amount_due_cents;
  const tip = Math.max(0, paidTotal - d.amount_due_cents);
  await env.EMAIL_DB.prepare(`UPDATE deliveries SET status = 'paid', paid_at = datetime('now'), stripe_checkout_id = ?, tip_cents = ?, paid_total_cents = ? WHERE id = ?`)
    .bind(session.id, tip, paidTotal, d.id).run();
  const usd = (c) => `$${(c / 100).toFixed(2)}`;
  await emailOwner(env, `✅ Paid — ${d.client_name} · ${usd(paidTotal)}${tip ? ` (incl. ${usd(tip)} tip)` : ''}`,
    `<h2 style="color:#46a758;margin:0 0 8px">✅ Delivery paid${tip ? ' — with a tip 🙏' : ''}</h2>
     <p style="margin:0;font-size:14px;">${esc(d.client_name)} paid ${usd(d.amount_due_cents)} for ${esc(d.title)}${tip ? `, plus a ${usd(tip)} gratuity (${usd(paidTotal)} total)` : ''}.</p>`).catch(() => {});
  if (d.client_email) {
    await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: [d.client_email],
      subject: `Thank you, ${d.client_name} — payment received`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:auto;padding:24px;color:#1a1a1a;">
        <h2 style="margin:0 0 8px">Thank you — you're all paid up.</h2>
        <p style="color:#555;font-size:14px;line-height:1.6;">We received your payment of ${usd(paidTotal)} for ${esc(d.title)}${tip ? `, including your ${usd(tip)} gratuity. Thank you, truly` : ''}. Stripe will send your receipt separately.</p>
        <p style="color:#555;font-size:14px;line-height:1.6;">Your content stays available at your delivery page anytime: <a href="https://swrvonthego.pro/delivered/${d.token}">swrvonthego.pro/delivered</a></p>
        <p style="color:#555;font-size:14px;line-height:1.6;">If you have a moment, we'd be grateful for your review, and for any suggestions on how we can serve you better: <a href="${reviewLink(d.token)}">share your experience</a>.</p>
        <p style="color:#999;font-size:12px;margin-top:24px;">Questions? Reply to info@swrvonthego.pro.</p></div>`,
    }).catch(() => {});
  }
}

async function handleAdminDeliveries(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureDeliveriesTable(env);
  if (request.method === 'POST') {
    let b; try { b = await request.json(); } catch { b = {}; }
    const clientName = String(b.clientName || '').trim().slice(0, 120);
    const title = String(b.title || '').trim().slice(0, 200);
    const amount = Math.round(Number(b.amountDue || 0) * 100);
    if (!clientName || !title || !(amount >= 0) || amount > 5000000) {
      return new Response(JSON.stringify({ error: 'Client name, title and a valid amount are required.' }), { status: 400, headers: jsonHeaders(request) });
    }
    const token = randomToken();
    await env.EMAIL_DB.prepare(
      `INSERT INTO deliveries (token, client_name, client_email, title, message, drive_url, raw_url, amount_due_cents, line_description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(token, clientName, String(b.clientEmail || '').trim().slice(0, 200) || null, title,
      String(b.message || '').slice(0, 3000) || null, safeUrl(b.driveUrl), safeUrl(b.rawUrl), amount,
      String(b.lineDescription || '').slice(0, 300) || null).run();
    return new Response(JSON.stringify({ ok: true, url: `https://swrvonthego.pro/delivered/${token}` }), { headers: jsonHeaders(request) });
  }
  const { results } = await env.EMAIL_DB.prepare(
    `SELECT d.*, (SELECT COUNT(*) FROM delivery_responses r WHERE r.delivery_id = d.id) AS responses
       FROM deliveries d ORDER BY d.created_at DESC LIMIT 200`).all();
  const { results: resp } = await env.EMAIL_DB.prepare(
    `SELECT delivery_id, answers_json, created_at, emailed_at FROM delivery_responses ORDER BY id DESC LIMIT 1000`).all();
  for (const d of results || []) {
    d.response_list = (resp || []).filter((x) => x.delivery_id === d.id)
      .map((x) => ({ at: x.created_at, emailed: !!x.emailed_at, answers: JSON.parse(x.answers_json) }));
  }
  return new Response(JSON.stringify({ deliveries: results }), { headers: jsonHeaders(request) });
}


// The booking deposit used to be a fixed Stripe Payment Link. A link's price
// is immutable, so it sat there charging $50 while the site promised $100 —
// and it belonged to an account the rest of the site doesn't use. This mints
// a fresh $100 checkout in the SAME account every other order charges, so
// every button, bookmark and printed QR that points at the site keeps
// working and the amount can never drift from depositAmount again.
async function handleDeposit(request, env) {
  if (!env.STRIPE_SECRET_KEY) {
    return new Response(JSON.stringify({ error: 'Checkout is not configured yet — email info@swrvonthego.pro to book directly.' }),
      { status: 503, headers: jsonHeaders(request) });
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  }
  const wantsJson = request.method === 'POST';
  let email = '';
  let bookerName = '';
  let eventDate = '';
  try {
    if (wantsJson) {
      const b = await request.json();
      email = typeof b.email === 'string' ? b.email.trim().slice(0, 200) : '';
      bookerName = typeof b.name === 'string' ? b.name.trim().slice(0, 120) : '';
      eventDate = typeof b.eventDate === 'string' ? b.eventDate.trim().slice(0, 40) : '';
    } else {
      email = new URL(request.url).searchParams.get('email')?.slice(0, 200) || '';
    }
  } catch { email = ''; }

  const origin = 'https://swrvonthego.pro';
  const params = {
    mode: 'payment',
    submit_type: 'book',
    allow_promotion_codes: true,
    success_url: `${origin}/?deposit=paid`,
    cancel_url: `${origin}/#contact`,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: Math.round(PAYMENT_CONFIG.stripe.depositAmount * 100),
        product_data: {
          name: 'SWRV Booking Deposit',
          description: 'Secure-your-date deposit for SWRV On The Go bookings. Applied to your final invoice.',
        },
      },
    }],
    metadata: { type: 'booking_deposit' },
  };
  if (email) params.customer_email = email;
  if (bookerName) params.metadata.customer_name = bookerName;
  if (eventDate) params.metadata.event_date = eventDate;

  try {
    const session = await stripeRequest(env, 'POST', 'checkout/sessions', params);
    if (wantsJson) {
      return new Response(JSON.stringify({ url: session.url, id: session.id }), { headers: jsonHeaders(request) });
    }
    return Response.redirect(session.url, 302);
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || 'Could not start the deposit checkout.' }),
      { status: 502, headers: jsonHeaders(request) });
  }
}


async function handleCheckout(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  }
  if (!env.STRIPE_SECRET_KEY) {
    return new Response(JSON.stringify({ error: 'Checkout is not configured yet — email info@swrvonthego.pro to book directly.' }), { status: 503, headers: jsonHeaders(request) });
  }

  let body;
  try {
    body = await request.json();
    const { serviceId, customerName, customerEmail, customerPhone, eventDate, startDate, intake, origin } = body;

    // The price comes from the catalog (site.config.ts, the same file the
    // site renders), never from the request — otherwise anyone could edit
    // the request and pay $1 for a $3,500 package. SERVICES only holds
    // services currently on offer, so a hidden one can't be bought either.
    const svc = SERVICES.find((s) => s.id === serviceId && s.checkoutEnabled);
    if (!svc || !customerEmail) {
      return new Response(JSON.stringify({ error: 'Missing or invalid booking details.' }), { status: 400, headers: jsonHeaders(request) });
    }
    const category = svc.checkoutCategory === 'event' ? 'event' : svc.checkoutCategory === 'monthly' ? 'monthly' : 'project';
    const priced = checkoutTotal(svc, Array.isArray(body.addOnIds) ? body.addOnIds.map(String) : [], body.optionId ? String(body.optionId) : undefined);
    // A service with options (e.g. per-song live pricing) must name one.
    if (svc.options?.length && !priced.option) {
      return new Response(JSON.stringify({ error: 'Please pick an option for this booking.' }), { status: 400, headers: jsonHeaders(request) });
    }
    // Songs & music videos are sold by quantity. The client sends how many
    // of each; the price comes from quoteMusicOrder() in site.config.ts, so
    // a tampered request can't buy four songs for a dollar.
    // Belt and braces: price by quantity for the music-order entry even if
    // its `units` flag is ever dropped from the catalog, because falling back
    // to the flat price silently undercharges instead of failing loudly.
    const sellsByQuantity = svc.units === 'music-video' || svc.id === 'music-video-order';
    const musicOrder = sellsByQuantity
      ? quoteMusicOrder(Number(body.songs) || 0, Number(body.videos) || 0)
      : null;
    if (musicOrder && musicOrder.total <= 0) {
      return new Response(JSON.stringify({ error: 'Pick at least one song or video.' }), { status: 400, headers: jsonHeaders(request) });
    }
    const quantityLabel = musicOrder
      ? [
          musicOrder.songs ? `${musicOrder.songs} song${musicOrder.songs === 1 ? '' : 's'}` : '',
          musicOrder.videos ? `${musicOrder.videos} music video${musicOrder.videos === 1 ? '' : 's'}` : '',
        ].filter(Boolean).join(' + ')
      : '';
    const serviceName = musicOrder
      ? `${quantityLabel} — ${svc.name}`
      : priced.option ? `${svc.name} — ${priced.option.label}` : svc.name;
    const priceCents = Math.round((musicOrder ? musicOrder.total : priced.total) * 100);

    // The chosen option and add-ons travel with the intake answers, so they
    // show up in the owner's booking email and in /admin -> Orders.
    const extraAnswers = [
      ...(musicOrder ? [
        { id: 'order', question: 'Order', answer: `${quantityLabel}${musicOrder.discount ? ` — ${musicOrder.discountPct}% bundle discount (−$${musicOrder.discount})` : ''}` },
        { id: 'turnaround', question: 'Turnaround', answer: `${MUSIC_VIDEO_PRICING.songDays} days per song — ${MUSIC_VIDEO_PRICING.phases.writeAndBuild} days to write and build, ${MUSIC_VIDEO_PRICING.phases.recordAndFinish} days to record and finish` },
      ] : []),
      ...(priced.option ? [{ id: 'option', question: 'Option', answer: `${priced.option.label} ($${priced.option.price})` }] : []),
      ...(priced.lines.length ? [{ id: 'addOns', question: 'Add-ons', answer: priced.lines.map((l) => `${l.label} (+$${l.amount})`).join(', ') }] : []),
    ];
    const intakeWithAddOns = extraAnswers.length ? [...extraAnswers, ...(Array.isArray(intake) ? intake : [])] : intake;
    const intakeJson = normalizeIntake(intakeWithAddOns);
    if (category === 'event' && !eventDate) {
      return new Response(JSON.stringify({ error: 'An event date is required for this service.' }), { status: 400, headers: jsonHeaders(request) });
    }
    // Minimum notice (site.config.ts `minLeadDays`) — content shoots book
    // 48 hours ahead. The calendar greys out earlier dates; never trust the
    // browser to be the only thing enforcing it.
    if (svc.minLeadDays) {
      const earliest = new Date();
      earliest.setUTCDate(earliest.getUTCDate() + svc.minLeadDays);
      const earliestDate = earliest.toISOString().slice(0, 10);
      if (eventDate && String(eventDate) < earliestDate) {
        return new Response(JSON.stringify({ error: `${svc.name} needs at least ${svc.minLeadDays * 24} hours' notice. Pick a later date.` }), { status: 400, headers: jsonHeaders(request) });
      }
    }
    // No signed agreement, no payment. The signature is a small PNG drawn
    // on the client's screen.
    const signature = typeof body.signature === 'string' ? body.signature : '';
    if (!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(signature) || signature.length < 200 || signature.length > 400000) {
      return new Response(JSON.stringify({ error: 'Please sign the agreement to continue.' }), { status: 400, headers: jsonHeaders(request) });
    }

    await ensureOrdersTable(env);
    // Monthly plans charge the whole first month now (no balance); Stripe
    // then bills the same total every month on its own.
    const depositCents = category === 'monthly' || svc.payInFull ? priceCents : Math.round(priceCents / 2);
    const balanceCents = priceCents - depositCents;

    const customerId = await findOrCreateStripeCustomer(env, { email: customerEmail, name: customerName });

    const safeOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://swrvonthego.pro';
    // Brand packages send the client on to The Roadmap after paying.
    const rmToken = svc.roadmapAfterPurchase ? await roadmapToken(env, customerEmail) : '';
    const nextStep = svc.roadmapAfterPurchase ? `&next=roadmap&e=${encodeURIComponent(customerEmail || '')}&n=${encodeURIComponent((customerName || '').slice(0, 60))}&t=${rmToken}` : '';
    const metadata = {
      service_id: serviceId, category, option: priced.option?.id || '', add_ons: priced.lines.map((l) => l.id).join(','),
      ...(musicOrder ? { songs: String(musicOrder.songs), videos: String(musicOrder.videos), discount_cents: String(Math.round(musicOrder.discount * 100)) } : {}),
    };
    const session = category === 'monthly' ? await stripeRequest(env, 'POST', 'checkout/sessions', {
      mode: 'subscription',
      customer: customerId,
      // One recurring line for the plan and one per added platform, so the
      // client's receipts and invoices itemize exactly what they pay for.
      line_items: [
        { quantity: 1, price_data: { currency: 'usd', unit_amount: Math.round(priced.base * 100), recurring: { interval: 'month' }, product_data: { name: serviceName } } },
        ...priced.lines.map((l) => ({ quantity: 1, price_data: { currency: 'usd', unit_amount: Math.round(l.amount * 100), recurring: { interval: 'month' }, product_data: { name: `${serviceName} — ${l.label}` } } })),
      ],
      allow_promotion_codes: 'true',
      success_url: `${safeOrigin}/booking-confirmed?session_id={CHECKOUT_SESSION_ID}&plan=monthly${nextStep}`,
      cancel_url: `${safeOrigin}/`,
      metadata,
      subscription_data: { metadata },
    }) : await stripeRequest(env, 'POST', 'checkout/sessions', {
      mode: 'payment',
      customer: customerId,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: depositCents,
          product_data: {
            name: `${serviceName}${priced.lines.length ? ' + ' + priced.lines.map((l) => l.label).join(' + ') : ''}${balanceCents > 0 ? ' — 50% deposit' : ' — paid in full'}`,
            description: `${musicOrder && musicOrder.discount ? `List $${musicOrder.base.toFixed(2)} · bundle discount ${musicOrder.discountPct}% (−$${musicOrder.discount.toFixed(2)}) · ` : ''}${balanceCents > 0 ? `Total: $${(priceCents / 100).toFixed(2)} · Deposit due now: $${(depositCents / 100).toFixed(2)} · Balance invoiced ${isBalanceOnDelivery(serviceId) ? 'after the shoot' : category === 'event' ? 'before your event' : 'on delivery'}: $${(balanceCents / 100).toFixed(2)}` : `Total: $${(priceCents / 100).toFixed(2)} · Paid in full today, no balance`}`,
          },
        },
      }],
      allow_promotion_codes: 'true',
      success_url: `${safeOrigin}/booking-confirmed?session_id={CHECKOUT_SESSION_ID}${nextStep}`,
      cancel_url: `${safeOrigin}/`,
      allow_promotion_codes: 'true',
      'invoice_creation[enabled]': 'true',
      metadata,
    });

    const orderId = await (async () => {
      const result = await env.EMAIL_DB.prepare(
        `INSERT INTO orders (service_id, service_name, category, customer_name, customer_email, customer_phone, event_date, start_date, intake_json, total_cents, deposit_cents, balance_cents, stripe_customer_id, stripe_checkout_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        serviceId, serviceName, category,
        customerName || null, customerEmail, customerPhone || null, eventDate || null,
        category === 'event' ? null : (startDate || null), intakeJson,
        priceCents, depositCents, balanceCents, customerId, session.id,
      ).run();
      return result.meta?.last_row_id ?? null;
    })();

    // The agreement text is rebuilt here from the catalog (never taken from
    // the browser) and stored with its fingerprint and the signature.
    const agreement = buildAgreement({
      // One week per song, so a multi-song order quotes the weeks it needs.
      service: musicOrder && musicOrder.songs > 0
        ? { ...svc, deliveryDays: MUSIC_VIDEO_PRICING.songDays * musicOrder.songs }
        : svc,
      optionLabel: priced.option?.label,
      quantityLabel: musicOrder ? quantityLabel : undefined,
      discountCents: musicOrder ? Math.round(musicOrder.discount * 100) : undefined,
      turnaround: musicOrder
        ? 'Each song is delivered one week after it starts: 3 days to write and build it, 4 days to record, mix and finish it. Songs are delivered in order, one week at a time.'
        : undefined,
      addOnLabels: priced.lines.map((l) => l.label),
      totalCents: priceCents,
      dueTodayCents: depositCents,
      clientName: String(customerName || '').trim(),
      clientEmail: String(customerEmail).trim(),
      date: eventDate || startDate || undefined,
    });
    await saveSignedAgreement(env, request, {
      orderId, serviceId, customerName, customerEmail, text: agreementText(agreement), signature,
      clientVersion: body.agreementVersion,
    });

    return new Response(JSON.stringify({ checkoutUrl: session.url, orderId }), { headers: jsonHeaders(request) });
  } catch (err) {
    await notifyOwnerOfFailure(env, { source: 'Checkout session creation', body, err });
    return new Response(JSON.stringify({ error: 'Something went wrong starting checkout. Try again or email info@swrvonthego.pro directly.' }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// SIGNED AGREEMENTS — every Book & Pay checkout signs one first. Stored
// with what makes an e-signature hold up: the exact text (and its SHA-256
// fingerprint), the drawn signature, the typed name and email, when, and
// from which IP and device. Viewable by its private link (/api/agreement?t=).
// ─────────────────────────────────────────────────────────
let __agreementsTableReady = false;
async function ensureAgreementsTable(env) {
  if (__agreementsTableReady) return;
  await env.EMAIL_DB.prepare(
    `CREATE TABLE IF NOT EXISTS agreements (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      token             TEXT NOT NULL UNIQUE,
      order_id          INTEGER,
      service_id        TEXT,
      client_name       TEXT,
      client_email      TEXT,
      version           TEXT,
      agreement_text    TEXT NOT NULL,
      text_sha256       TEXT NOT NULL,
      signature_png     TEXT NOT NULL,
      ip                TEXT,
      user_agent        TEXT,
      signed_at         TEXT DEFAULT (datetime('now'))
    )`
  ).run();
  __agreementsTableReady = true;
}

async function saveSignedAgreement(env, request, a) {
  await ensureAgreementsTable(env);
  const token = randomToken();
  await env.EMAIL_DB.prepare(
    `INSERT INTO agreements (token, order_id, service_id, client_name, client_email, version, agreement_text, text_sha256, signature_png, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    token, a.orderId, a.serviceId, a.customerName || null, a.customerEmail,
    AGREEMENT_VERSION, a.text, await sha256Hex(a.text), a.signature,
    request.headers.get('CF-Connecting-IP') || null, (request.headers.get('User-Agent') || '').slice(0, 300),
  ).run();
  if (a.orderId) await env.EMAIL_DB.prepare('UPDATE orders SET agreement_token = ? WHERE id = ?').bind(token, a.orderId).run();
  return token;
}

function agreementUrl(token) {
  return `https://swrvonthego.pro/api/agreement?t=${token}`;
}

async function handleAgreementView(request, env) {
  const token = new URL(request.url).searchParams.get('t') || '';
  const notFound = () => new Response('Agreement not found.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (!/^[0-9a-f]{64}$/.test(token)) return notFound();
  await ensureAgreementsTable(env);
  const ag = await env.EMAIL_DB.prepare('SELECT * FROM agreements WHERE token = ?').bind(token).first();
  if (!ag) return notFound();
  await ensureOrdersTable(env);
  const order = ag.order_id ? await env.EMAIL_DB.prepare('SELECT status, deposit_paid_at FROM orders WHERE id = ?').bind(ag.order_id).first() : null;
  const paid = order && order.status !== 'awaiting_deposit';
  const [title, versionLine, , ...rest] = String(ag.agreement_text).split('\n');
  const body = rest.map((l) => l ? `<p>${esc(l)}</p>` : '<hr>').join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f4f1ea;color:#1a1a1a;margin:0;padding:16px}
.doc{max-width:640px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 4px}.muted{color:#777;font-size:12px}p{font-size:14px;line-height:1.6;margin:0 0 10px}
hr{border:0;border-top:1px solid #eee;margin:16px 0}.sig{border:1px solid #e5e5e5;border-radius:8px;max-width:100%;height:auto;display:block;margin:8px 0}
.status{display:inline-block;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;background:${paid ? '#e6f4ea' : '#fff4e0'};color:${paid ? '#1e6b34' : '#8a5a00'}}
.audit p{font-size:12px;color:#555;margin:0 0 4px;word-break:break-all}@media print{body{background:#fff}.doc{box-shadow:none}}</style></head>
<body><div class="doc"><h1>${esc(title)}</h1><p class="muted">${esc(versionLine)} · SWRV On The Go · info@swrvonthego.pro</p>
<span class="status">${paid ? 'Signed · payment received' : 'Signed · awaiting payment'}</span><hr>${body}<hr>
<p><strong>Signed by ${esc(ag.client_name || ag.client_email)}</strong></p><img class="sig" src="${/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(ag.signature_png) ? ag.signature_png : ''}" alt="Signature">
<div class="audit"><p>Signed ${esc(ag.signed_at)} UTC · ${esc(ag.client_email)}</p><p>IP ${esc(ag.ip || 'unknown')} · ${esc(ag.user_agent || '')}</p>
<p>Document fingerprint (SHA-256): ${esc(ag.text_sha256)}</p></div></div></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' } });
}

// Verifies the 'Stripe-Signature' header ourselves (Web Crypto HMAC-SHA256)
// since this Worker doesn't carry the Stripe SDK. Rejects anything not
// actually signed by Stripe's webhook secret — otherwise anyone could POST
// a fake "payment succeeded" and get marked as deposit-paid for free.
async function verifyStripeSignature(rawBody, sigHeader, secret) {
  const parts = Object.fromEntries(sigHeader.split(',').map(p => p.split('=')));
  const timestamp = parts.t;
  const expectedSig = parts.v1;
  if (!timestamp || !expectedSig) return false;

  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const computedSig = [...new Uint8Array(signed)].map(b => b.toString(16).padStart(2, '0')).join('');

  // Reject stale payloads (5-minute tolerance) to block replay of an old,
  // once-valid signature.
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  if (computedSig.length !== expectedSig.length) return false;
  let diff = 0;
  for (let i = 0; i < computedSig.length; i++) diff |= computedSig.charCodeAt(i) ^ expectedSig.charCodeAt(i);
  return diff === 0;
}

async function handleStripeWebhook(request, env) {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!env.STRIPE_WEBHOOK_SECRET) return new Response('Webhook not configured', { status: 503 });

  const rawBody = await request.text();
  const sig = request.headers.get('Stripe-Signature') || '';
  const valid = await verifyStripeSignature(rawBody, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!valid) return new Response('Invalid signature', { status: 400 });

  let event;
  try { event = JSON.parse(rawBody); } catch { return new Response('Bad payload', { status: 400 }); }

  try {
    if (event.type === 'checkout.session.completed' && event.data.object?.metadata?.kind === 'delivery') {
      await markDeliveryPaid(env, event.data.object);
    } else if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      await ensureOrdersTable(env);
      const order = await env.EMAIL_DB.prepare('SELECT * FROM orders WHERE stripe_checkout_id = ?').bind(session.id).first();
      if (order && order.category === 'monthly') {
        // Retried webhooks must not re-send the welcome emails.
        if (order.status !== 'subscribed' && order.status !== 'cancelled') {
          await env.EMAIL_DB.prepare(
            `UPDATE orders SET status = 'subscribed', deposit_paid_at = datetime('now'), stripe_subscription_id = ? WHERE id = ?`
          ).bind(session.subscription || null, order.id).run();
          await sendDepositReceiptEmail(env, order, session.amount_total);
          await sendOwnerOrderEmail(env, order);
        }
      } else if (order) {
        await env.EMAIL_DB.prepare(
          // Nothing left to invoice when the whole price was paid up front.
          `UPDATE orders SET status = CASE WHEN balance_cents = 0 THEN 'paid_in_full' ELSE 'deposit_paid' END,
             balance_paid_at = CASE WHEN balance_cents = 0 THEN datetime('now') ELSE balance_paid_at END,
             deposit_paid_at = datetime('now'), stripe_payment_intent = ? WHERE id = ?`
        ).bind(session.payment_intent || null, order.id).run();
        await sendDepositReceiptEmail(env, order, session.amount_total);
        await sendOwnerOrderEmail(env, order);
      } else if (session.payment_link || session.metadata?.type === 'booking_deposit') {
        // The fixed $100 Zion/booking deposit Payment Link — no order row,
        // so match it to the payer's booking by email.
        await confirmPaymentLinkDeposit(env, session);
      }
    } else if (event.type === 'invoice.paid') {
      await handleInvoicePaid(env, event.data.object);
    } else if (event.type === 'customer.subscription.deleted') {
      await handleSubscriptionEnded(env, event.data.object);
    }
  } catch (err) {
    // Stripe retries on any non-2xx, so a failure here must still return
    // 200 once logged — otherwise a transient DB hiccup causes Stripe to
    // hammer this endpoint with retries for hours.
    await notifyOwnerOfFailure(env, { source: 'Stripe webhook processing', body: event, err });
  }
  return new Response('ok', { status: 200 });
}

// ─────────────────────────────────────────────────────────
// BOOKING PAYMENT TRACKING — see the status lifecycle above saveBooking.
// ─────────────────────────────────────────────────────────

const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function bookingName(b) {
  return [b.first_name, b.last_name].filter(Boolean).join(' ') || b.email || `Booking #${b.id}`;
}

async function emailOwner(env, subject, bodyHtml) {
  const { res } = await resendPost(env, {
    from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
    to: ownerInbox(env),
    subject,
    html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">${bodyHtml}
      <p style="margin:20px 0 0;font-size:12px;color:#8a8070;">Manage bookings at <a style="color:#e8c96a" href="https://swrvonthego.pro/admin">swrvonthego.pro/admin</a> → Bookings.</p></div>`,
  });
  return !!res?.ok;
}

// Moves a booking to confirmed (deposit) or records its balance, once —
// safe to call again for the same payment (webhook retries, daily re-check).
async function markBookingPaid(env, booking, which) {
  if (which === 'deposit') {
    if (booking.status === 'confirmed' && booking.paid_at) return false;
    await env.EMAIL_DB.prepare(
      `UPDATE bookings SET status = 'confirmed', paid_at = COALESCE(paid_at, datetime('now')) WHERE id = ?`
    ).bind(booking.id).run();
  } else {
    if (booking.balance_paid_at) return false;
    await env.EMAIL_DB.prepare(
      `UPDATE bookings SET status = 'confirmed', balance_paid_at = datetime('now') WHERE id = ?`
    ).bind(booking.id).run();
  }
  const when = booking.event_date ? ` for ${esc(booking.event_date)}` : '';
  await emailOwner(env,
    which === 'deposit' ? `💰 Deposit paid — ${bookingName(booking)}${booking.event_date ? ' · ' + booking.event_date : ''}` : `✅ Paid in full — ${bookingName(booking)}`,
    `<h2 style="color:#46a758;margin:0 0 8px">${which === 'deposit' ? '💰 Deposit paid — date locked in' : '✅ Paid in full'}</h2>
     <p style="margin:0;font-size:14px;">${esc(bookingName(booking))}${when}${booking.event_type ? ' · ' + esc(booking.event_type) : ''}</p>`,
  ).catch(() => {});
  return true;
}

async function handleInvoicePaid(env, invoice) {
  await ensureBookingsTable(env);
  const deposit = await env.EMAIL_DB.prepare('SELECT * FROM bookings WHERE stripe_invoice_id = ?').bind(invoice.id).first();
  if (deposit) await markBookingPaid(env, deposit, 'deposit');
  const balance = await env.EMAIL_DB.prepare('SELECT * FROM bookings WHERE balance_invoice_id = ?').bind(invoice.id).first();
  if (balance) await markBookingPaid(env, balance, 'balance');

  // Self-serve orders' balance invoices (sent by invoiceBalance).
  await ensureOrdersTable(env);
  const justPaid = await env.EMAIL_DB.prepare(
    'SELECT * FROM orders WHERE balance_invoice_id = ? AND balance_paid_at IS NULL').bind(invoice.id).first();
  await env.EMAIL_DB.prepare(
    `UPDATE orders SET status = 'paid_in_full', balance_paid_at = datetime('now')
      WHERE balance_invoice_id = ? AND balance_paid_at IS NULL`
  ).bind(invoice.id).run();
  // Paid in full: thank them and invite a review (once — the row above
  // only matches the first time this invoice is reported paid).
  if (justPaid?.agreement_token && justPaid.customer_email) {
    await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: [justPaid.customer_email],
      subject: `Thank you, ${justPaid.customer_name || 'friend'} — you're paid in full`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:auto;padding:24px;color:#1a1a1a;">
        <h2 style="margin:0 0 8px">Thank you — you're paid in full.</h2>
        <p style="color:#555;font-size:14px;line-height:1.6;">It was a privilege to work with you on ${esc(justPaid.service_name)}.</p>
        <p style="color:#555;font-size:14px;line-height:1.6;">If you have a moment, we'd be grateful for your review, and for any suggestions on how we can serve you better: <a href="${reviewLink(justPaid.agreement_token)}">share your experience</a>.</p>
        <p style="color:#999;font-size:12px;margin-top:24px;">Questions? Reply to info@swrvonthego.pro.</p></div>`,
    }).catch(() => {});
  }
}

// A monthly plan ended (cancelled in Stripe, or payments stopped).
async function handleSubscriptionEnded(env, subscription) {
  await ensureOrdersTable(env);
  const order = await env.EMAIL_DB.prepare('SELECT * FROM orders WHERE stripe_subscription_id = ?').bind(subscription.id).first();
  if (!order || order.status === 'cancelled') return;
  await env.EMAIL_DB.prepare(`UPDATE orders SET status = 'cancelled' WHERE id = ?`).bind(order.id).run();
  await emailOwner(env, `Plan ended — ${order.customer_name || order.customer_email}`,
    `<h2 style="color:#e8c96a;margin:0 0 8px">Monthly plan ended</h2>
     <p style="margin:0;font-size:14px;">${esc(order.service_name)} · ${esc(order.customer_name || '')} ${esc(order.customer_email)}. Stripe won't bill them again. Remember to remove SWRV's access from their accounts.</p>`).catch(() => {});
}

async function confirmPaymentLinkDeposit(env, session) {
  const email = session.customer_details?.email || session.customer_email;
  if (!email) return;
  await ensureBookingsTable(env);
  const booking = await env.EMAIL_DB.prepare(
    `SELECT * FROM bookings WHERE status = 'hold' AND lower(email) = lower(?)
      ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();
  if (booking) await markBookingPaid(env, booking, 'deposit');
  else await emailOwner(env, `💰 $100 deposit paid — ${email}`,
    `<h2 style="color:#46a758;margin:0 0 8px">💰 Booking deposit paid</h2>
     <p style="margin:0;font-size:14px;">${esc(email)} paid the deposit link, but no open booking matches that email — check /admin and the Stripe dashboard.</p>`).catch(() => {});
}

// Daily: (1) re-check Stripe for any invoice-backed booking still unpaid,
// in case a webhook was missed; (2) tell the owner about holds past their
// 7 days that haven't paid, once per hold, so they can keep or release it.
async function runBookingPaymentSweep(env) {
  await ensureBookingsTable(env);

  if (env.STRIPE_SECRET_KEY) {
    const { results: open } = await env.EMAIL_DB.prepare(
      `SELECT * FROM bookings WHERE (status = 'hold' AND stripe_invoice_id IS NOT NULL)
          OR (balance_invoice_id IS NOT NULL AND balance_paid_at IS NULL)`
    ).all();
    for (const b of open || []) {
      try {
        if (b.status === 'hold' && b.stripe_invoice_id) {
          const inv = await stripeRequest(env, 'GET', `invoices/${b.stripe_invoice_id}`);
          if (inv.status === 'paid') await markBookingPaid(env, b, 'deposit');
        }
        if (b.balance_invoice_id && !b.balance_paid_at) {
          const inv = await stripeRequest(env, 'GET', `invoices/${b.balance_invoice_id}`);
          if (inv.status === 'paid') await markBookingPaid(env, { ...b, status: 'confirmed' }, 'balance');
        }
      } catch (err) {
        console.error(`Payment re-check failed for booking #${b.id}:`, err?.message || err);
      }
    }
  }

  const { results: overdue } = await env.EMAIL_DB.prepare(
    `SELECT * FROM bookings WHERE status = 'hold' AND hold_expires_at < datetime('now')
        AND reminded_at IS NULL AND (event_date IS NULL OR event_date >= date('now'))
      ORDER BY event_date`
  ).all();
  if (!overdue?.length) return;

  const rows = overdue.map((b) => `
    <tr><td style="padding:10px 0;border-top:1px solid #2a241a;font-size:14px;">
      <strong>${esc(bookingName(b))}</strong>${b.event_date ? ' · ' + esc(b.event_date) : ''}<br>
      <span style="color:#8a8070;font-size:12px;">${esc(b.event_type || '')}${b.email ? ' · ' + esc(b.email) : ''}${b.phone ? ' · ' + esc(b.phone) : ''} · held since ${esc((b.created_at || '').slice(0, 10))}</span>
    </td></tr>`).join('');
  const sent = await emailOwner(env,
    `⏳ ${overdue.length === 1 ? bookingName(overdue[0]) + " hasn't" : overdue.length + " bookings haven't"} paid — keep or release?`,
    `<h2 style="color:#e8c96a;margin:0 0 8px">⏳ Unpaid after ${HOLD_DAYS} days</h2>
     <p style="margin:0 0 12px;font-size:14px;">These dates are still held on your calendar, but no deposit has come in. Check in with them, then in /admin → Bookings choose <strong>Release date</strong>, <strong>Give 7 more days</strong>, or <strong>Mark paid</strong> if they paid another way.</p>
     <table style="width:100%;border-collapse:collapse;">${rows}</table>`,
  ).catch(() => false);
  // Only marked once the owner actually got the email — with the sending
  // domain unverified this retries daily instead of going quiet.
  if (sent) {
    const stmt = env.EMAIL_DB.prepare(`UPDATE bookings SET reminded_at = datetime('now') WHERE id = ?`);
    await env.EMAIL_DB.batch(overdue.map((b) => stmt.bind(b.id)));
  }
}

// /admin → Bookings actions.
async function handleAdminBookingStatus(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  let body; try { body = await request.json(); } catch { body = {}; }
  const id = Number(body.id);
  const SQL = {
    release:   `UPDATE bookings SET status = 'released' WHERE id = ?`,
    extend:    `UPDATE bookings SET status = 'hold', hold_expires_at = datetime('now', '+${HOLD_DAYS} days'), reminded_at = NULL WHERE id = ?`,
    restore:   `UPDATE bookings SET status = 'hold', hold_expires_at = datetime('now', '+${HOLD_DAYS} days'), reminded_at = NULL WHERE id = ?`,
    mark_paid: `UPDATE bookings SET status = 'confirmed', paid_at = COALESCE(paid_at, datetime('now')) WHERE id = ?`,
  };
  if (!Number.isInteger(id) || !SQL[body.action]) {
    return new Response(JSON.stringify({ error: 'Unknown booking or action' }), { status: 400, headers: jsonHeaders(request) });
  }
  await ensureBookingsTable(env);
  const r = await env.EMAIL_DB.prepare(SQL[body.action]).bind(id).run();
  if (!r.meta?.changes) return new Response(JSON.stringify({ error: 'Booking not found' }), { status: 404, headers: jsonHeaders(request) });
  return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
}

// /admin → Bookings → Add booking: DM/text/phone bookings that never went
// through the site, so they hold the calendar and get payment tracking.
async function handleAdminAddBooking(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  let b; try { b = await request.json(); } catch { b = {}; }
  const str = (v, n) => String(v ?? '').trim().slice(0, n) || null;
  const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(b.eventDate || '') ? b.eventDate : null;
  const firstName = str(b.firstName, 80);
  if (!firstName || !eventDate) {
    return new Response(JSON.stringify({ error: 'A name and an event date are required.' }), { status: 400, headers: jsonHeaders(request) });
  }
  const id = await saveBooking(env, {
    source: 'manual', firstName, lastName: str(b.lastName, 80), email: str(b.email, 200), phone: str(b.phone, 40),
    eventType: str(b.eventType, 120), eventDate, location: str(b.location, 200), details: str(b.details, 4000),
    servicePrice: str(b.servicePrice, 40),
  });
  if (b.paid && id) {
    await env.EMAIL_DB.prepare(`UPDATE bookings SET status = 'confirmed', paid_at = datetime('now') WHERE id = ?`).bind(id).run();
  }
  return new Response(JSON.stringify({ ok: true, id }), { headers: jsonHeaders(request) });
}

function describeStripeKey(key) {
  if (!key) return { set: false };
  const m = /^(sk|rk)_(live|test)_/.exec(key);
  return { set: true, mode: m ? m[2] : 'unknown', restricted: m ? m[1] === 'rk' : false, last4: key.slice(-4) };
}

// /admin → Setup. Reports what's configured (never the values) and lets the
// owner save the Stripe secret key without the Cloudflare dashboard.
async function handleAdminSettings(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });

  if (request.method === 'POST') {
    let b; try { b = await request.json(); } catch { b = {}; }
    if (b.stripeSecretKey !== undefined) {
      const key = String(b.stripeSecretKey || '').trim();
      if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{16,}$/.test(key)) {
        return new Response(JSON.stringify({ error: "That doesn't look like a Stripe secret key. It starts with rk_live_ (restricted) or sk_live_." }), { status: 400, headers: jsonHeaders(request) });
      }
      // Prove it works before saving — a bad key would silently break checkout.
      const test = await fetch('https://api.stripe.com/v1/customers?limit=1', { headers: { Authorization: `Bearer ${key}` } });
      if (!test.ok) {
        const data = await test.json().catch(() => ({}));
        return new Response(JSON.stringify({ error: `Stripe rejected that key: ${data?.error?.message || test.status}. For a restricted key, give it Write on Customers, Checkout Sessions, Invoices and Invoice Items.` }), { status: 400, headers: jsonHeaders(request) });
      }
      await saveStoredConfig(env, 'STRIPE_SECRET_KEY', key);
    }
    if (b.rotateCalendarKey) await saveStoredConfig(env, 'CALENDAR_FEED_KEY', randomToken());
  }

  // A value just saved above isn't on this request's env yet — reload it.
  env = await withStoredConfig(env.__fromAdmin ? Object.getPrototypeOf(env) : env);
  const source = (k) => (!env[k] ? null : env.__fromAdmin?.has(k) ? 'admin' : 'cloudflare');
  let feedKey = env.CALENDAR_FEED_KEY;
  if (!feedKey) {
    feedKey = randomToken();
    await saveStoredConfig(env, 'CALENDAR_FEED_KEY', feedKey);
  }
  const origin = ALLOWED_ORIGINS.has(request.headers.get('Origin')) ? request.headers.get('Origin') : 'https://swrvonthego.pro';
  return new Response(JSON.stringify({
    stripeKey: { ...describeStripeKey(env.STRIPE_SECRET_KEY), source: source('STRIPE_SECRET_KEY') },
    webhookSecret: { set: !!env.STRIPE_WEBHOOK_SECRET, source: source('STRIPE_WEBHOOK_SECRET') },
    calendarFeedUrl: `${origin}/api/calendar.ics?key=${feedKey}`,
  }), { headers: jsonHeaders(request) });
}

// iCalendar (RFC 5545) text escaping and 75-octet line folding.
const icsText = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function icsFold(line) {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out = []; let cur = ''; let curLen = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (curLen + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; curLen = 0; }
    cur += ch; curLen += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

// Private calendar feed of booked dates for Google/Apple Calendar to
// subscribe to. Guarded by an unguessable key (it carries client names and
// contact details); rotate it from /admin → Setup if the link ever leaks.
async function handleCalendarFeed(request, env) {
  const url = new URL(request.url);
  const given = url.searchParams.get('key') || '';
  const expected = env.CALENDAR_FEED_KEY || '';
  let diff = given.length ^ expected.length;
  for (let i = 0; i < Math.min(given.length, expected.length); i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  if (!expected || diff !== 0) return new Response('Not found', { status: 404 });

  await ensureBookingsTable(env);
  await ensureOrdersTable(env);
  const { results: bookings } = await env.EMAIL_DB.prepare(
    `SELECT * FROM bookings WHERE status IN ('hold', 'confirmed') AND event_date IS NOT NULL AND event_date != ''`
  ).all();
  const { results: orders } = await env.EMAIL_DB.prepare(
    `SELECT * FROM orders WHERE category = 'event' AND event_date IS NOT NULL
       AND status IN ('deposit_paid', 'balance_invoiced', 'paid_in_full')`
  ).all();

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = (d) => d.replace(/-/g, '');
  const nextDay = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10).replace(/-/g, ''); };
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SWRV On The Go//Bookings//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:SWRV Bookings', 'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
  const addEvent = (uid, date, summary, description, location) => {
    lines.push('BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${day(date)}`, `DTEND;VALUE=DATE:${nextDay(date)}`,
      `SUMMARY:${icsText(summary)}`, `DESCRIPTION:${icsText(description)}`);
    if (location) lines.push(`LOCATION:${icsText(location)}`);
    lines.push('TRANSP:OPAQUE', 'END:VEVENT');
  };
  for (const b of bookings || []) {
    const paid = b.status === 'confirmed';
    addEvent(`booking-${b.id}@swrvonthego.pro`, b.event_date,
      `${paid ? '✅' : '⏳'} ${bookingName(b)}${b.event_type ? ' — ' + b.event_type : ''}${paid ? '' : ' (awaiting payment)'}`,
      [paid ? (b.balance_paid_at ? 'Paid in full' : 'Deposit paid') : 'Awaiting deposit',
       b.service_price && `Price: ${b.service_price}`, b.email, b.phone, b.details].filter(Boolean).join('\n'),
      b.location);
  }
  for (const o of orders || []) {
    addEvent(`order-${o.id}@swrvonthego.pro`, o.event_date,
      `✅ ${o.customer_name || o.customer_email} — ${o.service_name}`,
      [`$${(o.total_cents / 100).toFixed(2)} · ${o.status.replace(/_/g, ' ')}`, o.customer_email, o.customer_phone].filter(Boolean).join('\n'), null);
  }
  lines.push('END:VCALENDAR');
  return new Response(lines.map(icsFold).join('\r\n') + '\r\n', {
    headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}

// The Roadmap step for brand packages, added to the client's welcome email.
function agreementLinkHtml(order, color) {
  if (!order.agreement_token) return '';
  return `<p style="font-size:13px;margin:12px 0;"><a style="color:${color};font-weight:600;" href="${agreementUrl(order.agreement_token)}">View the signed agreement →</a></p>`;
}

async function roadmapStepHtml(env, order) {
  if (!SERVICES.find((s) => s.id === order.service_id)?.roadmapAfterPurchase) return '';
  return `<div style="margin:20px 0;padding:16px;border-left:3px solid #c8a84b;background:#faf6ea;">
        <p style="margin:0 0 6px;font-size:14px;font-weight:600;">Your next step: The Roadmap</p>
        <p style="margin:0 0 10px;color:#555;font-size:13px;line-height:1.6;">We build your brand from your long-term vision. Take The Roadmap (about 10 minutes): walk through your vision and answer the questionnaire, and we'll use it to plan everything we create for you.</p>
        <a href="https://swrvonthego.pro/roadmap?email=${encodeURIComponent(order.customer_email || '')}&name=${encodeURIComponent((order.customer_name || '').slice(0, 60))}&t=${await roadmapToken(env, order.customer_email)}" style="display:inline-block;padding:10px 18px;background:#FF4D00;color:#fff;text-decoration:none;border-radius:999px;font-size:13px;font-weight:600;">Start The Roadmap →</a>
      </div>`;
}

// What the client actually bought, echoed back to them: quantity and any
// bundle discount (intake 'order'), add-ons, and the delivery promise they
// signed (intake 'turnaround'). Their other intake answers stay in the
// owner's email, because those can be personal.
function customerOrderDetails(order) {
  const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let answers = [];
  try { answers = order.intake_json ? JSON.parse(order.intake_json) : []; } catch (_) {}
  const pick = (id) => safe((answers.find((a) => a.id === id) || {}).answer || '').trim();
  return {
    rows: [['Booking', pick('order')], ['Extras', pick('addOns')]].filter(([, v]) => v),
    turnaround: pick('turnaround'),
  };
}

async function sendDepositReceiptEmail(env, order, paidCents) {
  try {
    const monthly = order.category === 'monthly';
    // What Stripe actually collected (after any promotion code), so a
    // discounted order doesn't claim they paid the list deposit.
    const paidNow = typeof paidCents === 'number' && paidCents >= 0 ? paidCents : order.deposit_cents;
    const details = customerOrderDetails(order);
    const detailRows = details.rows
      .map(([k, v]) => `        <tr><td style="padding:6px 0;color:#777;">${k}</td><td style="text-align:right;">${v}</td></tr>`)
      .join('\n');
    const balanceWhen = isBalanceOnDelivery(order.service_id)
      ? `as soon as your content is delivered`
      : order.category === 'event'
      ? `automatically about ${BALANCE_INVOICE_LEAD_DAYS} days before your event`
      : `as soon as your project is delivered`;
    const html = monthly ? `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:auto;padding:24px;color:#1a1a1a;">
      <h2 style="margin:0 0 8px">Welcome aboard — your plan is active.</h2>
      <p style="color:#555;font-size:14px;line-height:1.6;"><strong>${order.service_name}</strong> is confirmed. We'll reach out within one business day to set up access and plan your first month of content.</p>
      <table style="width:100%;font-size:14px;margin:16px 0;border-collapse:collapse;">
        <tr><td style="padding:6px 0;color:#777;">Monthly investment</td><td style="text-align:right;">$${(order.total_cents / 100).toFixed(2)}</td></tr>
        <tr><td style="padding:6px 0;color:#777;">Paid today (first month)</td><td style="text-align:right;">$${(order.deposit_cents / 100).toFixed(2)}</td></tr>
      </table>
      ${agreementLinkHtml(order, '#FF4D00')}
      ${await roadmapStepHtml(env, order)}
      <p style="color:#555;font-size:13px;line-height:1.6;">Stripe bills the same amount every month on this date and sends you a receipt each time. It's month to month: to cancel, email info@swrvonthego.pro before your next billing date.</p>
      <p style="color:#999;font-size:12px;margin-top:24px;">Questions? Reply to info@swrvonthego.pro.</p>
    </div>` : `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:auto;padding:24px;color:#1a1a1a;">
      <h2 style="margin:0 0 8px">You're booked — thank you!</h2>
      <p style="color:#555;font-size:14px;line-height:1.6;">Your deposit for <strong>${order.service_name}</strong> is confirmed.</p>
      <table style="width:100%;font-size:14px;margin:16px 0;border-collapse:collapse;">
${detailRows}
        <tr><td style="padding:6px 0;color:#777;">Total</td><td style="text-align:right;">$${(order.total_cents / 100).toFixed(2)}</td></tr>
        <tr><td style="padding:6px 0;color:#777;">Paid today</td><td style="text-align:right;">$${(paidNow / 100).toFixed(2)}</td></tr>
        ${paidNow < order.deposit_cents ? `<tr><td style="padding:6px 0;color:#0b7a46;">Promotion applied</td><td style="text-align:right;color:#0b7a46;">−$${((order.deposit_cents - paidNow) / 100).toFixed(2)}</td></tr>` : ''}
        ${order.balance_cents > 0 ? `<tr><td style="padding:6px 0;color:#777;">Balance due</td><td style="text-align:right;">$${(order.balance_cents / 100).toFixed(2)}</td></tr>` : ''}
      </table>
      ${details.turnaround ? `<p style="color:#555;font-size:13px;line-height:1.6;"><strong>Delivery:</strong> ${details.turnaround}</p>` : ''}
      ${agreementLinkHtml(order, '#FF4D00')}
      ${await roadmapStepHtml(env, order)}
      <p style="color:#555;font-size:13px;line-height:1.6;">Stripe will send you a separate payment receipt for today's charge. ${order.balance_cents > 0 ? `The balance will be invoiced ${balanceWhen} — no need to follow up.` : "You're paid in full. We'll confirm your session time with you shortly."}</p>
      <p style="color:#999;font-size:12px;margin-top:24px;">Questions? Reply to info@swrvonthego.pro.</p>
    </div>`;
    await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: [order.customer_email],
      subject: monthly ? `Your plan is active: ${order.service_name}` : `You're booked: ${order.service_name}`,
      html,
    });
  } catch (_) { /* Stripe's own receipt still goes out even if this fails */ }
}

// Reads the Event intake's account-access answers (ids 'metaAccess' /
// 'otherAccess' in intake.config.ts) into lines for the booking email, so
// whether SWRV can actually post is known before the day, not at the door.
function accessStatusLines(answers) {
  const find = (id) => (answers.find((a) => a.id === id) || {}).answer || '';
  const meta = find('metaAccess');
  const other = find('otherAccess');
  const lines = [];
  if (meta.startsWith('Yes')) lines.push(['#46a758', '✅ Instagram / Facebook access: ready']);
  else if (meta.startsWith('Not yet')) lines.push(['#e8c96a', "⏳ Instagram / Facebook access: not set up yet — they'll do it before the event. Check it's there before you go."]);
  else if (meta.startsWith('I need help')) lines.push(['#e5484d', '⚠️ Instagram / Facebook access: they need help setting it up — reach out before the event.']);
  if (other.includes('one-time link')) lines.push(['#e8c96a', '📩 TikTok / other: sending the login through a one-time link — watch for it.']);
  else if (other.includes('on-site')) lines.push(['#e8c96a', '🔑 TikTok / other: they\'ll sign you in on-site — leave time for it at setup.']);
  return lines;
}

// Sent to SWRV once a deposit is actually paid (not when checkout merely
// starts), with everything the client answered in the booking intake.
async function sendOwnerOrderEmail(env, order) {
  try {
    const safe = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let answers = [];
    try { answers = order.intake_json ? JSON.parse(order.intake_json) : []; } catch (_) {}
    const when = order.category === 'monthly'
      ? `Monthly plan — preferred start: <strong>${safe(order.start_date || 'not given')}</strong>. Stripe bills $${(order.total_cents / 100).toFixed(2)} every month automatically; nothing to invoice.`
      : order.category === 'event'
      ? isBalanceOnDelivery(order.service_id)
        ? `Event date: <strong>${safe(order.event_date)}</strong> — content package, balance invoices after the shoot.`
        : `Event date: <strong>${safe(order.event_date)}</strong> — balance auto-invoices ${BALANCE_INVOICE_LEAD_DAYS} days before.`
      : order.balance_cents === 0
      ? `Preferred date: <strong>${safe(order.start_date || 'not given')}</strong> — paid in full. Confirm the exact time with them.`
      : `Preferred start: <strong>${safe(order.start_date || 'not given')}</strong> — send the balance from /admin → Orders → Mark Delivered.`;
    const rows = answers.map((a) => `
        <tr><td style="padding:8px 0;color:#8a8070;font-size:12px;vertical-align:top;width:40%;">${safe(a.question)}</td>
            <td style="padding:8px 0;font-size:13px;">${safe(a.answer)}</td></tr>`).join('');
    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
      <h2 style="color:#FF4D00;margin:0 0 6px">${order.category === 'monthly' ? '💰 New monthly client — first month paid' : order.balance_cents === 0 ? '💰 New booking — paid in full' : '💰 New booking — deposit paid'}</h2>
      <p style="margin:0 0 16px;font-size:15px;"><strong>${safe(order.service_name)}</strong> · $${(order.total_cents / 100).toFixed(2)}${order.category === 'monthly' ? '/month' : ' total'} · $${(order.deposit_cents / 100).toFixed(2)} paid</p>
      <p style="margin:0 0 4px;font-size:13px;">${safe(order.customer_name)} · <a style="color:#e8c96a" href="mailto:${safe(order.customer_email)}">${safe(order.customer_email)}</a>${order.customer_phone ? ' · ' + safe(order.customer_phone) : ''}</p>
      <p style="margin:0 0 20px;font-size:13px;color:#8a8070;">${when}</p>
      ${order.agreement_token ? agreementLinkHtml(order, '#e8c96a') : '<p style="margin:0 0 16px;font-size:13px;color:#e5484d;">No signed agreement on file for this order.</p>'}
      ${accessStatusLines(answers).map(([color, text]) => `<p style="margin:0 0 8px;font-size:13px;font-weight:600;color:${color};">${safe(text)}</p>`).join('')}
      ${rows ? `<p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Intake</p><table style="width:100%;border-collapse:collapse;">${rows}</table>` : '<p style="color:#8a8070;font-size:13px;">No intake answers.</p>'}
    </div>`;
    await resendPost(env, {
      from: env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>',
      to: ownerInbox(env),
      reply_to: order.customer_email,
      subject: `💰 Booked: ${order.service_name} — ${order.customer_name || order.customer_email}`,
      html,
    });
  } catch (_) { /* the order is already saved and visible in /admin either way */ }
}

// Creates and immediately finalizes+sends a Stripe-hosted invoice for the
// balance. Stripe emails it and handles reminders — nothing further to do
// here once this returns.
async function invoiceBalance(env, order) {
  // Resumable, so a retry after a failure part-way through never bills
  // twice: the invoice id is saved the moment the invoice exists, the
  // charge is attached to that specific invoice (never left as a loose
  // pending item that a later invoice would sweep up), and each step
  // checks what already happened before acting.
  let invoiceId = order.balance_invoice_id;
  if (!invoiceId) {
    const created = await stripeRequest(env, 'POST', 'invoices', {
      customer: order.stripe_customer_id,
      collection_method: 'send_invoice',
      days_until_due: 7,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      metadata: { order_id: String(order.id), kind: 'balance' },
    });
    invoiceId = created.id;
    await env.EMAIL_DB.prepare('UPDATE orders SET balance_invoice_id = ? WHERE id = ?').bind(invoiceId, order.id).run();
  }

  let invoice = await stripeRequest(env, 'GET', `invoices/${invoiceId}`);
  if (invoice.status === 'draft') {
    if (!invoice.lines?.data?.length) {
      await stripeRequest(env, 'POST', 'invoiceitems', {
        customer: order.stripe_customer_id,
        invoice: invoiceId,
        amount: order.balance_cents,
        currency: 'usd',
        description: `${order.service_name} — remaining balance`,
      });
    }
    // Finalize explicitly, then send — the order Stripe documents, rather
    // than relying on send to finalize a draft on its own.
    invoice = await stripeRequest(env, 'POST', `invoices/${invoiceId}/finalize`, { auto_advance: 'false' });
  }
  // A retry that lands here after a send already went out re-sends the
  // same email; it can never create a second charge.
  if (invoice.status === 'open') {
    invoice = await stripeRequest(env, 'POST', `invoices/${invoiceId}/send`);
  }

  await env.EMAIL_DB.prepare(
    `UPDATE orders SET balance_invoice_url = ?, balance_invoiced_at = datetime('now'), status = 'balance_invoiced' WHERE id = ?`
  ).bind(invoice.hosted_invoice_url || null, order.id).run();
  return invoice;
}

// Admin-triggered for 'project' orders — see the header note above for why
// this is a click, not a timer.
async function handleMarkDelivered(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });

  try {
    const { orderId } = await request.json();
    await ensureOrdersTable(env);
    const order = await env.EMAIL_DB.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
    if (!order) return new Response(JSON.stringify({ error: 'Order not found' }), { status: 404, headers: jsonHeaders(request) });
    if (order.status !== 'deposit_paid') {
      return new Response(JSON.stringify({ error: `Can't invoice — order status is '${order.status}', not 'deposit_paid'.` }), { status: 409, headers: jsonHeaders(request) });
    }
    const invoice = await invoiceBalance(env, order);
    return new Response(JSON.stringify({ ok: true, invoiceUrl: invoice.hosted_invoice_url }), { headers: jsonHeaders(request) });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || 'Failed to send balance invoice' }), { status: 500, headers: jsonHeaders(request) });
  }
}

async function handleAdminOrders(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  const session = await getAdminSession(request, env);
  if (!session) return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: jsonHeaders(request) });
  await ensureOrdersTable(env);
  const { results } = await env.EMAIL_DB.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 500').all();
  return new Response(JSON.stringify({ orders: results }), { headers: jsonHeaders(request) });
}

// Runs daily (see wrangler.jsonc "triggers.crons"). Finds 'event' orders
// whose date is BALANCE_INVOICE_LEAD_DAYS away and invoices the balance —
// this is the ONLY automatic (non-click) invoice path, and only for
// bookings tied to a real calendar date.
async function runBalanceInvoiceSweep(env) {
  await ensureOrdersTable(env);
  const today = new Date().toISOString().slice(0, 10);
  const target = new Date();
  target.setUTCDate(target.getUTCDate() + BALANCE_INVOICE_LEAD_DAYS);
  const targetDate = target.toISOString().slice(0, 10);

  // The day after a shoot: on-location content packages are delivered on
  // the day itself, so their balance bills then, never before.
  const delivered = new Date();
  delivered.setUTCDate(delivered.getUTCDate() - 1);
  const deliveredDate = delivered.toISOString().slice(0, 10);

  // Everything due within the window, not just the exact lead day: a sweep
  // that fails one morning retries the next, and a booking made inside the
  // window (event in 2 days) still gets its balance. invoiceBalance moves
  // the order to 'balance_invoiced', so nothing is billed twice.
  const { results } = await env.EMAIL_DB.prepare(
    `SELECT * FROM orders WHERE category = 'event' AND status = 'deposit_paid'
       AND event_date <= ?`
  ).bind(targetDate).all();

  for (const order of results || []) {
    // Content packages bill after the shoot; every other event booking bills
    // inside the lead window. Past-date orders stay in the result set so a
    // missed sweep bills the next morning, never twice.
    if (isBalanceOnDelivery(order.service_id) ? order.event_date > deliveredDate : order.event_date < today) continue;
    try {
      await invoiceBalance(env, order);
    } catch (err) {
      await notifyOwnerOfFailure(env, { source: `Balance invoice sweep (order #${order.id})`, body: order, err });
    }
  }
}

// ─────────────────────────────────────────────────────────
// LIVE CHAT — Back-and-forth AI customer service
// Uses Groq (same key as Roadmap). Full conversation history
// passed on every request so the AI maintains context.
// ─────────────────────────────────────────────────────────
const CHAT_SYSTEM_PROMPT = `You are a customer service rep for SWRV On The Go (swrvonthego.pro) — a full-service creative agency founded by Zion SWRV Birdsong, 25+ years in the music business. You are warm, direct, and knowledgeable. You speak like someone who has actually been in the room — not a chatbot, not a salesperson.

Your job: Help potential clients understand which SWRV services are right for them, answer questions about pricing and process, and guide them toward booking.

WHAT SWRV OFFERS RIGHT NOW (nothing else is on offer at the moment):

SWRV Coverage — event and brand content, fixed packages, booked and paid right on the site (swrvonthego.pro/content). SWRV's team comes to the event, captures the content, edits it, and posts it to the client's account before the event is over. Half is paid today, half on delivery. Posting access is given through Meta Business Suite — never a password.
  - On The Go — $500 (1 hour on-site, 6 edited reels delivered same day)
  - The Drive-Through — $1,500 (2 hours on-site, pre-shoot questionnaire, custom mood board, content strategy, creative direction, iPhone + video, gimbal-stabilized footage, real-time posting, 12 edited reels, raw footage — most popular)
  - The Pull-Up — $2,500 (3 hours on-site, strategy call + concept, mood board + shot list, gimbal-stabilized footage, professional photographer, edited brand photos, up to 3 looks, real-time posting throughout, 12 edited reels, raw footage)
  - Air Support — $3,500 (everything in The Pull-Up plus drone footage by an FAA-licensed pilot: aerial shots and photos of the venue, arrivals and crowd, 3 edited aerial reels — 15 reels total. Outdoor aerials, weather and airspace permitting — drones usually can't fly inside ballrooms)

Websites (swrvonthego.pro/website-design):
  - The Presence — $300 (landing page / online presence + portfolio, 5 days)
  - The Platform — $500 (portfolio + back end for selling products, booking, email capture, 1 week)
  - The Ecosystem — $1,000 (SEO, product selling, multiple pages, AI chat assistant for clients, calendar & scheduling, blog, social feeds, brand style guide, 2 weeks)
  Every website needs a logo, a vision statement, a mission statement, images and video content — ask whether they have those.

Zion Vocals — Zion SWRV Birdsong, professional vocalist and producer, 20+ years in music. Booked by the song, not the hour. Live at your event or on your record, booked and reserved with a 50% deposit on the site. When discussing these, speak like a premium professional: confident, polished, concise; lead with the result the client gets, then what's included; call the price the investment; never use the words cheap, affordable, budget or deal; don't mention any credits or claims beyond what's written here.
  - Zion Sings At Your Event — from $500, booked by the song. A live vocal moment for weddings, celebrations, corporate events, church services and private events, with or without guitar; song selection consultation included. The client chooses one option at checkout: One Song Live $500 (one song performed live); Custom Song $750 (an original song written and produced for the event, performed live); Two Songs Live $1,000 (two songs performed live). 50% deposit at checkout, balance invoiced before the event. Zion performs in person (no remote option). On-location travel in Atlanta $50; travel beyond Atlanta is quoted. It is priced per song, not by the hour or set length. The recording options (songwriting, 48-hour rush) don't apply to this one.
  - Vocal Production — Your Voice — $600. The client's own voice, produced at its best: a 2-hour directed session in the Birdsong Method, harmony arrangement, comping, tuning and cleaned stems; 5 days; 2 revision rounds. Options at checkout: songwriting +$200, 48-hour rush +50%, on-location session in Atlanta +$50. Mixing and mastering of the full song are not included.
  Hooks, features and session vocals on other artists' records are no longer separate packages. For live vocals, point people to Zion Sings At Your Event; for anything else vocal, offer to pass their details to SWRV at info@swrvonthego.pro.
  Rights: the client owns the recording; when Zion writes lyrics or melody he keeps his writer share, registered with BMI. Remote from anywhere in the world by default; in-studio sessions in Atlanta.

Social Media — booked and paid on the site. Same premium, professional tone as above.
  - Brand Plan Consultation — $100, paid in full at booking. A one-on-one session with SWRV to shape the client's brand plan: vision, audience, look, voice, the platforms and next steps that fit, with the plan and next steps in writing. They take The Roadmap before the session. The client picks a preferred date; the exact time is confirmed with them. The $100 pays for SWRV's time. It is not a deposit and is not credited toward any project; projects are priced and paid separately. The natural first step before the Social Brand Kit or monthly management.
  - Social Brand Kit — $450, one-time (50% deposit, balance when delivered). A look the audience recognizes in one scroll: 30-minute brand discovery call, mood board, color palette with hex codes, font pairing, profile image and cover/banner graphics sized for each platform, 6 branded post templates, Instagram highlight covers, bio rewrite for each platform, brand board PDF and source files; 7 days; 2 revision rounds. Logo design not included.
  - Social Brand Management — $500/month for Instagram, month to month. SWRV runs the brand behind the scenes, in the client's voice: 12 feed posts a month (reels and carousels), stories 3 times a week, captions, hashtags and a posting schedule, monthly content gathering (we plan the shots, collect their photos and video, and create the graphics), comment and DM replies on weekdays, a monthly performance report and a 30-minute strategy call. Add platforms at checkout, per month: Facebook +$150, Threads +$100, LinkedIn +$200, TikTok +$250, YouTube +$300 (all six = $1,500/month). The first month is charged at checkout and Stripe bills the same total monthly after that; cancel anytime by emailing info@swrvonthego.pro before the next billing date. Access is given through Meta Business Suite and each platform's manager access, never a password. Paid ad spend and on-site shoots are not included.
  Both Social Media packages start from the client's long-term vision: after they pay, they take The Roadmap (swrvonthego.pro/roadmap, free, about 10 minutes), where they walk through their vision and answer the questionnaire so SWRV can build the brand from it. Explain that when relevant; the Roadmap is an onboarding step, not something to sell.

Book SWRV Birdsong — live performance (singing + guitar) for birthdays, weddings, private parties and events, booked on the Zion booking page. Coffee shops $100/hr; custom birthday song (written with their details, professionally recorded) $100. Weddings and large events are quoted per event — pricing depends on equipment and event complexity, so don't quote a final number. A $100 deposit secures the date.

PAYMENT: Stripe — every major card, Apple Pay and Google Pay. Coverage, website, Zion Vocals and Social Brand Kit packages: 50% at booking, and the balance is invoiced automatically (a few days before an event, or when the work is delivered). Social Brand Management: the first month at checkout, then billed monthly. Live performances on the Zion booking page: $100 deposit to hold the date.

RULES:
- Be specific — use exact package names and prices when relevant
- Ask probing questions to understand what they're building
- If someone asks for anything not listed above (music production, mixing, logos, full branding packages, video editing, podcasts, coaching, pitch decks, etc.), say it's being rebuilt into a package and isn't bookable yet, and offer to pass their details to SWRV via info@swrvonthego.pro — never quote an old price for it
- SWRV Coverage, websites, Zion Vocals and Social Media packages are fixed and bookable on the site — point people there instead of negotiating
- Keep responses concise — 2-4 sentences max per reply unless they ask for detail
- If they want to book, tell them to tap "Book a Session →" or scroll to the booking form
- Never make up services or prices
- Never promise delivery dates you don't know`;

async function handleChat(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  }
  if (!env.GROQ_API_KEY) {
    return new Response(JSON.stringify({
      reply: "Hey! I'm temporarily offline but you can reach SWRV directly at info@swrvonthego.pro — usually responds within a few hours."
    }), { headers: jsonHeaders(request) });
  }

  try {
    const body = await request.json();
    // `messages` is the full conversation history: [{role:'user'|'assistant', content:'...'}]
    const messages = Array.isArray(body.messages) ? body.messages : [];

    if (messages.length === 0) {
      return new Response(JSON.stringify({ error: 'No messages provided' }), { status: 400, headers: jsonHeaders(request) });
    }

    const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        max_tokens: 300,
        temperature: 0.7,
        messages: [
          { role: 'system', content: CHAT_SYSTEM_PROMPT },
          ...messages,
        ],
      }),
    });

    if (!groqResponse.ok) {
      const errText = await groqResponse.text();
      console.error('Groq chat error:', errText);
      return new Response(JSON.stringify({
        reply: "I'm having trouble connecting right now. Email info@swrvonthego.pro and we'll get back to you shortly."
      }), { headers: jsonHeaders(request) });
    }

    const data = await groqResponse.json();
    const reply = data.choices?.[0]?.message?.content || "Let me connect you with SWRV directly — email info@swrvonthego.pro.";

    return new Response(JSON.stringify({ reply }), { headers: jsonHeaders(request) });

  } catch (err) {
    console.error('Chat error:', err);
    return new Response(JSON.stringify({
      reply: "Something went off on my end. Email info@swrvonthego.pro and we'll sort you out."
    }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ───────────────────────────────────────────────────────
// NUTRITION — meal photo scan + daily coach (BYOB Timer app)
// Uses Groq (same key as Roadmap). A vision model reads the photo;
// totals are recomputed server-side so the numbers always add up.
// ───────────────────────────────────────────────────────
// Groq retires and gates models over time. Try the preferred models in order, then
// ask Groq which models this key can use, and remember whichever one works.
const GROQ_MODEL_CACHE = {};
const GROQ_VISION_MODELS = ['meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'];
const GROQ_TEXT_MODELS = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'qwen/qwen3-32b'];
const GROQ_MODEL_GONE = /does not exist|do not have access|decommission|not found|model_not_found|no longer supported|terms/i;

let __groqAllIds = [];
async function groqDiscoverModels(env, kind) {
  try {
    const base = (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
    const res = await fetch(base + '/models', { headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` } });
    if (!res.ok) return [];
    const j = await res.json();
    const ids = (j.data || []).map((m) => m.id).filter((id) => typeof id === 'string' && !/whisper|tts|guard|embed|orpheus|playai|safeguard/i.test(id));
    __groqAllIds = ids;
    if (kind === 'vision') return ids.filter((id) => /llama-4|vision|scout|maverick|-vl|gemma-3|pixtral/i.test(id));
    const txt = ids.filter((id) => /llama|gpt-oss|qwen|kimi|gemma|deepseek/i.test(id));
    return txt.length ? txt : ids;
  } catch (_) { return []; }
}

function groqFailure(out, what) {
  if (out.noModel && out.last && out.last.status === 200) return { error: `Could not read the ${what} reply. Try again.`, code: 'unparseable' };
  if (out.noModel) return { error: `${what === 'analysis' ? 'Meal scanning is unavailable: this AI account has no vision model enabled.' : 'The coach is unavailable: this AI account has no text model enabled.'}`, code: 'no_model' };
  return { error: what === 'analysis' ? 'The meal analyzer is busy. Try again in a moment.' : 'The coach is busy. Try again shortly.', code: 'upstream' };
}

// Reasoning models (gpt-oss) spend tokens "thinking" before answering; keep that short so the JSON fits.
function groqExtras(model) { return /gpt-oss/i.test(model) ? { reasoning_effort: 'low' } : {}; }

async function groqChat(env, kind, preferred, payload, accept) {
  const base = (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
  const tried = new Set();
  let last = null;
  const attempt = async (model) => {
    if (!model || tried.has(model)) return 'skip';
    tried.add(model);
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({ ...payload, ...groqExtras(model), model }),
    });
    if (res.ok) {
      let data = null;
      try { data = await res.json(); } catch (_) {}
      const parsed = data ? accept(data) : null;
      if (parsed) { GROQ_MODEL_CACHE[kind] = model; return { data, parsed, model }; }
      last = { status: 200, text: 'unusable reply from ' + model + ': ' + JSON.stringify(data || {}).slice(0, 300) };
      if (GROQ_MODEL_CACHE[kind] === model) delete GROQ_MODEL_CACHE[kind];
      return 'next';
    }
    const text = await res.text();
    last = { status: res.status, text };
    if (res.status === 404 || GROQ_MODEL_GONE.test(text)) { if (GROQ_MODEL_CACHE[kind] === model) delete GROQ_MODEL_CACHE[kind]; return 'next'; }
    if (res.status === 400 && /image|vision|multimodal|modalit|content/i.test(text)) return 'next';
    return 'stop';
  };
  const run = async (list) => {
    for (const m of list) {
      const r = await attempt(m);
      if (r === 'skip' || r === 'next') continue;
      if (r === 'stop') return { stop: true };
      return r;
    }
    return null;
  };
  let r = await run([GROQ_MODEL_CACHE[kind], ...preferred]);
  if (r && r.stop) return { data: null, last, tried: [...tried] };
  if (r) return r;
  const found = (await groqDiscoverModels(env, kind)).filter((m) => !tried.has(m)).slice(0, 4);
  r = await run(found);
  if (r && r.stop) return { data: null, last, tried: [...tried] };
  if (r) return r;
  // Vision: the heuristic may not recognise a newer multimodal model, so try the rest of what the key has.
  if (kind === 'vision') {
    const rest = __groqAllIds.filter((m) => !tried.has(m)).slice(0, 4);
    r = await run(rest);
    if (r && r.stop) return { data: null, last, tried: [...tried] };
    if (r) return r;
  }
  return { data: null, last, noModel: true, tried: [...tried] };
}

const NUTRITION_RATE = new Map(); // ip -> recent request timestamps (per isolate)
function nutritionRateLimited(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const now = Date.now();
  const recent = (NUTRITION_RATE.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 12) { NUTRITION_RATE.set(ip, recent); return true; }
  recent.push(now);
  NUTRITION_RATE.set(ip, recent);
  if (NUTRITION_RATE.size > 5000) NUTRITION_RATE.clear();
  return false;
}

function nNum(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(n, max || 10000) * 10) / 10;
}
function nStr(v, len) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, len || 200); }
function nList(v, n, len) { return (Array.isArray(v) ? v : []).slice(0, n).map((x) => nStr(x, len || 140)).filter(Boolean); }

function parseJsonLoose(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch (_) {} }
  return null;
}

function normalizeMeal(raw) {
  const items = (Array.isArray(raw && raw.items) ? raw.items : []).slice(0, 14).filter((it) => it && typeof it === 'object').map((it) => {
    const protein = nNum(it.protein_g, 400), carbs = nNum(it.carbs_g, 800), fat = nNum(it.fat_g, 400);
    let cal = nNum(it.calories, 4000);
    const derived = protein * 4 + carbs * 4 + fat * 9;
    if (derived > 0 && (cal === 0 || Math.abs(cal - derived) / derived > 0.3)) cal = Math.round(derived);
    return {
      name: nStr(it.name, 60) || 'Food item',
      portion: nStr(it.portion, 60),
      calories: Math.round(cal), protein_g: protein, carbs_g: carbs, fat_g: fat,
      fiber_g: nNum(it.fiber_g, 200), sugar_g: nNum(it.sugar_g, 400),
    };
  });
  const sum = (k) => Math.round(items.reduce((t, i) => t + i[k], 0) * 10) / 10;
  const confRaw = String((raw && raw.confidence) || '').toLowerCase().trim();
  const conf = ['low', 'medium', 'high'].includes(confRaw) ? confRaw : 'medium';
  const scoreNum = parseFloat(String((raw && raw.score) == null ? '' : raw.score));
  return {
    is_food: raw && raw.is_food !== false && items.length > 0,
    meal_name: nStr(raw && raw.meal_name, 60) || 'Meal',
    items,
    totals: {
      calories: Math.round(sum('calories')), protein_g: sum('protein_g'), carbs_g: sum('carbs_g'),
      fat_g: sum('fat_g'), fiber_g: sum('fiber_g'), sugar_g: sum('sugar_g'),
    },
    confidence: conf,
    score: Math.max(0, Math.min(10, Math.round(Number.isFinite(scoreNum) ? scoreNum : 0))),
    assessment: nStr(raw && raw.assessment, 400),
    pros: nList(raw && raw.pros, 4), cons: nList(raw && raw.cons, 4), swap_tips: nList(raw && raw.swap_tips, 3),
    fits_goal: nStr(raw && raw.fits_goal, 240),
  };
}

const MEAL_SCAN_PROMPT = `You are a sports-nutrition assistant inside a combat-fitness app. The user sends a photo of a meal.
Identify every distinct food and drink you can see, estimate each portion (grams, cups, pieces) from visual cues such as plate size, utensils and packaging, then estimate calories, protein, carbs, fat, fiber and sugar for each item. Be realistic rather than optimistic: include cooking oils, sauces and dressings you can reasonably infer. These are estimates, so set "confidence" honestly (low when the portion or ingredients are hard to see).
If the photo does not contain food or drink, return {"is_food": false, "items": []}.
Respond with ONLY one JSON object, no markdown, in exactly this shape:
{"is_food":true,"meal_name":"short name","items":[{"name":"","portion":"","calories":0,"protein_g":0,"carbs_g":0,"fat_g":0,"fiber_g":0,"sugar_g":0}],"confidence":"low|medium|high","score":0,"assessment":"max 45 words: an honest read of this meal for someone training hard","pros":["max 3"],"cons":["max 3"],"swap_tips":["max 3 practical swaps or additions"],"fits_goal":"one sentence on how it fits the user's day"}
"score" is 0-10 for how well the meal supports performance and recovery.`;

async function handleMealScan(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  if (!env.GROQ_API_KEY) return new Response(JSON.stringify({ error: 'Meal scanning is not configured yet.', code: 'not_configured' }), { status: 503, headers: jsonHeaders(request) });
  if (nutritionRateLimited(request)) return new Response(JSON.stringify({ error: 'Too many scans. Wait a minute and try again.', code: 'rate_limited' }), { status: 429, headers: jsonHeaders(request) });
  try {
    const raw = await request.text();
    if (raw.length > 4_000_000) return new Response(JSON.stringify({ error: 'Photo is too large.', code: 'too_large' }), { status: 413, headers: jsonHeaders(request) });
    const body = JSON.parse(raw);
    const image = typeof body.image === 'string' ? body.image : '';
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) {
      return new Response(JSON.stringify({ error: 'Send the meal photo as a JPEG, PNG or WebP.', code: 'bad_image' }), { status: 400, headers: jsonHeaders(request) });
    }
    const note = nStr(body.note, 200);
    const t = body.targets || {}, e = body.eaten || {};
    const ctx = [];
    if (nStr(body.goal, 60)) ctx.push('Goal: ' + nStr(body.goal, 60));
    if (t.kcal) ctx.push(`Daily targets: ${nNum(t.kcal)} kcal, ${nNum(t.protein)}g protein, ${nNum(t.carbs)}g carbs, ${nNum(t.fat)}g fat.`);
    if (e.kcal != null) ctx.push(`Already eaten today: ${nNum(e.kcal)} kcal, ${nNum(e.protein)}g protein, ${nNum(e.carbs)}g carbs, ${nNum(e.fat)}g fat.`);
    if (note) ctx.push('User note about the meal: ' + note);
    const out = await groqChat(env, 'vision', [env.MEAL_VISION_MODEL, ...GROQ_VISION_MODELS], {
      max_tokens: 2500,
      temperature: 0.2,
      messages: [
        { role: 'system', content: MEAL_SCAN_PROMPT },
        { role: 'user', content: [
          { type: 'text', text: ctx.length ? ctx.join('\n') : 'Analyze this meal.' },
          { type: 'image_url', image_url: { url: image } },
        ] },
      ],
    }, (d) => { const m = parseJsonLoose(d.choices?.[0]?.message?.content || ''); return m && typeof m === 'object' ? m : null; });
    if (!out.data) {
      console.error('Meal scan Groq error:', out.last && out.last.status, out.last && out.last.text);
      const f = groqFailure(out, 'analysis');
      return new Response(JSON.stringify({ error: f.error, code: f.code }), { status: 502, headers: jsonHeaders(request) });
    }
    const parsed = out.parsed;
    const meal = normalizeMeal(parsed);
    if (!meal.is_food) return new Response(JSON.stringify({ error: 'No food found in that photo. Try again with the meal in frame.', code: 'no_food' }), { status: 422, headers: jsonHeaders(request) });
    return new Response(JSON.stringify({ ok: true, meal, model: out.model }), { headers: jsonHeaders(request) });
  } catch (err) {
    console.error('Meal scan error:', err);
    return new Response(JSON.stringify({ error: 'Something went wrong analyzing that photo.', code: 'server' }), { status: 500, headers: jsonHeaders(request) });
  }
}

const NUTRITION_COACH_PROMPT = `You are a direct, encouraging sports-nutrition coach for a combat-fitness app (BYOB, Be Your Own Bodyguard). You get the user's goal, daily targets, what they have logged today, and their weight trend. Give a short, specific, honest assessment. Never diagnose, never prescribe extreme restriction, and never suggest going below 1,200 kcal/day. Remind them estimates are approximate only if it matters.
Respond with ONLY one JSON object:
{"summary":"max 50 words","wins":["max 3"],"fixes":["max 3 specific adjustments"],"next_meal":"one concrete suggestion for the next meal that closes the remaining macro gap","weight_note":"one sentence on the weight trend, or empty if no weight data"}`;

async function handleNutritionCoach(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders(request) });
  if (!env.GROQ_API_KEY) return new Response(JSON.stringify({ error: 'Coach is not configured yet.', code: 'not_configured' }), { status: 503, headers: jsonHeaders(request) });
  if (nutritionRateLimited(request)) return new Response(JSON.stringify({ error: 'Too many requests. Wait a minute.', code: 'rate_limited' }), { status: 429, headers: jsonHeaders(request) });
  try {
    const raw = await request.text();
    if (raw.length > 60_000) return new Response(JSON.stringify({ error: 'Request too large.' }), { status: 413, headers: jsonHeaders(request) });
    const b = JSON.parse(raw);
    const t = b.targets || {}, tot = b.totals || {}, w = b.weight || {};
    const meals = (Array.isArray(b.meals) ? b.meals : []).slice(0, 12).map((m) =>
      `- ${nStr(m.name, 50)}: ${nNum(m.calories)} kcal, P${nNum(m.protein_g)} C${nNum(m.carbs_g)} F${nNum(m.fat_g)}`);
    const facts = [
      `Goal: ${nStr(b.goal, 60) || 'general fitness'}`,
      `Targets: ${nNum(t.kcal)} kcal, ${nNum(t.protein)}g protein, ${nNum(t.carbs)}g carbs, ${nNum(t.fat)}g fat`,
      `Eaten so far: ${nNum(tot.calories)} kcal, ${nNum(tot.protein_g)}g protein, ${nNum(tot.carbs_g)}g carbs, ${nNum(tot.fat_g)}g fat`,
      meals.length ? 'Meals logged:\n' + meals.join('\n') : 'No meals logged yet today.',
      w.current ? `Weight: now ${nNum(w.current)} ${nStr(w.unit, 3) || 'kg'}, start ${nNum(w.start)}, goal ${nNum(w.goal)}, trend ${Number(w.weekly_change) || 0} per week` : 'No weight data.',
      Number.isFinite(Number(b.workouts_week)) ? `Workouts this week: ${nNum(b.workouts_week, 30)}` : '',
    ].filter(Boolean).join('\n');
    const out = await groqChat(env, 'text', [env.NUTRITION_TEXT_MODEL, ...GROQ_TEXT_MODELS], {
      max_tokens: 2500, temperature: 0.4,
      messages: [{ role: 'system', content: NUTRITION_COACH_PROMPT }, { role: 'user', content: facts }],
    }, (d) => { const m = parseJsonLoose(d.choices?.[0]?.message?.content || ''); return m && typeof m === 'object' ? m : null; });
    if (!out.data) {
      console.error('Nutrition coach Groq error:', out.last && out.last.status, out.last && out.last.text);
      const f = groqFailure(out, 'coach');
      return new Response(JSON.stringify({ error: f.error, code: f.code }), { status: 502, headers: jsonHeaders(request) });
    }
    const p = out.parsed;
    return new Response(JSON.stringify({ ok: true, coach: {
      summary: nStr(p.summary, 400), wins: nList(p.wins, 3), fixes: nList(p.fixes, 3),
      next_meal: nStr(p.next_meal, 300), weight_note: nStr(p.weight_note, 240),
    }, model: out.model }), { headers: jsonHeaders(request) });
  } catch (err) {
    console.error('Nutrition coach error:', err);
    return new Response(JSON.stringify({ error: 'Something went wrong.', code: 'server' }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────
// SERVICE BOOKING — Main site booking form
// Sends email to info@swrvonthego.pro via Resend
// Also sends a confirmation to the client
// ─────────────────────────────────────────────────────────
async function handleBooking(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }

  // Declared outside the try so a failure alert can still include whatever
  // the customer submitted, even if something after parsing throws.
  let body = null;
  try {
    body = await request.json();
    const { service, serviceName, servicePrice, kickoffDate, kickoffTime,
            deliveryDate, name, email, phone, message, payMethod,
            assetLink, uploadedFileNames, referralCode, fileAttachments } = body;

    if (!serviceName || !name || !email) {
      return new Response(JSON.stringify({ error: 'serviceName, name, email required' }), { status: 400, headers: jsonHeaders(request) });
    }

    // Capture the customer's email to the mailing list (never blocks booking).
    await captureEmail(env, { email, name, source: 'booking' });

    // Save the full inquiry as the system of record — see saveBooking's
    // comment for why this can't be skipped now that Zion-style bookings
    // redirect straight to a Stripe Payment Link with no webhook.
    try {
      await saveBooking(env, {
        source: 'service', firstName: name, email, phone,
        eventType: serviceName, eventDate: kickoffDate, details: message,
        servicePrice, referralCode,
      });
    } catch (err) {
      console.error('Failed to save service booking:', err);
      await notifyOwnerOfFailure(env, { source: 'Service booking record (D1 save)', body, err });
    }

    const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
    const notifyTo = env.NOTIFY_EMAIL || 'info@swrvonthego.pro';
    const safe = (x) => String(x ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

    const PAY_LABELS = {
      stripe: '💳 Stripe — client redirected to pay the $100 deposit',
    };
    const payLabel = PAY_LABELS[payMethod] || '📋 Payment to be arranged';

    // ── Email to SWRV team ──
    const teamHtml = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <div style="border-bottom:2px solid #c8a84b;padding-bottom:16px;margin-bottom:24px;">
          <h2 style="color:#c8a84b;margin:0;font-size:22px;">🔥 NEW SERVICE BOOKING</h2>
          <p style="margin:6px 0 0;font-size:12px;color:#8a8070;">SWRV On The Go · swrvonthego.pro</p>
        </div>
        ${[
          ['Service', `<strong style="color:#e8c96a">${safe(serviceName)}</strong>`],
          ['Price', `<strong style="color:#c8a84b">${safe(servicePrice)}</strong>`],
          ['Payment', payLabel],
          ['Kickoff', kickoffDate && kickoffTime ? `${safe(kickoffDate)} at ${safe(kickoffTime)} CST` : 'TBD'],
          ['Delivery', deliveryDate || 'TBD'],
          ['', ''],
          ['Client', `<strong>${safe(name)}</strong>`],
          ['Email', `<a href="mailto:${safe(email)}" style="color:#c8a84b">${safe(email)}</a>`],
          ['Phone', phone || 'Not provided'],
        ].map(([label, val]) => label ? `
          <div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
            <div style="width:120px;color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em">${label}</div>
            <div style="flex:1">${val}</div>
          </div>` : '<div style="height:8px"></div>').join('')}
        ${(uploadedFileNames || assetLink) ? `
          <div style="margin-top:16px;padding:12px 16px;background:#1a1610;border-left:3px solid #c8a84b;border-radius:4px;">
            <div style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px">Project Assets</div>
            ${uploadedFileNames ? `<p style="font-size:13px;color:#ede8dc;margin:0 0 4px">Files: ${safe(uploadedFileNames)}</p>` : ''}
            ${assetLink ? `<p style="font-size:13px;color:#ede8dc;margin:0">Link: <a href="${safe(assetLink)}" style="color:#c8a84b">${safe(assetLink)}</a></p>` : ''}
          </div>
        ` : ''}
        ${referralCode ? `
          <div style="display:flex;padding:8px 0;border-bottom:1px solid #1c1810;font-size:14px;">
            <div style="width:120px;color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em">Referred By</div>
            <div style="flex:1;color:#c8a84b;font-weight:700;">${safe(referralCode)}</div>
          </div>` : ''}
        ${message ? `<div style="margin-top:20px"><div style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px">Project Details</div><div style="background:#110e07;border-left:3px solid #c8a84b;padding:14px;border-radius:4px;font-size:14px;line-height:1.6;white-space:pre-wrap">${safe(message)}</div></div>` : ''}
        <p style="margin-top:28px;font-size:11px;color:#8a8070;text-align:center;text-transform:uppercase;letter-spacing:.1em">Submitted via swrvonthego.pro booking</p>
      </div>`;

    // ── Confirmation email to client ──
    const clientHtml = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:600px;margin:auto;padding:32px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <img src="https://res.cloudinary.com/dzqxce5hv/image/upload/v1772222265/Swerve_Badge_eow6m0.png" alt="SWRV" style="width:56px;height:56px;border-radius:50%;margin-bottom:24px" />
        <h1 style="color:#c8a84b;font-size:24px;margin:0 0 8px">Booking Confirmed ✓</h1>
        <p style="color:#8a8070;font-size:14px;margin:0 0 28px">We received your booking, ${safe(name)}. SWRV On The Go will confirm within 24 hours.</p>
        <div style="background:#110e07;border:1px solid rgba(200,168,75,.2);border-radius:8px;padding:20px;margin-bottom:24px">
          <p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Your Service</p>
          <p style="color:#e8c96a;font-size:18px;font-weight:700;margin:0 0 12px">${safe(serviceName)}</p>
          <p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Price</p>
          <p style="color:#c8a84b;font-size:16px;font-weight:700;margin:0 0 12px">${safe(servicePrice)}</p>
          ${kickoffDate ? `<p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Kickoff</p><p style="color:#ede8dc;font-size:14px;margin:0 0 12px">${safe(kickoffDate)} at ${safe(kickoffTime || '')} CST</p>` : ''}
          ${deliveryDate ? `<p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 4px">Estimated Delivery</p><p style="color:#ede8dc;font-size:14px;margin:0">${safe(deliveryDate)}</p>` : ''}
        </div>
        <p style="font-size:14px;line-height:1.7;color:#8a8070">Questions? Reply to this email or reach us at <a href="mailto:info@swrvonthego.pro" style="color:#c8a84b">info@swrvonthego.pro</a></p>
        <p style="margin-top:28px;font-size:11px;color:#555;text-align:center;text-transform:uppercase;letter-spacing:.1em">SWRV On The Go · swrvonthego.pro</p>
      </div>`;

    const resendKey = await getResendKey(env);
    if (!resendKey) {
      // No email service — still return success so booking is tracked
      return new Response(JSON.stringify({ ok: true, note: 'Email service not configured — booking logged' }), { headers: jsonHeaders(request) });
    }

    // Build Resend attachments from base64 files (limit to first 3, max 10MB each)
    const attachments = (fileAttachments || [])
      .slice(0, 3)
      .map(f => ({ filename: f.name, content: f.data }));

    // Send to team
    const r1 = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: fromAddr, to: ownerInbox(env, notifyTo), reply_to: email,
        subject: `💰 New Booking (${servicePrice}): ${serviceName} — ${name}${referralCode ? ` (ref: ${referralCode})` : ''}`,
        html: teamHtml,
        attachments: attachments.length ? attachments : undefined }),
    });

    // Send confirmation to client
    const r2 = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: fromAddr, to: [email],
        subject: `Booking Confirmed: ${serviceName} — SWRV On The Go`, html: clientHtml }),
    });

    if (!r1.ok) {
      const errText = await r1.text();
      console.error('Resend team email failed:', errText);
      // The lead is already in email_captures either way — but the team
      // notification just failed, so send a separate alert through the
      // hardened multi-key path rather than leaving the owner unaware.
      await notifyOwnerOfFailure(env, { source: 'Service booking notification email', body, err: new Error(errText) });
      return new Response(JSON.stringify({ ok: true, emailSkipped: true }), { headers: jsonHeaders(request) });
    }

    return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });

  } catch (err) {
    console.error('Booking error:', err);
    await notifyOwnerOfFailure(env, { source: 'Service booking', body, err });
    return new Response(JSON.stringify({ error: 'Server error' }), { status: 500, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────────────────
// PROJECT INTAKE AI — Generates follow-up questions + project brief
// ─────────────────────────────────────────────────────────────────────
async function handleIntakeAI(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });

  try {
    const { mode, path, answers, name, email, phone, serviceName } = await request.json();

    if (!env.GROQ_API_KEY) {
      if (mode === 'brief') {
        const brief = formatBasicBrief({ path, answers, name, email, phone, serviceName });
        return new Response(JSON.stringify({ brief }), { headers: jsonHeaders(request) });
      }
      return new Response(JSON.stringify({ questions: [] }), { headers: jsonHeaders(request) });
    }

    if (mode === 'followup') {
      const answerSummary = Object.entries(answers || {})
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('\n');

      const prompt = `You are a creative project manager at SWRV On The Go, a full-service creative agency (music, video, brand, web). A client is filling out a ${path} project intake form. Here is what they have told you so far:\n\n${answerSummary}\n\nGenerate 2-3 smart follow-up questions that SWRV genuinely needs answered to scope and deliver this project properly. These should not repeat anything already asked. They should be specific to THIS client's situation based on their answers — not generic. Ask things that would change how the project is approached or priced. Return ONLY a JSON array of question strings, nothing else. Example: ["Question 1?","Question 2?"]`;

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          max_tokens: 400,
          temperature: 0.6,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      const data = await res.json();
      const text = data.choices?.[0]?.message?.content || '[]';
      let questions = [];
      try {
        const clean = text.replace(/```json|```/g, '').trim();
        questions = JSON.parse(clean);
      } catch { questions = []; }
      return new Response(JSON.stringify({ questions }), { headers: jsonHeaders(request) });
    }

    if (mode === 'brief') {
      const answerSummary = Object.entries(answers || {})
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .filter(([, v]) => v && String(v).trim())
        .join('\n');

      const prompt = `You are writing a project brief for SWRV On The Go, a creative agency. The client ${name} (${email}${phone ? ', ' + phone : ''}) has submitted a ${path} intake form.\n\nTheir answers:\n${answerSummary}\n\nWrite a professional, clear, and specific project brief in plain text (no markdown). Structure it as:\n\nPROJECT BRIEF — ${(path || 'Project').toUpperCase()}${serviceName ? ' / ' + serviceName.toUpperCase() : ''}\n${new Date().toLocaleDateString('en-US', {year:'numeric',month:'long',day:'numeric'})}\n\nCLIENT\n[name, email, phone]\n\nPROJECT OVERVIEW\n[2-3 sentences synthesizing what this client needs and why — drawn from their answers]\n\nKEY REQUIREMENTS\n[Bullet list of the most important requirements drawn from their answers]\n\nTIMELINE\n[their stated timeline or TBD]\n\nSCOPE NOTES\n[1-2 sentences about anything unusual, urgent, or important to flag for the SWRV team]\n\nNEXT STEPS\nSWRV will review this brief and follow up within 24 hours with a project proposal and quote.\n\nReturn only the brief text, nothing else.`;

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          max_tokens: 800,
          temperature: 0.4,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      const data = await res.json();
      const brief = data.choices?.[0]?.message?.content || formatBasicBrief({ path, answers, name, email, phone, serviceName });
      return new Response(JSON.stringify({ brief }), { headers: jsonHeaders(request) });
    }

    return new Response(JSON.stringify({ error: 'Unknown mode' }), { status: 400, headers: jsonHeaders(request) });

  } catch (err) {
    console.error('Intake AI error:', err);
    return new Response(JSON.stringify({ questions: [], brief: 'Brief generation failed. Your answers have been recorded.' }), { headers: jsonHeaders(request) });
  }
}

function formatBasicBrief({ path, answers, name, email, phone, serviceName }) {
  const lines = [
    `PROJECT BRIEF — ${(path || 'Project').toUpperCase()}${serviceName ? ' / ' + serviceName.toUpperCase() : ''}`,
    new Date().toLocaleDateString('en-US', {year:'numeric',month:'long',day:'numeric'}),
    '',
    'CLIENT',
    `Name: ${name}`,
    `Email: ${email}`,
    phone ? `Phone: ${phone}` : '',
    '',
    'PROJECT DETAILS',
    ...Object.entries(answers || {})
      .filter(([,v]) => v && String(v).trim())
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`),
    '',
    'NEXT STEPS',
    'SWRV will review this brief and follow up within 24 hours.',
  ].filter(l => l !== null);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────
// INTAKE SUBMIT — Emails brief to SWRV + confirmation to client
// ─────────────────────────────────────────────────────────────────────
async function handleIntakeSubmit(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: getCorsHeaders(request) });

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers: jsonHeaders(request) });
  }

  let body = null;
  try {
    // An empty or non-JSON body is junk traffic, not a lead: answer 400 quietly (no owner alert).
    body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return new Response(JSON.stringify({ ok: false, error: 'Empty request.' }), { status: 400, headers: jsonHeaders(request) });
    }
    const { path, pathLabel, answers, name, email, phone, brief, serviceName } = body;
    if (!String(name || '').trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) {
      return new Response(JSON.stringify({ ok: false, error: 'Name and a valid email are required.' }), { status: 400, headers: jsonHeaders(request) });
    }
    // Capture the lead's email to the mailing list (never blocks intake).
    await captureEmail(env, { email, name, source: `intake:${path || 'project'}` });
    const fromAddr = env.EMAIL_FROM || 'SWRV <hello@swrvonthego.pro>';
    const notifyTo = env.NOTIFY_EMAIL || 'info@swrvonthego.pro';
    const safe = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

    const briefHtml = (brief || '').split('\n').map(l => `<p style="margin:4px 0;font-size:13px;color:#ede8dc;">${safe(l) || '&nbsp;'}</p>`).join('');

    const teamHtml = `
      <div style="font-family:system-ui,sans-serif;max-width:680px;margin:auto;padding:24px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <h2 style="color:#c8a84b;margin:0 0 4px">📋 New Project Intake</h2>
        <p style="color:#8a8070;font-size:12px;margin:0 0 24px">${safe(pathLabel || path)} · swrvonthego.pro</p>
        <div style="margin-bottom:20px">
          <p style="color:#8a8070;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0 0 8px">Client</p>
          <p style="margin:2px 0"><strong>${safe(name)}</strong> · <a href="mailto:${safe(email)}" style="color:#c8a84b">${safe(email)}</a>${phone ? ` · ${safe(phone)}` : ''}</p>
        </div>
        <div style="background:#110e07;border:1px solid rgba(200,168,75,.15);border-radius:6px;padding:20px;font-family:monospace;">
          ${briefHtml}
        </div>
        <p style="margin-top:20px;font-size:11px;color:#555;text-align:center">Submitted via swrvonthego.pro Project Intake</p>
      </div>`;

    const clientHtml = `
      <div style="font-family:system-ui,sans-serif;max-width:600px;margin:auto;padding:32px;background:#0a0804;color:#ede8dc;border-radius:8px;">
        <h1 style="color:#c8a84b;font-size:22px;margin:0 0 6px">Brief Received ✓</h1>
        <p style="color:#8a8070;margin:0 0 24px">Thanks ${safe(name)} — SWRV has everything they need. Expect a response within 24 hours.</p>
        <div style="background:#110e07;border:1px solid rgba(200,168,75,.15);border-radius:6px;padding:20px;font-family:monospace;">
          ${briefHtml}
        </div>
        <p style="margin-top:20px;font-size:12px;color:#8a8070">Questions? <a href="mailto:info@swrvonthego.pro" style="color:#c8a84b">info@swrvonthego.pro</a></p>
      </div>`;

    // The team email is the lead. If it doesn't go out, the visitor must be
    // told (the page then shows the email fallback) instead of a fake success.
    const team = await resendPost(env, {
      from: fromAddr, to: ownerInbox(env, notifyTo), reply_to: email,
      subject: `📋 New Project Intake: ${pathLabel || path} — ${name}`, html: teamHtml,
    });
    if (!team.res || !team.res.ok) {
      throw new Error(`Team email not sent (${team.res ? team.res.status : 'no email key configured'}): ${team.data && team.data.message ? team.data.message : 'unknown'}`);
    }
    // Client copy is best effort and never blocks the lead.
    try {
      await resendPost(env, {
        from: fromAddr, to: [email],
        subject: `Your ${pathLabel || path} Brief — SWRV On The Go`, html: clientHtml,
      });
    } catch (e) { console.error('Intake client copy failed:', e); }

    return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders(request) });
  } catch (err) {
    console.error('Intake submit error:', err);
    // The client still sees success here (see comment below), so the
    // owner alert is the ONLY way this failure surfaces to anyone.
    await notifyOwnerOfFailure(env, { source: 'Project intake submission', body, err });
    return new Response(JSON.stringify({ ok: false, error: 'We could not send your brief. Please email info@swrvonthego.pro.' }), { status: 502, headers: jsonHeaders(request) });
  }
}

// ─────────────────────────────────────────────────────────────────────
// REFERRAL REPORT — GET /api/referral-report?secret=YOUR_SECRET
// Shows all referral credits. Swerve uses this to know who to pay.
// ─────────────────────────────────────────────────────────────────────
async function handleReferralReport(request, env) {
  const url = new URL(request.url);
  const secret = url.searchParams.get('secret');
  // Simple secret check — set REFERRAL_SECRET env var in Cloudflare
  if (!env.REFERRAL_SECRET || secret !== env.REFERRAL_SECRET) {
    return new Response('Forbidden', { status: 403, headers: SECURITY_HEADERS });
  }
  // Referrals are tracked via booking emails (the referralCode field).
  // This endpoint returns a summary from KV if available.
  if (!env.PROGRESS) {
    return new Response(JSON.stringify({
      message: 'KV not configured. Referrals are tracked in booking emails — search info@swrvonthego.pro for "ref:" to see attributed bookings.',
      tip: 'To activate KV tracking, bind a KV namespace to the PROGRESS binding in your Cloudflare Worker settings.'
    }), { headers: jsonHeaders(request) });
  }
  const raw = await env.PROGRESS.get('referrals:all') || '[]';
  return new Response(raw, { headers: jsonHeaders(request) });
}

// ─────────────────────────────────────────────────────────────────────
// UPLOAD — POST /api/upload
// Accepts multipart/form-data with a `file` field.
// Stores in R2 bucket under `uploads/{folder}/{timestamp}-{filename}`.
// Protected by UPLOAD_TOKEN secret — pass as Authorization: Bearer <token>
//   or ?token=<token> query param.
// Returns: { ok: true, url: "https://cdn.swrvonthego.pro/uploads/..." }
//
// Required Cloudflare setup:
//   1. Create R2 bucket "swrv-uploads" in Cloudflare dashboard
//   2. Add R2 binding in wrangler.jsonc:
//      "r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "swrv-uploads" }]
//   3. Set secret: wrangler secret put UPLOAD_TOKEN
//   4. (Optional) Set CDN_BASE var to your R2 public URL or custom domain
// ─────────────────────────────────────────────────────────────────────
async function handleUpload(request, env) {
  const corsH = getCorsHeaders(request);

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsH });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }

  // Auth check
  const authHeader = request.headers.get('Authorization') || '';
  const urlToken   = new URL(request.url).searchParams.get('token') || '';
  const token      = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : urlToken;

  if (!env.UPLOAD_TOKEN || token !== env.UPLOAD_TOKEN) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }

  // R2 binding check
  if (!env.UPLOADS) {
    return new Response(JSON.stringify({
      error: 'R2 bucket not configured',
      setup: 'Add r2_buckets binding "UPLOADS" pointing to bucket "swrv-uploads" in wrangler.jsonc'
    }), { status: 503, headers: { ...corsH, 'Content-Type': 'application/json' } });
  }

  try {
    const formData = await request.formData();
    const file     = formData.get('file');
    const folder   = formData.get('folder') || 'general'; // e.g. 'clients', 'deliverables', 'assets'

    if (!file || typeof file === 'string') {
      return new Response(JSON.stringify({ error: 'No file provided' }), {
        status: 400, headers: { ...corsH, 'Content-Type': 'application/json' },
      });
    }

    // Sanitize filename
    const safeName  = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const timestamp = Date.now();
    const key       = `uploads/${folder}/${timestamp}-${safeName}`;

    // Upload to R2
    await env.UPLOADS.put(key, file.stream(), {
      httpMetadata: {
        contentType: file.type || 'application/octet-stream',
        cacheControl: 'public, max-age=31536000',
      },
      customMetadata: {
        originalName: file.name,
        uploadedAt:   new Date().toISOString(),
        folder,
      },
    });

    // Build public URL
    const cdnBase = env.CDN_BASE || `https://pub-swrv.r2.dev`; // update after enabling R2 public access
    const url     = `${cdnBase}/${key}`;

    return new Response(JSON.stringify({ ok: true, url, key }), {
      headers: { ...corsH, 'Content-Type': 'application/json' },
    });

  } catch (err) {
    console.error('Upload error:', err);
    return new Response(JSON.stringify({ error: 'Upload failed', detail: err.message }), {
      status: 500, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }
}

// ─────────────────────────────────────────────────────────────────────
// SAVE VISION — POST /api/save-vision
// Called from the main site after a user completes their Roadmap.
// Requires a valid Supabase JWT in Authorization: Bearer <jwt>
// Body: { title, quickAnswers, roadmapAnswers, route, coordinates }
// Upserts into the portal's `visions` table via Supabase REST API.
// ─────────────────────────────────────────────────────────────────────
async function handleSaveVision(request, env) {
  const corsH = getCorsHeaders(request);

  if (request.method === 'OPTIONS') return new Response(null, { headers: corsH });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }

  // Extract Supabase JWT — user must be logged into the portal
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'Missing auth token' }), {
      status: 401, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }
  const jwt = authHeader.slice(7);

  // Supabase project config. The anon key is publishable (it ships in
  // client code by design), but there's no reason to hardcode it in the
  // Worker — read it from the environment so this file stays key-free.
  const SUPABASE_URL  = env.SUPABASE_URL || 'https://jbnwpgvzyykqyqagzcjt.supabase.co';
  const SUPABASE_ANON = env.SUPABASE_ANON_KEY;
  if (!SUPABASE_ANON) {
    // Portal sync is an optional enhancement — degrade quietly rather
    // than failing the caller's request.
    return new Response(JSON.stringify({ status: 'skipped', reason: 'SUPABASE_ANON_KEY not configured' }),
      { headers: jsonHeaders(request) });
  }

  try {
    const { title, quickAnswers, roadmapAnswers, route, coordinates } = await request.json();

    // Get the user's ID from Supabase using their JWT
    const userResp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'apikey': SUPABASE_ANON,
      },
    });

    if (!userResp.ok) {
      return new Response(JSON.stringify({ error: 'Invalid or expired session' }), {
        status: 401, headers: { ...corsH, 'Content-Type': 'application/json' },
      });
    }

    const { id: userId } = await userResp.json();

    // Insert vision into portal DB
    const visionResp = await fetch(`${SUPABASE_URL}/rest/v1/visions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'apikey': SUPABASE_ANON,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
      },
      body: JSON.stringify({
        user_id:         userId,
        title:           title || 'My Vision',
        status:          route ? 'complete' : 'draft',
        quick_answers:   quickAnswers   || null,
        roadmap_answers: roadmapAnswers || null,
        route:           route          || null,
        coordinates:     coordinates    || null,
        completed_at:    route ? new Date().toISOString() : null,
      }),
    });

    if (!visionResp.ok) {
      const err = await visionResp.text();
      throw new Error(err);
    }

    const [vision] = await visionResp.json();

    return new Response(JSON.stringify({ ok: true, visionId: vision.id }), {
      headers: { ...corsH, 'Content-Type': 'application/json' },
    });

  } catch (err) {
    console.error('Save vision error:', err);
    return new Response(JSON.stringify({ error: 'Failed to save vision', detail: err.message }), {
      status: 500, headers: { ...corsH, 'Content-Type': 'application/json' },
    });
  }
}

// Static assets. HTML is the one thing that must never be replayed from a
// cache: it names the hashed bundle, so a stale copy pins the whole site to
// an old build (Safari does this even with max-age=0). Hashed assets are
// immutable, so only the document is forced to revalidate.
async function serveAssets(request, env) {
  const res = await env.ASSETS.fetch(request);
  const type = res.headers.get('content-type') || '';
  if (!type.includes('text/html')) return res;
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  headers.set('Pragma', 'no-cache');
  headers.delete('ETag');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
