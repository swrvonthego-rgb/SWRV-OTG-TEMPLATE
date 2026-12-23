# Status as of Dec 23 2026

## Live now

- Site: https://swrvonthego.pro.
- `main` is the only production branch. Live commit: `d7ff119`.
  `claude/deploy-cloudflare-pages-xirf0j` carries the same tree (`02c1b05`,
  the non-merge commit from the same PR).
- A push to either branch deploys through GitHub Actions. An earlier push to `main`
  wiped the intake fix because the two branches had drifted. Never let them drift.
  Base all work on `origin/main` and merge `origin/main` into your branch before
  any push.
- Rollback point: `c57f133` (intake fix only, older site design).

## Fixed and verified on the live site

- Checkout: Brand Plan Consultation booked end to end on the live site: date,
  details, signature, Stripe checkout, a 100 percent off promo code, order
  complete, booking email received.
- Intake: `/api/intake-submit` returns 405 on GET, a quiet 400 on empty or invalid
  body, and 200 on a valid body. The old code told visitors "success" even when
  the email never sent. That is gone. Alerts go to swrvonthego@gmail.com and the
  info@ Zoho inbox.
- On Dec 19, 20, 22 and 23 the intake failure alerts were empty POST bodies from
  our own testing and probes, not real customers.
- Fixed today (`52e60da`): products paid in full say "paid in full" on Stripe
  checkout, not "50% deposit"; the booking confirmed page no longer says
  "deposit"; the legal name is removed from `public/robots.txt` and
  `modules/roadmap/config.ts`.
- Fixed and live (`d7ff119`, PR #6): Zion booking deposit. The Zion booking page
  POSTs the booker email, name and event date to `/api/deposit`, which mints a
  Stripe Checkout session at `PAYMENT_CONFIG.stripe.depositAmount` ($100).
  Verified live: `GET https://swrvonthego.pro/api/deposit` returns 302 to the
  $100 Stripe Checkout. The page shows the amount from config and an email
  fallback (`info@swrvonthego.pro`) if checkout cannot open.
- Stripe webhook signature check (checked live Dec 23): unsigned or bad-signature
  POSTs to `/api/stripe-webhook` return 400 "Invalid signature"; a missing
  `STRIPE_WEBHOOK_SECRET` would return 503 "Webhook not configured". So the check
  is on and the secret is set. The webhook marks the booking confirmed when a
  `checkout.session.completed` event has `metadata.type = booking_deposit` and
  matches an open `hold` booking by email. Not verified from here: the Stripe
  dashboard endpoint must point at `https://swrvonthego.pro/api/stripe-webhook`
  and subscribe to `checkout.session.completed`.
- Legal name removed earlier from the footer, page copyright, console message and
  the chat and Roadmap AI prompts.
- Promo codes: Stripe Checkout sessions for deposits now allow promotion codes.

## Known problems and unverified

- The "people can't sign up" reports are NOT explained yet. No customer message
  has been traced. Check Stripe abandoned checkouts, Resend delivery logs and
  Cloudflare Worker logs; also ask the owner for one real customer email.
- The live test promo code is held by the owner and is not in this repo on
  purpose. Ask for it when a live promo test is needed. `TEST100` (coupon
  SWRVTESTER, 100% off, 5 uses) exists in Stripe TEST mode only and cannot work
  on the live site.
- `/api/booked-dates` only blocks event orders by design. Add consultations only
  if the owner wants that.
- Zion booking deposit is now deployed (`d7ff119`). A real paid deposit has
  not been tested on the live site; it needs the owner to pay or use a live
  promo code. The Stripe dashboard endpoint and event subscription still need
  the owner's check (see above).
- Stale copy only, no money effect: the Zion inquiry owner email still says
  "There's no payment webhook wired up yet", and the `saveBooking` comment says
  the same. The webhook is now wired. The owner alert for an unmatched deposit
  still says "$100 deposit paid" as fixed text.
- Test records need deleting: the "AUDIT TEST ignore" bookings for Dec 21 and
  Dec 31, test intake and booked emails, a $0 test order and test customer in
  Stripe, plus the test intake email in info@swrvonthego.pro.
- Roadmap sign in and autosave branch (`claude/roadmap-autosave-review-9aynnc`) is
  NOT merged. It is an old fork that conflicts in 8 files and adds Supabase auth
  with a key in the code. Do not merge. Rebuild sign in on Cloudflare if wanted.

## Branches

- `main`: the only production branch and deploy trigger. Base all work here.
- `claude/deploy-cloudflare-pages-xirf0j`: set to the same commit as `main`.
  Do not let it drift.
- `handoff/freebuff`: this handoff. Not deployed.
- `fix/zion-deposit-catalog-price`: Zion deposit fix. Merged to `main` as
  `d7ff119` and deployed.
- `docs/live-status-d7ff119`: this handoff update only. Docs changed, no code.
- `recovery/all-work`, `fix/intake-live`: older recovery and intake lines.
