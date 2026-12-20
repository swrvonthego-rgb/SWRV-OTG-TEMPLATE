# Connections (names only, no secrets)

| Service | What for | Where it is configured |
|---|---|---|
| GitHub | Source of truth. Repo `swrvonthego-rgb/SWRV-OTG-TEMPLATE` (public today, make private). | github.com |
| GitHub Actions | Builds and deploys on push. Workflows: `deploy-main.yml`, `deploy-iu76-proposal.yml`, `generate-narration.yml` (manual). | `.github/workflows/` |
| Cloudflare Workers | Worker name `swrv-otg-template`. Serves site and `/api/*`. Crons `0 14 * * *` and `17 * * * *`. | Cloudflare dashboard, `wrangler.jsonc` |
| Cloudflare D1 | Database `swrv-email-list`, binding `EMAIL_DB`. Orders, bookings, emails, deliveries, reviews, stored config. | `wrangler.jsonc`, `schema.sql` |
| Cloudflare R2 | Bucket `swrv-uploads`, binding `UPLOADS`. Client uploads and media. | `wrangler.jsonc` |
| Cloudflare KV | Optional binding `PROGRESS` for Roadmap saves and referral report. | Cloudflare dashboard |
| Stripe | Checkout sessions, invoices, webhooks, promo codes. Live and test mode are separate. Test code `TEST100` exists in test mode only. | Stripe dashboard, worker secrets |
| Resend | All transactional email. Sender `SWRV <hello@swrvonthego.pro>`. Domain must stay verified. | Resend dashboard, worker secret |
| Groq | AI for Roadmap, intake brief and chat. | worker secret `GROQ_API_KEY` |
| Supabase | Used only by the `portal/` app and one old localStorage check in the Roadmap. To be replaced. | portal env |
| Square and Cash App | Support link and quote payment link. | `site.config.ts` |
| Printful | Merch shop link `swrv.printful.me`. | link only |
| Sibling sites | `bible.swrvonthego.pro`, TrainBYOB.me, `spa-patrol.swrvonthego.workers.dev`, `the-birdsong-method.pages.dev`. | their own repos and workers |
| Inboxes | `info@swrvonthego.pro` receives intake, booking and failure alerts. `hello@swrvonthego.pro` sends. | email host |

Other Cloudflare workers on the account: `swrv-calendar-api`, `spa-patrol`,
`swrv-calendar`, `swrv-on-bs-bible`, `the-roadmap-web-app`, `byob-site-modular`.
