# Lavi MD Website Monitor

Production synthetic monitoring for the [lavimd.store](https://lavimd.store) WooCommerce store,
built with Playwright + TypeScript and deployed to [Checkly](https://checklyhq.com) as
Infrastructure as Code.

Six monitors run continuously against the live store: a checkout walk-through on desktop and mobile
that never creates an order, a payment-handoff check that does (and cleans up after itself), visual
regression, a Google Merchant Center landing-page audit, and a daily read-only back-office check.

---

## 1. Project structure

```
.
├── checkly.config.ts              # Checkly IaC: monitors, schedules, alerts, retries
├── playwright.config.ts           # One project per monitor; Checkly runs these by name
├── .env.example                   # Every variable, documented. Copy to .env
│
├── helpers/
│   ├── env.ts                     # Typed, validated configuration
│   ├── fixtures.ts                # Harness: diagnostics + LCP observer + run context
│   ├── monitor-context.ts         # Per-run state: failed step, product, metrics
│   ├── alerting.ts                # Builds the failure payload that becomes the alert
│   ├── diagnostics.ts             # Console / network / HTTP error collection
│   ├── page-health.ts             # WP fatals, Woo notices, WAF challenges, blank pages
│   ├── performance.ts             # TTFB, LCP, load, response + budget policy
│   ├── products.ts                # Rotating product selection
│   ├── overlays.ts                # Klaviyo / cookie / drawer dismissal
│   ├── text.ts                    # Money and product-title parsing
│   ├── structured-data.ts         # schema.org audit (JSON-LD, microdata, Open Graph)
│   ├── visual.ts                  # Screenshot stabilisation, masks, structural checks
│   ├── woocommerce.ts             # Safety-first REST client (finds and cancels our orders)
│   ├── journeys/checkout-journey.ts   # Shared product → cart → checkout walk-through
│   └── pages/                     # product · cart · checkout · hosted-payment · admin
│
├── tests/
│   ├── unit/order-identity.spec.ts    # 18 tests over the order-cancellation rules
│   ├── checkout-health.spec.ts        # Monitor #1
│   ├── payment-handoff.spec.ts        # Monitor #2
│   ├── visual-health.spec.ts          # Monitor #3
│   ├── merchant-center.spec.ts        # Merchant Center Health
│   ├── admin-health.spec.ts           # Admin Health
│   └── visual-health.spec.ts-snapshots/
│
└── .github/workflows/monitors.yml
```

### How the storefront actually works

The monitors were written against the real DOM. Four things about this store drive most of the
design:

- **The buy box is custom.** Products render a bespoke tier-card UI (`button.lmd-tier`, `#lmdCta`)
  and the stock WooCommerce variation form is present but hidden. The two do **not** stay in sync:
  the tier UI posts its own variation id, so the hidden form's `variation_id` is unreliable. The
  cart is therefore verified by **price**, which is what actually proves the shopper got the
  variation they were quoted.
- **The cart is a WooCommerce Blocks cart**, hydrated client-side. Row elements appear before their
  contents, so the helpers wait for a row carrying a _price_ rather than for a row to merely exist.
- **Checkout is FunnelKit** (`#wfacp_checkout_form`) with billing collapsed into shipping.
- **Shipping is free over $150 and paid below it.** The free rate puts "Free" in the label; the paid
  rate puts the amount in a sibling `.wfacp_shipping_price`. Both are handled.

---

## 2. Environment variables

Copy `.env.example` to `.env`. The same names are used by GitHub Actions and Checkly. Nothing is
committed — `.env` is gitignored and the Checkly config reads secrets from the environment at
deploy time.

### Required

| Variable                                                            | What it is                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `BASE_URL`                                                          | Store root                                                                                       |
| `PRODUCT_URL`                                                       | Fixed product for visual baselines. **Must not rotate** — changing it invalidates every snapshot |
| `PRODUCT_URLS`                                                      | Comma-separated pool the checkout monitors rotate through                                        |
| `EXPECTED_PAYMENT_DOMAIN`                                           | Hostname the checkout must hand off to. Monitor #2 fails if the browser lands anywhere else      |
| `TEST_EMAIL`                                                        | Synthetic customer's email — one half of the cleanup credential                                  |
| `TEST_PHONE`, `TEST_ADDRESS`, `TEST_CITY`, `TEST_STATE`, `TEST_ZIP` | Synthetic shipping address                                                                       |
| `WC_API_URL`, `WC_CONSUMER_KEY`, `WC_CONSUMER_SECRET`               | WooCommerce REST key, Read/Write                                                                 |
| `MONITORING_MARKER`                                                 | Stamped into the order's customer note — the other half of the cleanup credential                |

### Optional

| Variable                             | Default       | What it does                                           |
| ------------------------------------ | ------------- | ------------------------------------------------------ |
| `MERCHANT_CENTER_URLS`               | `PRODUCT_URL` | Product URLs to audit                                  |
| `WP_ADMIN_USER`, `WP_ADMIN_PASSWORD` | unset         | Admin Health credentials; monitor skips without them   |
| `MC_SCHEMA_REQUIRED`                 | `false`       | Whether _absent_ Product schema fails the run — see §6 |
| `PERF_BUDGET_TTFB_MS`                | `1500`        | TTFB budget for cacheable pages                        |
| `PERF_BUDGET_TTFB_UNCACHED_MS`       | `4000`        | TTFB budget for cart/checkout/admin                    |
| `PERF_BUDGET_LCP_MS`                 | `4000`        | LCP budget                                             |
| `PERF_BUDGET_LOAD_MS`                | `30000`       | Load-time budget                                       |
| `PERF_ENFORCE_BUDGETS`               | `false`       | Make budget breaches fail rather than warn — see §7    |
| `PERF_ENFORCE_LOAD_BUDGET`           | `false`       | Include load time in budget checks at all              |
| `VISUAL_MAX_DIFF_PIXEL_RATIO`        | `0.02`        | Visual diff tolerance                                  |
| `SKIP_ORDER_CLEANUP`                 | `false`       | Explicitly accept that Monitor #2 leaves orders behind |
| `ALERT_EMAIL`                        | unset         | Deploy-time only: creates the Checkly alert channel    |

---

## 3. Local testing

```bash
npm install && cp .env.example .env
```

Everything that never creates an order:

```bash
npm test
```

The safety rules that decide whether a production order may be cancelled (no browser, ~1s):

```bash
npm run test:unit
```

Three consecutive checkout runs on both devices:

```bash
npm run test:stability
```

Monitor #2 places a **real order**. Run it deliberately, and only with working WooCommerce
credentials so it can cancel what it creates:

```bash
npm run test:handoff
```

Individual monitors: `test:checkout`, `test:checkout:desktop`, `test:checkout:mobile`,
`test:visual`, `test:merchant`, `test:admin`.

### Visual baselines are platform-specific

Playwright names baselines per platform (`homepage-visual-health-win32.png`). Windows/macOS
baselines will **never** match Checkly, which runs Linux. Regenerate on Linux by running the
**Monitors** workflow with `update_visual_baselines` checked — it commits the result.

---

## 4. Checkly deployment

```bash
npx checkly login
```

```bash
npm run checkly:deploy:preview
```

```bash
npm run checkly:deploy
```

CI deploys on every push to `main` once verification passes. Configure:

- **Secrets**: `CHECKLY_API_KEY`, `CHECKLY_ACCOUNT_ID`, `WC_CONSUMER_KEY`, `WC_CONSUMER_SECRET`,
  `WP_ADMIN_USER`, `WP_ADMIN_PASSWORD`
- **Variables**: `BASE_URL`, `PRODUCT_URL`, `PRODUCT_URLS`, `EXPECTED_PAYMENT_DOMAIN`, `TEST_*`,
  `MERCHANT_CENTER_URLS`, `MONITORING_MARKER`, `WC_API_URL`, `MC_SCHEMA_REQUIRED`, `ALERT_EMAIL`

CI never runs Monitor #2 automatically — it creates a real order, so it is opt-in via
`workflow_dispatch`.

---

## 5. The monitors

| Monitor                      | Every  | Creates an order?        | Playwright project        |
| ---------------------------- | ------ | ------------------------ | ------------------------- |
| #1 Checkout Health (desktop) | 30 min | **No**                   | `checkout-health-desktop` |
| #1 Checkout Health (mobile)  | 30 min | **No**                   | `checkout-health-mobile`  |
| #2 Hosted Payment Handoff    | 3 h¹   | **Yes**, then cancels it | `payment-handoff`         |
| #3 Visual Health             | 6 h    | No                       | `visual-health`           |
| Merchant Center Health       | 6 h    | No                       | `merchant-center`         |
| Admin Health                 | 24 h   | No — strictly read-only  | `admin-health`            |

¹ Checkly's schedule steps are 1h/2h/3h/6h/12h/24h; there is no 4-hour option. 3h is the nearest
value that does not reduce coverage. Change `Frequency.EVERY_3H` in `checkly.config.ts` to
`EVERY_6H` if eight synthetic orders a day is more churn than you want.

### Monitor #1 — Checkout Health

Homepage → product → cart → checkout, stopping one click short of paying. **Place Order is never
clicked.**

Each run picks a **random product from `PRODUCT_URLS`** and runs on **both desktop and mobile** as
two separate Checkly checks, so an alert names the device that broke and a mobile-only regression
cannot hide behind a passing desktop run.

Verifies homepage 200 and error-free; product title, price, decoded images, stock, variation
selector, Add to Cart; cart holds the right product, variation and quantity **at the right price**;
every billing and shipping field; the separate-billing toggle; shipping methods **with prices**;
the payment section; an order summary whose total covers subtotal + shipping; Place Order enabled.

Throughout: no uncaught JS errors, no failed store AJAX, no first-party 4xx/5xx, no WordPress
fatals, no WooCommerce error notices.

Records **TTFB, LCP, total load time and response time** for every navigation, printed as a block
at the end of the run and attached as JSON.

### Monitor #2 — Hosted Payment Handoff

The identical journey, then submits the order and follows the redirect to the external payment page.

Verifies HTTPS; host matches `EXPECTED_PAYMENT_DOMAIN`; no redirect loop; no 403/404/429/5xx; not
blank; not a bot challenge; not stuck loading; the "Complete your order" heading; the merchant name;
the order summary; and both the PayPal and Debit-or-Credit-Card options.

**Nothing on the payment page is ever clicked and no payment details are ever entered.**

#### Order-cleanup safety

Cancellation requires **both `TEST_EMAIL` and `MONITORING_MARKER` to match**. Neither alone is
sufficient and there is no fallback path:

- Email alone is not enough — anyone could type the monitoring address into a real order.
- Marker alone is not enough — it lives in a free-text customer note.

An earlier revision accepted "email + matching billing name" when the marker was missing. That was
removed: `Website Monitor` is trivially typed by hand, so it widened the set of cancellable orders
for no real safety gain.

On top of that: the order must be in `pending`/`failed`/`on-hold` (anything `processing` or
`completed` is refused outright), must fall inside the cleanup window, is re-fetched and
re-verified immediately before the write, and only its `status` field is written. A circuit
breaker aborts the sweep if more than five orders match at once. **Every cancelled order id is
logged.** 18 unit tests cover these rules and run on every commit.

If cleanup cancels nothing after an order _was_ placed, the run fails loudly — but only then, so a
failure earlier in the journey is never misreported as a cleanup failure.

### Monitor #3 — Visual Health

Baselines for homepage, product, cart and checkout, with two layers:

- **Structural assertions** name the controls that must exist (Place Order, Add to Cart, email
  field, cart line item, checkout button). These catch "the button disappeared" and survive a
  legitimate redesign.
- **Pixel comparison** catches what no assertion anticipates: broken CSS, collapsed layouts,
  overlapping text.

Masked (not absorbed by a loose threshold): order numbers, transaction/session ids, timestamps,
dates, countdowns, every price and total, stock and inventory text, rotating banners, carousels and
marquees, dynamic notices and `aria-live` regions, cookie and Klaviyo widgets, review counts, and
iframes.

The buy and Place Order buttons are masked too, because their labels embed a live price. Their
existence is asserted structurally instead — structure catches "the button vanished", pixels catch
"the layout broke", and neither has to tolerate a changing price to do its job.

### Merchant Center Health

Two independent tests per product URL, so a structured-data gap can never mask a landing-page
outage:

- **Landing page ready** — HTTP 200, no redirect loop, no Hostinger/Cloudflare challenge, no
  CAPTCHA, not blank, canonical pointing at itself, main image decoded, product purchasable, no
  5xx, no uncaught JS errors.
- **Structured data** — see §6.

### Admin Health

Signs in to WordPress and opens Dashboard, WooCommerce, Products and Orders. The storefront can be
perfectly healthy while the back office is broken — a plugin update takes out the Orders screen and
nobody can ship, and no customer-facing monitor notices.

**Strictly read-only.** It never creates, edits, publishes, deletes or changes a setting, and
`AdminPage` exposes no method that could. The one state change is ending its own session.

Skips cleanly when `WP_ADMIN_USER`/`WP_ADMIN_PASSWORD` are unset.

---

## 6. Structured data: what is missing, and does it matter?

**Finding: lavimd.store publishes no Product structured data of any kind.** Verified on five
product pages, in the fully rendered DOM after JavaScript and GTM have run:

| Encoding                                                   | Present?                                   |
| ---------------------------------------------------------- | ------------------------------------------ |
| JSON-LD (`application/ld+json`)                            | **0 blocks** — none at all, of any `@type` |
| Microdata (`itemtype=schema.org/Product`)                  | **None**                                   |
| RDFa (`typeof`)                                            | **None**                                   |
| Open Graph `product:price:amount` / `product:availability` | **None**                                   |
| Open Graph `og:type` / `og:title`                          | **None**                                   |

No SEO plugin is active (Yoast, Rank Math and AIOSEO are all absent), and no Google Listings & Ads
or product-feed plugin was detected.

**Why it is missing:** WooCommerce 10.9.4 core _does_ emit Product JSON-LD on single-product pages
by default, via `WC_Structured_Data` hooked into the standard product template. This store renders
its product pages through a fully custom Elementor template with a bespoke buy box, which does not
call those hooks — so core's structured data is never generated.

**Is Merchant Center currently affected?** It depends on how the product feed is supplied, which is
not visible from outside the store:

- If products are submitted via a **feed or the Content API**, the feed is the primary source and
  items will generally still be listed. But Google's _automatic item updates_ and price/availability
  verification crawl the landing page, so mismatches surface as "Mismatched value (price)" or
  "Availability mismatch" warnings, and the protections that rely on markup do not work.
- If products rely on **website crawling** — no feed plugin was detected, which makes this worth
  checking — then price and availability cannot be read at all, and disapprovals are likely.

Either way this also forfeits rich results in Search and free-listing enhancements.

**How the check behaves.** It distinguishes three states, because collapsing them produces false
failures:

1. Markup present and valid → pass.
2. Markup present but **broken** — unparseable JSON-LD, missing required fields, or a price that
   disagrees with the page → **always fails**, regardless of `MC_SCHEMA_REQUIRED`. That is a
   regression.
3. **No markup at all** → fails only when `MC_SCHEMA_REQUIRED=true`. Default is `false`, because on
   this store that is the documented steady state rather than a regression, and a monitor that is
   red every six hours for an unchanged condition is one people learn to ignore. It is still
   annotated on the run and printed as `KNOWN ISSUE` in every log.

Set `MC_SCHEMA_REQUIRED=true` the moment markup is added, and the check will defend it.

---

## 7. Performance and alerting

### Metrics

Every navigation records **TTFB, LCP, total load time and response time**, printed to stdout (where
Checkly surfaces it) and attached as JSON. LCP is captured with a buffered `PerformanceObserver`
installed before navigation — `getEntriesByType` does not return LCP entries.

TTFB has two budgets. Cart, checkout and wp-admin are excluded from page caching by WooCommerce and
legitimately run ~1.2–1.6s against ~70ms for the cached catalogue; one shared budget would either
alert on ordinary cart variance or be too loose to notice the homepage degrading.

### Budgets warn; they do not page

**A budget breach does not fail a monitor unless you set `PERF_ENFORCE_BUDGETS=true`.** A single
navigation timing cannot distinguish a slow store from a busy runner: measured TTFB on this project
swung from 70ms to over 1500ms purely from CPU contention between back-to-back browser sessions,
while the origin measured a steady ~220ms throughout. Failing the checkout monitor on that noise
pages somebody about a checkout that is not broken, and buries a genuine cart outage under
performance alerts.

Load time is excluded from budget checks entirely by default: `loadEventEnd` waits on every
subresource including the store's analytics and ad beacons, so one hung third-party request
breaches any budget while the store is perfectly healthy.

### What an alert contains

Every failure emits a structured block to stdout — which is what lands in the Checkly alert — and
the same data as `alert.json`:

- Failed monitor and **failed step** (by name)
- Product tested, and its URL
- Device (desktop / mobile)
- Final URL
- Timestamp and duration
- The error message
- Console errors, failed network requests, HTTP errors
- Full performance metrics
- The complete step timeline with per-step durations
- The list of attached artifacts — screenshot, Playwright trace, diagnostics JSON

Third-party noise (Google, Klaviyo, TikTok, Bing, fonts) is recorded but never fails a run. A
console error is attributed to the hosts it _mentions_, not just where it was logged, so a CORS
failure on a third-party font is not reported as a store fault.

### Alert policy

- **Retry twice** per run, linear backoff, from a different region.
- **Alert after 3 consecutive failed runs** — nine consecutive failed attempts before anyone is paged.
- **Recovery notifications enabled**, so an incident closes itself.
- **SSL expiry warnings** 30 days out.

---

## 8. Manual steps still required

1. **Set `EXPECTED_PAYMENT_DOMAIN`.** Place one manual order and copy the hostname of the payment
   page. Deliberately not defaulted: a wrong value would let the monitor accept a redirect to the
   wrong host.

2. **Create a WooCommerce REST API key** (Read/Write). Monitor #2 refuses to run without it.

3. **Run `npm run test:handoff` once and review it.** It is the only monitor never executed against
   production during this build, because it creates a real order and without API credentials it
   would strand one in the store. Everything up to and including "Place Order is enabled" is
   verified — Monitor #2 reuses that journey verbatim — but the hosted-page assertions were written
   from your description of that page, not its DOM. Expect to adjust
   `helpers/pages/hosted-payment-page.ts` after the first real run.

4. **Allowlist the monitor for `wp-login.php`, or leave Admin Health off.** The login is currently
   protected by a math CAPTCHA ("Please solve this math problem to prove that you are not a bot").
   The monitor detects this and reports it with the remediation; it will **not** attempt to solve
   it. To enable Admin Health, allowlist Checkly's published runner IP ranges in the security
   plugin, or exempt the monitoring account from the login challenge. Until then leave
   `WP_ADMIN_USER` unset and the monitor skips cleanly.

5. **Add schema.org Product structured data** — see §6 for exactly what is missing and why.

6. **Generate Linux visual baselines**: run the Monitors workflow with `update_visual_baselines`
   checked, once, before relying on Monitor #3 in Checkly.

7. **Configure Checkly and GitHub** with the secrets and variables in §4. Set `ALERT_EMAIL` before
   deploying or no alert channel is created.

8. **Consider excluding monitor traffic from analytics.** The monitors identify themselves with a
   `LaviMD-Monitor/1.0` suffix in the User-Agent; add a filter in GA4 and Klaviyo.
