# Secrets and bindings checklist (NAMES ONLY)

Never write a value into this repo, a doc or a chat. The owner enters each value
himself in the service dashboard. Cloudflare path: Workers and Pages, then
`swrv-otg-template`, Settings, Variables and Secrets.

## Worker secrets (set as encrypted secrets)

- `STRIPE_SECRET_KEY`: checkout and invoices. Confirm it is the LIVE key.
- `STRIPE_WEBHOOK_SECRET`: webhook signature check.
- `RESEND_API_KEY`: email. Key and verified domain must match.
- `GROQ_API_KEY`: AI features.
- `UPLOAD_TOKEN`: protects `/api/upload`.
- `REFERRAL_SECRET`: protects the referral report.
- `CALENDAR_FEED_KEY`: protects the calendar feed.
- `ROADMAP_SECRET`: Roadmap unlock links.
- `NOTIFY_EMAIL_EXTRA`: optional extra alert recipients.

## Plain variables

- `EMAIL_FROM`, `CDN_BASE` (already in `wrangler.jsonc`).
- `NOTIFY_EMAIL`, `ZION_NOTIFY_EMAIL`: where alerts go (default info@swrvonthego.pro).
- `ROADMAP_OPEN`, `GROQ_BASE_URL`, `NUTRITION_TEXT_MODEL`, `MEAL_VISION_MODEL`:
  optional behavior switches.
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`: only for the old portal. Remove with Supabase.

## Bindings (in `wrangler.jsonc`)

- `EMAIL_DB` (D1), `UPLOADS` (R2), `ASSETS` (static files), `PROGRESS` (KV, optional).

## GitHub

- Repo secrets for deploy (Cloudflare API token and account id) live in GitHub,
  Settings, Secrets and variables, Actions. Names: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## How a key gets rotated

1. Create the new key in the service dashboard.
2. Owner pastes it into the Cloudflare secret (or the admin settings page for Stripe).
3. Test one real action. 4. Delete the old key.
