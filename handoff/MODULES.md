# Modules

The site is one app with swappable modules. Each module owns its pages, config and
styles. Change a module without touching the others.

| Module | Where | What it does |
|---|---|---|
| Services and checkout | `modules/services-menu/`, `pages/CreativeServicesPage.tsx`, route `/content` | The catalog. "Book & Pay" opens `CheckoutModal.tsx`, which signs the agreement and calls `/api/checkout` (Stripe Checkout, 50% deposit or full pay). |
| Catalog and prices | `site.config.ts` | Single source of truth for services, prices, `checkoutEnabled`, `ACTIVE_SERVICE_IDS`, music order pricing. The worker reads the same file, so the browser can never set a price. |
| Intake | `components/ProjectIntake.tsx`, `intake.config.ts`, worker `/api/intake-ai` and `/api/intake-submit` | Questions by service path, AI brief, then team email plus client copy. |
| Roadmap | `modules/roadmap/`, route `/roadmap`, `/vision/:slug`, worker `/api/roadmap`, `/api/save-progress`, `/api/load-progress` | Vision test, AI blueprint, saved progress. |
| Quotes (Clients on the Go) | `quotes.ts`, `pages/QuotePage.tsx`, route `/quote/:slug` | One entry per client music quote. See rules in AGENTS.md. |
| Zion suite | `modules/zion/`, `pages/ZionSuitePage.tsx`, route `/zionswrvbirdsong`, worker `/api/zion-booking`, `/api/deposit` | Zion booking page. Deposit is minted by `/api/deposit` at `PAYMENT_CONFIG.stripe.depositAmount`. |
| Family | `pages/FamilyPage.tsx`, `modules/byob/`, `modules/birdsong/` | Sibling brands (BYOB, Birdsong, Bible). The Birdsong overlay includes the Straw Phonation & Falsetto lesson in `modules/birdsong/phonation/` (own config, copy, translations, CSS and student tracker). |
| Shop and About | `modules/shop/`, `pages/AboutShopContactPage.tsx`, route `/about` | Story, merch link, contact form (`ContactSchedule.tsx`). |
| Delivery and reviews | `pages/DeliveryPage.tsx`, `pages/ReviewPage.tsx`, routes `/delivered/:token`, `/review/:token` | Client receives finished work, approves, pays balance and tips, leaves a review. |
| Admin | `modules/admin/`, route `/admin`, worker `/api/admin/*` | Orders, bookings, submissions, deliveries, reviews, settings (Stripe key entry lives here). |
| Chat | worker `/api/chat` plus the chat widget | Guided chat that qualifies visitors, with typed replies. |
| Portal | `portal/` (separate Vite app) | Client portal and Visions page. Uses Supabase today. Move to Cloudflare. |
| Booking calendar | worker `/api/booked-dates`, `/api/booking`, `/api/calendar.ics` | Blocked dates and bookings feed. |
| Payments backend | worker `/api/checkout`, `/api/stripe-webhook`, `/api/deposit`, `/api/agreement` | Stripe sessions, webhook marks orders paid, signed agreements. Daily cron invoices event balances. |

## Rule for adding a module

New module gets its own folder under `modules/`, its own config file, its own route
in `App.tsx`, and its own worker handler. No cross imports between modules except
through `site.config.ts` and shared `components/`.
