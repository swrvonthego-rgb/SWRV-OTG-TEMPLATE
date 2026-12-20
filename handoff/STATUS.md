# Status as of Dec 20 2026

## Live now

- Site: https://swrvonthego.pro, deployed from branch
  `claude/deploy-cloudflare-pages-xirf0j` at commit `0b559cb`.
- Rollback point: `c57f133` (intake fix only, older site design).
- That commit contains: the live site, all of `main` (including the quote system and
  the new checkout), the intake fix, and the rebuilt Visions page.

## Fixed and verified on the live site

- Intake: `/api/intake-submit` accepts POST only, rejects empty or invalid requests
  (400), sends the team email through Resend with key fallback, and tells the visitor
  the truth if the send fails (502 plus email fallback). Real test send worked.
- Intake: the old code told visitors "success" even when the email never sent. That
  is gone.
- Booking: the old About page booking form sent people to a fixed Stripe link that
  charged $50 while the page said $100. That form is gone. Checkout now runs through
  `/content` with `/api/checkout` (price comes from the catalog).
- Promo codes: Stripe Checkout sessions for deposits now allow promotion codes.
- Legal name removed from the footer, page copyright, console message and the chat
  and Roadmap AI prompts.

## Known problems and unverified

- The final step of checkout after the agreement signature was NOT tested end to end
  (signing and paying are the owner's actions).
- No live Stripe promo code exists. `TEST100` (coupon SWRVTESTER, 100% off, 5 uses)
  exists in Stripe TEST mode only and cannot work on the live site.
- Zion booking page deposit: the old fixed Stripe link is gone since `2e7e7ef`
  (`depositUrl` = `/api/deposit`, minted at `depositAmount` = $100). Branch
  `fix/zion-deposit-catalog-price` (not deployed) passes the booker email, name
  and event date into the checkout and removes the last hardcoded "$100" text.
- A test booking "AUDIT TEST ignore" for Dec 21 at 1:00 PM was created in admin and
  needs deleting, plus a test intake email in info@swrvonthego.pro.
- The "people can't sign up" reports are NOT explained yet. No source email has been
  traced. Ask the owner for one.
- Roadmap sign in and autosave branch (`claude/roadmap-autosave-review-9aynnc`) is
  NOT merged. It is an old fork that conflicts in 8 files and adds Supabase auth with
  a key in the code. Do not merge. Rebuild sign in on Cloudflare if wanted.

## Branches

- `main`: newest source of most features, also a deploy trigger.
- `claude/deploy-cloudflare-pages-xirf0j`: current production.
- `recovery/all-work`: same content as production, kept as the clean recovery line.
- `fix/intake-live`: the intake fix on the old live base.
- `handoff/freebuff`: this handoff. Not deployed.
- 13 other `claude/*` feature branches are already contained in `main`.
