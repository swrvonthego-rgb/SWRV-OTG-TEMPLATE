# AGENTS

Project: swrvonthego.pro, the SWRV On The Go website, booking, checkout and client
platform. Owner: Swerve (Zion SWRV Birdsong). This file is read first by Freebuff
and Codebuff. Read `handoff/` for the full picture before big changes.

## Read these first

- `handoff/STATUS.md`: what is live, what was fixed, what is broken or unverified.
- `handoff/MODULES.md`: how the site is split into modules and where each lives.
- `handoff/BACKLOG.md`: everything still to do, blind spots, and the top 1% plan.
- `handoff/CONNECTIONS.md`: every service this site talks to (names only, no secrets).
- `handoff/ENV_CHECKLIST.md`: every secret and binding by NAME, and where it is set.

## Stack

React 19 + TypeScript + Vite + Tailwind. One Cloudflare Worker (`src/worker.js`)
serves the built site (`dist/`) and every `/api/*` route. Data: Cloudflare D1
(`EMAIL_DB`), R2 (`UPLOADS`), optional KV (`PROGRESS`). Payments: Stripe. Email:
Resend. AI: Groq. Deploy: GitHub Actions runs `wrangler deploy` (no wrangler
credentials exist in the workspace, so never try to deploy from here).

## Owner rules (always follow)

1. Never touch the original. Do work on a branch or a copy. Keep a rollback sha.
2. Never put the owner's legal name on any public asset. Use "SWRV BIRDSONG" or
   "Zion SWRV Birdsong". Known leftovers are listed in `handoff/BACKLOG.md`.
3. No secrets in code, docs, commits or chat. Names only. The owner enters keys
   and passwords himself in each service's own dashboard.
4. Prefer the owner's own stack: GitHub plus Cloudflare. Replace Supabase with
   Cloudflare (D1, Workers) when something needs auth or storage.
5. Never silently succeed. If an email, payment or save fails, show the visitor a
   clear fallback (info@swrvonthego.pro) and alert the owner.
6. Money rules: amounts come from `site.config.ts` and the worker, never from the
   browser. Show the exact amount the customer will be charged.
7. Test with a branch first. Pushing to `main` or to
   `claude/deploy-cloudflare-pages-xirf0j` deploys to production within minutes.
8. Never send email or messages on the owner's behalf without his approval.
9. Style: premium, sleek, Apple friendly, simple enough for anyone. Gold on black
   is the brand (`#c8a84b`). Keep every theme and layout choice config driven.

## Working style for answers to the owner

Short and direct. No filler. Say what changed, what to check, and what he must do.
Give solutions, not lectures. Ask only when a wrong guess is expensive.

## Production line

Production deploys from GitHub Actions workflow `deploy-main.yml` on pushes to
`main` and to `claude/deploy-cloudflare-pages-xirf0j`. As of Dec 20 2026 the live
site is the second branch at commit `0b559cb`. The previous live commit for
rollback is `c57f133`. Consolidating to ONE production branch is in the backlog.

---

## "Clients on the Go" — the client quote template

When Zion says **"Clients on the Go"** (or "the clients template", "a client
quote"), he means this quote system — not a new project, not a new repo.

- `quotes.ts` — **one entry per client**, keyed by the slug in their link:
  artist, project, quote number, date, format, `minSongs`, `courtesyPct`, and
  the vision notes (`lede` + `points`, with `**bold**` and `*italic*`).
- `pages/QuotePage.tsx` — the template that renders any entry at
  `/quote/<slug>`. All money comes from `quoteMusicOrder()` in `site.config.ts`;
  no price is ever typed into the page or the entry.
- `pages/quote-page.css` — the quote's design system, matched to Book & Pay.

### Rules

- The order is **always half now, half on completion**. There is no pay-in-full
  path on a quote.
- Totals, bundle %, per-song price, the due-now amount, the Cash App link and
  the add-a-song ladder are computed. To change a number, change the deal
  (`minSongs`, `courtesyPct`) or `site.config.ts` — never the markup.
- **Adding a client is one entry in `quotes.ts`.** Nothing else changes.
- **Never change an existing client's page when adding a new one.** Before
  deploying, load each existing quote and confirm its approved copy and totals
  still render. `deebeauxx` (DeeBeauxx / Living the Dream) is final.
- Deploy by committing and pushing to `main`; GitHub Actions runs
  `wrangler deploy`. There are no wrangler credentials in the workspace, so
  `npx wrangler deploy` will not work here.
- New client details usually arrive as a call transcript. Pull the project name,
  format, song count and their creative direction from it; write the vision
  notes in their language rather than generic copy. Ask if the transcript is
  thin on direction.

### Known limit

This template prices **music recording** (songs, bundle ladder, per-song). A
speaking engagement, workshop, consulting or design project does not fit it and
needs its own variant — do not force those into a song count.

---

## Work notes

Saved from Swerve's notes. Keep these with every change.

- Owner: Swerve, SWRV On The Go LLC.
- Site: always `www.swrvonthego.pro`.
- Public assets use the brand name **SWRV BIRDSONG**.
- Stack: GitHub plus Cloudflare Pages, Workers, D1, KV, R2, Better Auth, and the
  Workers AI free tier.
- No Supabase. Free tiers only. Nothing paid.
- Builds are modular.
- Style: Apple style. SF Pro, soft shadows, glass blur, rounded corners.
- Five themes: Cyberpunk, Earth, Street, Luxe, Sonic.
- Every site has built-in page translation.
- Never type passwords or keys.
