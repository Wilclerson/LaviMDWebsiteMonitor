# Lavi MD Website Monitor

Production synthetic monitoring for the [lavimd.store](https://lavimd.store) WooCommerce store,
built with Playwright + TypeScript and deployed to [Checkly](https://checklyhq.com) as
Infrastructure as Code.

Four monitors run continuously against the live store: a checkout walk-through that never creates
an order, a payment-handoff check that does (and cleans up after itself), a visual regression
suite, and a Google Merchant Center landing-page audit.

---

## 1. Project structure

```
.
├── checkly.config.ts              # Checkly IaC: monitors, schedules, alerts, retries
├── playwright.config.ts           # One project per monitor; Checkly runs these by name
├── package.json
├── tsconfig.json
├── .eslintrc.json / .prettierrc.json
├── .env.example                   # Every variable, documented. Copy to .env
│
├── helpers/
│   ├── env.ts                     # Typed, validated configuration
│   ├── fixtures.ts                # Test harness: diagnostics + LCP observer + page objects
│   ├── diagnostics.ts             # Console / network / HTTP error collection
│   ├── page-health.ts             # WordPress fatals, Woo notices, WAF challenges, blank pages
│   ├── performance.ts             # TTFB, LCP, load time, response time + budgets
│   ├── overlays.ts                # Klaviyo / cookie / drawer dismissal
│   ├── text.ts                    # Money and product-title parsing
│   ├── structured-data.ts         # schema.org Product extraction (JSON-LD + microdata)
│   ├── visual.ts                  # Screenshot stabilisation, dynamic-region masks
│   ├── woocommerce.ts             # Safety-first REST client (finds and cancels our orders)
│   ├── journeys/
│   │   └── checkout-journey.ts    # Shared product → cart → checkout walk-through
│   └── pages/
│       ├── product-page.ts
│       ├── cart-page.ts
│       ├── checkout-page.ts
│       └── hosted-payment-page.ts
│
├── tests/
│   ├── checkout-health.spec.ts    # Monitor #1
│   ├── payment-handoff.spec.ts    # Monitor #2
│   ├── visual-health.spec.ts      # Monitor #3
│   ├── merchant-center.spec.ts    # Merchant Center Health
│   └── visual-health.spec.ts-snapshots/   # Committed baselines
│
└── .github/workflows/monitors.yml # Verify on PR, deploy to Checkly on main
```

### How the storefront actually works

The monitors were written against the real DOM, not against stock WooCommerce assumptions. Three
things about this store drive most of the design:

- **The buy box is custom.** Products render a bespoke tier-card UI (`button.lmd-tier`, `#lmdCta`)
  and the stock WooCommerce variation form is present but hidden. The two do **not** stay in sync:
  the tier UI posts its own variation id, so the hidden form's `variation_id` is unreliable. The
  monitors therefore verify the cart by **price**, which is what actually proves the shopper got
  the variation they were quoted.
- **The cart is a WooCommerce Blocks cart**, hydrated client-side. Row elements appear before their
  contents, so the helpers wait for a row carrying a _price_ rather than for a row to merely exist.
- **Checkout is FunnelKit** (`#wfacp_checkout_form`) with billing collapsed into shipping. Billing
  address fields only exist once the "use a different billing address" toggle is checked.

---

## 2. Environment variables

Copy `.env.example` to `.env` and fill it in. The same names are used by GitHub Actions and by
Checkly, so there is one vocabulary everywhere. **Nothing here is ever committed** — `.env` is
gitignored and the Checkly config reads secrets from the environment at deploy time.

### Required

| Variable                                                            | What it is                                                                                                                                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BASE_URL`                                                          | Store root, e.g. `https://lavimd.store`                                                                                                                           |
| `PRODUCT_URL`                                                       | The product the checkout monitors buy                                                                                                                             |
| `EXPECTED_PAYMENT_DOMAIN`                                           | Hostname the checkout must hand off to. **Monitor #2 fails if the browser lands anywhere else** — this is the guard against a hijacked or misconfigured redirect. |
| `TEST_EMAIL`                                                        | Synthetic customer's email; used to find monitoring orders for cleanup                                                                                            |
| `TEST_PHONE`, `TEST_ADDRESS`, `TEST_CITY`, `TEST_STATE`, `TEST_ZIP` | Synthetic shipping address                                                                                                                                        |
| `WC_API_URL`                                                        | e.g. `https://lavimd.store/wp-json/wc/v3`                                                                                                                         |
| `WC_CONSUMER_KEY` / `WC_CONSUMER_SECRET`                            | WooCommerce REST key with **Read/Write**. Monitor #2 refuses to run without these.                                                                                |
| `MONITORING_MARKER`                                                 | Unique string stamped into the order so cleanup can positively identify it                                                                                        |

The customer name is fixed at **Website Monitor** in code, so a monitoring order is obvious at a
glance in the WooCommerce order list.

### Optional

| Variable                      | Default       | What it does                                                         |
| ----------------------------- | ------------- | -------------------------------------------------------------------- |
| `MERCHANT_CENTER_URLS`        | `PRODUCT_URL` | Comma-separated product URLs to audit                                |
| `TEST_COUNTRY`                | `US`          | ISO country for the synthetic address                                |
| `MC_SCHEMA_REQUIRED`          | `true`        | Fail when a product page has no schema.org Product markup            |
| `PERF_BUDGET_TTFB_MS`         | `1500`        | TTFB budget — a breach fails the run                                 |
| `PERF_BUDGET_LCP_MS`          | `4000`        | LCP budget — a breach fails the run                                  |
| `PERF_BUDGET_LOAD_MS`         | `30000`       | Load-time budget — warns only by default                             |
| `PERF_ENFORCE_LOAD_BUDGET`    | `false`       | Make a load-time breach fail the run                                 |
| `VISUAL_MAX_DIFF_PIXEL_RATIO` | `0.02`        | Visual diff tolerance                                                |
| `SKIP_ORDER_CLEANUP`          | `false`       | Explicitly accept that Monitor #2 leaves orders behind               |
| `VISUAL_HOSTED_PAYMENT`       | unset         | Opt Monitor #3 into placing its own order for a hosted-page baseline |
| `ALERT_EMAIL`                 | unset         | Deploy-time only: creates the Checkly email alert channel            |

---

## 3. Local testing

```bash
npm install
cp .env.example .env    # then fill it in
```

Run the monitors that never create an order:

```bash
npm run test:checkout
```

```bash
npm run test:merchant
```

```bash
npm run test:visual
```

Prove the checkout monitor is stable, three consecutive runs:

```bash
npm run test:stability
```

Monitor #2 places a **real order**. Run it deliberately, and only with working WooCommerce
credentials so it can cancel what it creates:

```bash
npm run test:handoff
```

Other useful commands:

```bash
npm run verify
```

```bash
npm run test:ui
```

```bash
npm run report
```

### Visual baselines are platform-specific

Playwright names baselines per platform (`homepage-visual-health-win32.png`). Baselines captured on
Windows or macOS will **never** match Checkly, which runs Linux. The repository ships Linux
baselines generated in CI. To regenerate them after an intentional design change, run the
**Monitors** workflow from the Actions tab with `update_visual_baselines` checked — it regenerates
on Linux and commits the result.

Locally, `npm run visual:update` writes baselines for your own platform, which is fine for local
work and is ignored by Checkly.

---

## 4. Checkly deployment

```bash
npx checkly login
```

Set the deploy-time environment (these populate the checks' own environment variables):

```bash
export ALERT_EMAIL="alerts@yourdomain.com"
```

Preview what will change, then deploy:

```bash
npm run checkly:deploy:preview
```

```bash
npm run checkly:deploy
```

Run the monitors on Checkly's infrastructure without deploying:

```bash
npm run checkly:test
```

### Continuous deployment

`.github/workflows/monitors.yml` deploys on every push to `main` once verification passes. Configure
in the repository:

- **Secrets**: `CHECKLY_API_KEY`, `CHECKLY_ACCOUNT_ID`, `WC_CONSUMER_KEY`, `WC_CONSUMER_SECRET`
- **Variables**: `BASE_URL`, `PRODUCT_URL`, `EXPECTED_PAYMENT_DOMAIN`, `TEST_*`,
  `MERCHANT_CENTER_URLS`, `MONITORING_MARKER`, `WC_API_URL`, `MC_SCHEMA_REQUIRED`, `ALERT_EMAIL`

CI never runs Monitor #2 automatically — it creates a real order, so it is opt-in via
`workflow_dispatch`.

---

## 5. The monitors

| #   | Monitor                | Every  | Creates an order?        | Playwright project |
| --- | ---------------------- | ------ | ------------------------ | ------------------ |
| 1   | Checkout Health        | 30 min | **No**                   | `checkout-health`  |
| 2   | Hosted Payment Handoff | 3 h¹   | **Yes**, then cancels it | `payment-handoff`  |
| 3   | Visual Health          | 6 h    | No                       | `visual-health`    |
| —   | Merchant Center Health | 6 h    | No                       | `merchant-center`  |

¹ Checkly's schedule steps are 1h/2h/3h/6h/12h/24h — there is no 4-hour option. 3h is the nearest
value that does not _reduce_ coverage. Change `Frequency.EVERY_3H` to `EVERY_6H` in
`checkly.config.ts` if eight synthetic orders a day is more churn than you want.

### Monitor #1 — Checkout Health

Walks homepage → product → cart → checkout and stops one click short of paying.

Verifies: homepage 200 and error-free; product title, price, images decoded, stock, variation
selector, Add to Cart; first available variation selected; cart holds the right product, variation
and quantity **at the right price**; checkout renders every billing and shipping field; the separate
billing address toggle works; shipping methods with prices; the payment section; a matching order
summary; and Place Order visible and enabled.

Throughout, it asserts no uncaught JS errors, no failed store AJAX, no first-party 4xx or 5xx, no
WordPress fatal errors, and no WooCommerce error notices.

**Place Order is never clicked.**

### Monitor #2 — Hosted Payment Handoff

Runs the identical journey, then submits the order and follows the redirect to the external payment
page.

Verifies: HTTPS; the landing host matches `EXPECTED_PAYMENT_DOMAIN`; no redirect loop; no 403/404/
429/5xx; not blank; not a bot challenge; not stuck loading; the "Complete your order" heading; the
merchant name; the order summary (product, quantity, shipping, and a total matching checkout); and
both the PayPal and the Debit-or-Credit-Card options.

**Nothing on the payment page is ever clicked and no payment details are ever entered.**

Cleanup is layered so a real order cannot be stranded or, worse, the wrong order cancelled:

1. The run refuses to start unless it can clean up (credentials present, or `SKIP_ORDER_CLEANUP=true`).
2. `MONITORING_MARKER` is stamped into the order's customer note before submission.
3. Cleanup runs in `afterEach`, so it happens even when the payment page fails its assertions.
4. Cancellation re-fetches each order and requires **all** of: matching billing email; a status of
   `pending`/`failed`/`on-hold`; creation inside the cleanup window; and either the marker in the
   customer note or a matching `Website Monitor` billing name. Anything already `processing` or
   `completed` is refused outright.
5. A separate sweep cancels monitoring orders stranded by an earlier crashed run.

If cleanup cancels nothing after placing an order, the test **fails loudly** rather than passing
quietly with an order left in the store.

### Monitor #3 — Visual Health

Baseline screenshots of homepage, product page, cart and checkout, with two layers:

- **Structural assertions** name the controls that must exist (Place Order, Add to Cart, email
  field, cart line item, checkout button). These catch "the button disappeared" and survive a
  legitimate redesign.
- **Pixel comparison** catches what no assertion anticipates: broken CSS, collapsed layouts,
  overlapping text.

Dynamic content is **masked**, not absorbed by a loose threshold — order numbers, dates, totals and
prices, stock and inventory text, promo banners, cookie and Klaviyo widgets, review counts, and
iframes. A threshold generous enough to hide a changing total is also generous enough to hide a
missing button, which is the whole thing this monitor exists to catch.

The hosted payment page is skipped by default: reaching it requires placing an order, which is
Monitor #2's job. Set `VISUAL_HOSTED_PAYMENT=true` to opt in.

### Merchant Center Health

Per product URL, two independent tests:

- **Landing page ready** — HTTP 200, no redirect loop, no Hostinger/Cloudflare challenge, no CAPTCHA,
  not blank, canonical URL pointing at itself, main image decoded, product purchasable, no 5xx, no
  uncaught JS errors, and performance within budget.
- **Structured data** — schema.org Product present (JSON-LD or microdata) with name, a positive
  price, an in-stock availability, and an image; and the structured price must appear on the page.

These are separate tests so a structured-data gap can never mask an outage of the landing page.

### Performance and logging

Every navigation records **TTFB, LCP, load time and response time**, attached to the report as JSON
and printed to stdout (which is where Checkly surfaces it). LCP is captured with a buffered
`PerformanceObserver` installed before navigation — `getEntriesByType` does not return LCP entries.

TTFB and LCP gate a run; **load time only warns**. `loadEventEnd` waits for every subresource,
including the store's analytics and ad beacons, so one hung third-party request would otherwise fail
an otherwise-healthy run. Set `PERF_ENFORCE_LOAD_BUDGET=true` to make it an alert.

Every run attaches diagnostics: console errors, uncaught page errors, failed requests, 4xx/5xx
responses, and the final URL. Traces are retained on failure, screenshots are captured on failure
plus at key journey milestones.

Third-party noise (Google, Klaviyo, TikTok, Bing, fonts, and other analytics beacons) is recorded in
the attached JSON but never fails a run. A console error is attributed to the hosts it _mentions_,
not just where it was logged, so a CORS failure on a third-party font is not reported as a store
fault.

### Alerting

- **Retry twice** per run, with a linear backoff, from a different region — which distinguishes a
  real outage from a bad path out of one Checkly region.
- **Alert after 3 consecutive failed runs**, so a page must fail nine consecutive attempts before
  anyone is paged.
- **Recovery notifications enabled** (`sendRecovery: true`), so an incident closes itself.
- **SSL expiry warnings** 30 days out.

---

## 6. Manual steps still required

These need credentials or decisions that only you can supply.

1. **Set `EXPECTED_PAYMENT_DOMAIN`.** Monitor #2 cannot be validated without it, and it is
   deliberately not defaulted — a wrong value would let the monitor accept a redirect to the wrong
   host. Place one manual order, copy the hostname from the address bar of the payment page, and put
   it in `.env` and the Checkly/GitHub environments.

2. **Create a WooCommerce REST API key.** WooCommerce → Settings → Advanced → REST API → Add key,
   permission **Read/Write**. Put the consumer key and secret into `.env`, the GitHub secrets, and
   the Checkly environment. Without them Monitor #2 refuses to run.

3. **Decide on the monitoring inbox.** `TEST_EMAIL` should be a real address you control (order
   confirmation and cancellation emails will go there). It must not be an address a real customer
   might use — cleanup keys off it.

4. **Run Monitor #2 once by hand and review the result.** It is the only monitor never executed
   against production during this build, precisely because it creates a real order. Run
   `npm run test:handoff` and confirm the order appears and is then cancelled. The hosted payment
   page assertions (heading, merchant name, PayPal and card buttons) were written from your
   description of that page, not from its DOM — expect to adjust selectors in
   `helpers/pages/hosted-payment-page.ts` after the first real run.

5. **Add schema.org Product structured data.** _Both monitored product pages currently publish
   none_ — no JSON-LD and no microdata anywhere on the site. Google Merchant Center reads price and
   availability from it; without it, products are matched by crawling and are much more likely to be
   disapproved. A Yoast/RankMath SEO plugin, or WooCommerce's own structured data, will emit it.
   Until then, `MC_SCHEMA_REQUIRED=false` defers the check (the landing-page tests stay green either
   way).

6. **Generate Linux visual baselines.** Run the **Monitors** workflow with
   `update_visual_baselines` checked, once, before relying on Monitor #3 in Checkly.

7. **Configure Checkly and GitHub.** `npx checkly login`, then add the secrets and variables listed
   in section 4. Set `ALERT_EMAIL` before deploying, or no alert channel is created.

8. **Consider excluding monitor traffic from analytics.** The monitors identify themselves with a
   `LaviMD-Monitor/1.0` suffix in the User-Agent; add a filter in GA4 and Klaviyo so synthetic runs
   do not skew store metrics.
