# Backlog, blind spots and the top 1% plan

Order matters. Do P0 first. Each item: ship on a branch, test, then deploy.

## P0 Money and trust (people are paying)

1. Trace the "can't sign up" reports. No customer message yet. Check Stripe
   abandoned checkouts, Resend delivery logs and Cloudflare Worker logs, and get
   one real email from the owner. The Dec 19, 20, 22 and 23 intake alerts were
   empty POST bodies from our own testing and probes, not real customers.
2. Test full checkout end to end with a live 100% off promo code. DONE on the live
   site for Brand Plan Consultation (date, details, signature, Stripe checkout,
   promo code, order complete, booking email). Ask the owner for the live test
   promo code; it is not in this repo on purpose.
3. ~~Fix the Zion booking page deposit link.~~ DONE and LIVE in `d7ff119` (PR #6,
   Dec 23). `depositUrl` is `/api/deposit`, which mints a Stripe Checkout session
   at `PAYMENT_CONFIG.stripe.depositAmount` ($100). The Zion page POSTs its booker
   email, name and event date, shows the amount from config, and shows a clear
   fallback if checkout cannot open. Verified live: `/api/deposit` returns 302 to
   the $100 Stripe Checkout. A real paid deposit is still untested.
4. Delete test records: the "AUDIT TEST ignore" bookings for Dec 21 and Dec 31,
   test intake and booked emails, a $0 test order and test customer in Stripe.
5. Add uptime and failure alerts: a monitor on `/api/health`, and a daily summary of
   failed sends. Today a failure only shows up if the owner reads the alert email.

## P0 Security blind spots

6. The GitHub repo `SWRV-OTG-TEMPLATE` is PUBLIC. It holds pricing logic, admin
   routes, the D1 database id and a Supabase anon key (in `portal/src/lib/supabase.ts`
   and `public/iu76-proposal.html`). Make the repo private. Rotate anything that is
   not a true anon key. Never commit another key.
7. `/admin` is linked in the public footer. Remove the link, confirm login has rate
   limiting and a lockout, and add a second factor if possible.
8. Verify the Stripe webhook signature check is on and `STRIPE_WEBHOOK_SECRET` is set.
   CHECKED Dec 23: code checks the signature (HMAC-SHA256, 5-minute tolerance)
   and rejects unsigned or bad-signature POSTs with 400 "Invalid signature". A
   missing secret returns 503, and the live endpoint returns 400, so the secret
   is set. Still needs the owner in the Stripe dashboard: confirm the endpoint is
   `https://swrvonthego.pro/api/stripe-webhook` and subscribes to
   `checkout.session.completed` (plus `invoice.paid` and
   `customer.subscription.deleted`).
9. Confirm file uploads (`/api/upload`) enforce type and size limits and require the
   upload token.

## P1 Cleanup and consistency

10. ~~One production branch.~~ DONE Dec 23: `main` is the only production branch
    and live commit. `claude/deploy-cloudflare-pages-xirf0j` is set to the same
    commit (`d7ff119` on `main`, `02c1b05` on the second branch, same tree) and
    must not drift. A push to either branch deploys, so base
    all work on `origin/main` and merge `origin/main` in before any push.
11. ~~Legal name leftovers: `modules/roadmap/config.ts` (`founderTitle`) and the
    header comment in `public/robots.txt`.~~ DONE in 52e60da (replaced with SWRV
    BIRDSONG).
12. `README.md` is the AI Studio boilerplate and mentions a Gemini key. Rewrite it from
    these handoff files. Add smoke tests in CI for `/api/intake-submit` and
    `/api/checkout`.
13. Replace Supabase in `portal/` with Cloudflare (D1 plus Worker auth). Remove the
    hardcoded URL and key fallback.
14. Merge `site.config.ts` duplicate pricing text and the `docs/` price menu so there is
    one source of truth.
14a. `/api/booked-dates` only blocks event orders by design. Add consultations only
    if the owner wants that.

## P2 Premium, top 1% website

15. Performance: one 765 KB JavaScript bundle. Split by route (dynamic import), lazy
    load the 3D landing and Roadmap, compress and size every image (WebP/AVIF), target
    Lighthouse 95+ on mobile.
16. Accessibility: keyboard focus states, contrast on gold text, form labels and error
    announcements, reduced motion option, alt text.
17. SEO and sharing: per page titles and descriptions, Open Graph images, structured
    data for services and prices, sitemap, canonical URLs.
18. Conversion: one clear path per visitor type (book, quote, Roadmap). Show the exact
    price and what happens next above every pay button. Add a visible "email us" option
    next to every form.
19. Trust: real reviews feed, delivery times, refund and revision terms, a clear
    confirmation page and receipt email after payment.
20. Analytics and funnels: privacy friendly analytics, track step by step drop off in
    booking and intake. This is how the "can't sign up" problem gets seen early.
21. Tests: smoke tests for `/api/checkout`, `/api/intake-submit`, `/api/booking` and the
    quote page totals, run in CI before deploy. Add a preview deploy for every branch.
22. Design system: lock tokens (colors, type scale, spacing, motion) in one theme file,
    one button, one input, one modal. Remove one off styles.
23. Mobile first pass on every route, including the checkout modal and the chat widget.
24. Content: retire stale services, keep `ACTIVE_SERVICE_IDS` honest, and keep every
    price shown equal to what Stripe charges.

## Ideas the owner raised

- A "Rescue My App" package and client intake form.
- A client quote template for non music work (workshops, speaking, consulting).
- Roadmap sign in and saved results, built on Cloudflare not Supabase.
