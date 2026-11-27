# AzureScraper

Self-hosted, modular scraper with a web UI. Runs as a Docker container on Unraid.

- **Categories** are the square tiles on the home page (starting with **Groceries**).
- Each category holds **modules**, one per source (Kroger, Walmart, Meijer, Target, Aldi).
- Every module turns its source's raw data into one shared `Product` shape (`src/core/types.ts`).

| Module  | Status  | Method |
|---------|---------|--------|
| Kroger  | Working | Official Kroger Public API (OAuth2, JSON) |
| Meijer (Scraper tab) | Working | meijer.com product record via FlareSolverr: prices, sales, nutrition, ingredients |
| Walmart | Planned | Embedded JSON in page HTML |
| Target  | Planned | TBD |
| Aldi    | Planned | TBD |
| Kroger website (Scraper tab) | Working | Nutrition facts, ingredients, allergens from kroger.com via FlareSolverr |
| USDA FoodData / Open Food Facts | Working | Adds nutrition facts + ingredients to saved items by UPC |
| Video Games | Placeholder | Category tile only |

## Run locally (Mac)

```bash
pnpm install
pnpm dev                  # http://localhost:3933 (reads .env, reloads on save)
```

## Docker / Unraid

```bash
docker compose up -d --build
```

Unraid template values:

- Port: `3933` -> `3933`
- Path: `/data` -> `/mnt/user/appdata/azurescraper`
- API keys are entered in the UI (Settings -> Connections), no template variables needed.

## Settings -> Connections

The gear button (top right) opens Settings. **Connections** stores API keys for any service:

- Pick a service from the dropdown and its fields appear (defined by each module, see below).
- **Custom API...** stores any name plus any number of key/value pairs, for future modules.
- Secrets are saved in `/data/connections.json` (file mode 600) and are never sent back to the
  browser, only a masked preview. Leave a secret blank when editing to keep the saved value.
- **Test** checks the credentials (Kroger: requests a token) before or after saving.
- Env vars (`KROGER_CLIENT_ID`, ...) still work as a fallback; a saved connection takes priority.

The app has no login, so keep it on your LAN or behind your reverse proxy's auth.

## Kroger setup

1. Create an account at <https://developer.kroger.com> and register an application.
2. Settings -> Connections -> choose **Kroger** -> paste Client ID and Secret -> Test -> Save.
3. Groceries -> Kroger -> enter a ZIP -> pick a store -> search.

Prices and stock levels only come back when a store (`locationId`) is selected.

## Saving items to PostgreSQL

1. Settings -> Connections -> **PostgreSQL**: host (e.g. `192.168.1.76`), port, database, user,
   password. Optional: table name (default `grocery_items`). Click **Test**, then **Save**.
2. On the Kroger page pick a store, search, then click **Save to database** on a product or
   **Save all to database**. Saved products show **In database**.

Each save fetches the full product (`/products/{id}`) so nutrition facts and ingredients are
included when Kroger provides them. Re-saving updates the existing row (matched on
`store` + `store_product_id`) and never erases a known price, nutrition, ingredients or image.
The **Raw** link on a product card shows Kroger's untouched JSON for that product.

The table is created automatically on first save:

```sql
CREATE TABLE IF NOT EXISTS grocery_items (
  id                BIGSERIAL PRIMARY KEY,
  store             TEXT NOT NULL,          -- kroger, walmart, ...
  store_product_id  TEXT NOT NULL,          -- the store's product id
  item_name         TEXT NOT NULL,
  item_price        NUMERIC(10,2),          -- regular price at the chosen store
  item_upc          TEXT,                   -- the store's own UPC format
  item_gtin         TEXT,                   -- standard 14-digit barcode: match items across stores on this
  item_url          TEXT,                   -- product page on the store's site
  item_detail       JSONB,                  -- brand, size, promoPrice, stockLevel, aisle, categories, locationId, scrapedAt
  item_nf           JSONB,                  -- {servingSize, servingsPerPackage, nutrients:[{name, amount, unit, dailyValue}]}
  item_ingredients  TEXT,
  item_image        TEXT,                   -- image / thumbnail URL
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,            -- last time the store returned this product
  removed_at        TIMESTAMPTZ,            -- store confirmed it no longer exists (soft remove)
  UNIQUE (store, store_product_id)
);
```

Existing tables are upgraded automatically (new columns are added on startup use).

### Price history (for charts)

Every save that includes a price also writes a point to `grocery_item_prices`
(created automatically next to `grocery_items`): one row per item, per store, per day.
Saving again the same day updates that day's point.

```sql
CREATE TABLE IF NOT EXISTS grocery_item_prices (
  id           BIGSERIAL PRIMARY KEY,
  item_id      BIGINT NOT NULL REFERENCES grocery_items(id) ON DELETE CASCADE,
  location_id  TEXT NOT NULL DEFAULT '',   -- store the price came from
  price        NUMERIC(10,2),              -- regular price
  promo_price  NUMERIC(10,2),              -- sale price, if any
  recorded_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (item_id, location_id, recorded_on)
);
```

Chart query for the grocery app:

```sql
SELECT recorded_on, price, promo_price
FROM grocery_item_prices
WHERE item_id = $1            -- grocery_items.id
ORDER BY recorded_on;
```

All writes go through `saveItems()` in `src/core/items.ts`.

## Home page: Activity

Above the categories, a live **Activity** section shows every running job (crawl, price update,
nutrition fill, scraper) with progress and, for scrapers, a countdown to the next page. It also
shows any scraper that is **paused** after an interruption (reason, resume time, items queued) and
jobs that finished in the last 10 minutes. Click a row to open its page. Data: `GET /api/activity`.

## Scraper engine (`src/scraper`)

A universal scraping core with per-site **extensions**:

- **Runners** fetch pages: `flaresolverr` (a real Chrome in your FlareSolverr container, for
  JavaScript-rendered and bot-protected sites) and `http` (plain requests for simple sites).
  FlareSolverr is set up in Settings -> Connections (e.g. `http://192.168.1.76:8191/v1`).
- **Extractors** shared by all sites: schema.org JSON-LD `Product`, amount parsing ("8g", "35mg"),
  and block/challenge page detection.
- **Extensions** (one small file per site) declare the runner, pacing, how to resolve user input
  (URL / product ID / UPC) and how to read a product page. Kroger's is
  `src/modules/groceries/kroger/web.ts`.
- Every page visit goes through `engine.visit()`, which applies the safety rules below.

### Safety rules (agreed for Kroger, defaults for any site)

- **At most 50 pages per rolling hour**, with a **random 40-104 s gap** between pages (avg ~72 s).
- **One browser session per run** (FlareSolverr session with its cookies), closed when the run ends.
- **Stop at the first interruption**: a block/challenge page ("Access Denied", "Pardon Our
  Interruption", ...), HTTP 403/429, a page with no product data, or a failed page load stops the
  run and pauses that site for **6 hours**. The page is saved to
  `/data/snapshots/<extension>/interruption/` so you can see what happened. The queue is kept.
  "Resume now" on the Scraper tab clears the pause early.
- The hourly count, the pause and the queue are saved in `/data/scraper/`, so restarts and
  redeploys don't reset them.
- **The scraper never writes prices** (a page's price belongs to whatever store the browser
  session has); prices, price history and the removal rule stay with the API. It also doesn't
  rename items the API created.

### Price ownership (all stores)

Each store gets its prices from exactly one source, so prices never mix:

| Store | Price source | Scraper writes prices? |
|-------|--------------|------------------------|
| Kroger | Kroger API (API tab) | No: the Kroger scraper only adds nutrition, ingredients, allergens |
| Meijer | Meijer scraper (no public API) | Yes, plus price history, sale price and sale end date |

An extension declares this with `ownsPrices`. When a scraper owns prices it also applies the removal
rule (a 404 for that exact product = soft remove), and offers **Refresh prices** (revisit saved items,
least recently seen first, skipping anything seen in the last 20 hours).

### Meijer (Scraper tab only)

meijer.com product pages embed a full product record in their Next.js page data
(`self.__next_f.push(...)`). The extension (`src/modules/groceries/meijer/web.ts`) decodes it and reads:

- `productName`, `brandDescription`, `upc` (UPC without check digit, e.g. `4125010200`)
- prices from `storeSpecificProductDetails.productStore`: `basePrice` -> `item_price`,
  `customerPrice` when `isOnSale` -> sale price, `priceEndDate` -> `item_detail.promoEnds`,
  `savingsDescription`, `clearancePrice`
- store (`storeId`, store name), stock status, aisle location (`ilcPrimary`)
- `ingredients`, nutrition from `nutritionLabelHeader/Main/MicroNutrients/Vitamin/Mineral`
  (rows of `{n: name, v: value, u: unit, p: %DV}`), category path (`taxonomy`), images, description
- **Unit sanity check**: when an amount disagrees with its %DV by exactly 1,000x (e.g. Meijer's
  "Calcium 210mcg 15%"), the unit is corrected and noted in `item_detail.nutritionNotes`.

#### Catalog crawl (filling the database with Meijer products)

Meijer has no "all products" list, but every department has a "view all" page with Load More
(`/shopping/departments/grocery?page=2`, ...). These pages embed Meijer's own product-search
result (React Query cache: `getProductSearchInfinite`, 52 products per page) with each product's
UPC, name, regular/sale price, sale end date, stock and images, plus the total product count.

The **Catalog crawl** panel (Meijer Scraper tab) walks those pages:

- Departments (editable): Grocery, Fresh, Household Essentials, Beauty & Personal Care, Electronics.
  Any URL under `/shopping/departments/` works, including deeper categories.
- **Pages this run**: 25 / 50 / 100 / 200 / 400 / until done. Progress is saved after every page,
  so a crawl spread over several nights continues exactly where it stopped (batch limit,
  interruption pause, cancel or redeploy). When a round completes, the next start begins a new
  round (that is the weekly price pass).
- Same safety rules as all scrapers (50 pages/hour, random gaps, one session, 6 h pause at the
  first interruption). One page = up to 52 products, so ~2,600 products/hour.
- **Self-check**: if page N returns the same products as the page before, Meijer ignored the page
  number; that department is stopped and flagged ("Page # ignored") instead of saving duplicates.
- Prices are saved only when the page is priced for the configured Meijer store.
- After a crawl, **Fill nutrition & ingredients** visits product pages for the new items.

Settings -> Connections -> **Meijer**: optional **Store ID** (e.g. `220`). When set, pages priced
for another store don't save a price. meijer.com picks the store from your IP when none is set.

Data quality is Meijer's: some products have thin data (the milk's ingredients are literally "V D3.").

### Kroger: API and Scraper tabs

- **API tab**: everything from before (search, save, crawl, price update).
- **Scraper tab**:
  - **Add by item**: paste a kroger.com product URL, the product ID shown on the page
    ("UPC: 0001111040101") or a 12-digit barcode. If the item isn't in the database yet and the
    API is set up, the API creates it first (name, price at your picked store, link), then the
    scraper adds nutrition facts, ingredients and allergens. **Dry run** previews without saving.
    Manual items jump ahead of batch items in the queue.
  - **Fill nutrition & ingredients**: adds a batch (default 50 = about one hour) of saved items
    missing nutrition or ingredients. Optionally replaces USDA / Open Food Facts data with
    Kroger's own label. Pages without a label (non-food) or not found are retried after 30 days.
  - Saved data: `item_nf` (same shape as before), `item_ingredients`, and in `item_detail`:
    `allergens`, `nutritionSource` (`kroger-web`), `scrapeLookup` (last result).
- Raw pages from the last 20 visits are kept in `/data/snapshots/kroger-web/ok/` for checking
  selectors if Kroger changes its page layout.

## Matching the same product across stores (`item_gtin`)

Stores write UPCs differently: Kroger `0004125010200` ("00" + UPC without check digit), Meijer
`4125010200` (no check digit, no leading zeros), Target/Walmart `041250102007` (full UPC-A with check
digit). AzureScraper stores one standard barcode per item in `item_gtin`: the GTIN-14 with the
check digit computed (all four examples become `00041250102007`). It is **NULL** for produce PLUs,
variable-weight items packed in store (UPC starting with 2) and store-internal codes (starting
with 4): those are store-specific numbers, not product barcodes, and must not be matched.

```sql
-- every store's current listing of one product
SELECT store, item_name, item_price, item_detail->>'promoPrice' AS sale_price, item_url
FROM grocery_items
WHERE item_gtin = $1 AND removed_at IS NULL;
```

Existing rows are filled in automatically the first time the new version touches the database.

## Data rules (all stores)

- **Re-saving updates, never duplicates** (matched on `store` + `store_product_id`), and never
  erases a known price, nutrition facts, ingredients or image.
- **Removal is a soft remove.** AzureScraper never deletes items. When a store confirms a saved
  product no longer exists (exact-ID lookup during the price update, e.g. a 404 for that id),
  the row gets `removed_at = now()`. Price history is kept. If the product is seen again, the
  row is restored (`removed_at = NULL`).
- **Crawls never remove anything**: a product missing from a term search is not proof it is gone.
- Every store module must follow this through the `refreshPrices` contract in `src/core/types.ts`:
  only ids the store confirmed are gone go in `missing`, never ids that failed or timed out.
- The grocery app should only show current items:

```sql
SELECT * FROM grocery_items WHERE removed_at IS NULL;
```

`last_seen_at` records when a store last returned the product.

## Nutrition facts (Groceries -> USDA FoodData / Open Food Facts)

Kroger's public API does not include nutrition facts or ingredients, so this module looks
items up by barcode:

1. **USDA FoodData Central** (tried first): branded and store-brand foods, per-serving label
   values, public domain. Needs a free API key (Settings -> Connections -> USDA FoodData Central;
   sign up at <https://fdc.nal.usda.gov/api-key-signup>). 1,000 requests/hour; AzureScraper paces itself.
2. **Open Food Facts** (fallback): no key. Community data, so completeness varies and some
   products only have per-100 g values (flagged in the UI). Licensed ODbL: credit Open Food Facts
   and share any database you publish that is derived from it under ODbL.

Kroger product ids are the UPC without its check digit (`0001111081533` = UPC-A `011110815330`);
the module converts them. Produce and meat sold by weight have no retail barcode and are skipped.

- **Look up** on an item shows the USDA and Open Food Facts matches side by side; **Use this** saves one.
- **Clear** removes an item's nutrition facts and ingredients.
- **Fill all missing** runs as a background job (USDA first, then Open Food Facts). Items not
  found are retried after 30 days.
- The source is recorded in `item_detail.nutritionSource` (source, matched name, basis, link).

## Automatic schedule (on standby)

Redis is not set up yet, so nothing runs automatically. The agreed plan, in `src/core/schedule.ts`:

| Job | When |
|-----|------|
| Kroger crawl | Weekly (Sunday night) |
| Kroger price update (also applies the removal rule) | Daily |
| Nutrition fill (USDA / Open Food Facts) | Weekly, after the crawl |
| Kroger scraper (new items only) | Weekly, after the crawl, within 50/hour |
| Meijer catalog crawl (catalog + prices) | Weekly |
| Meijer nutrition for new items | After each Meijer crawl |

The UI shows each plan as "on standby". When Redis is ready, the scheduler will start the same
job functions the buttons use.

## Bulk tools (Kroger page, step 3)

- **Crawl catalog**: searches every term in an editable list (starter list of ~85 grocery
  terms and categories) at the picked store, 50 products per call, and saves everything.
  Default 1 page per term is about 85 API calls. Items found under several terms are saved once.
- **Update prices**: refreshes the price of every saved item at the store it was saved from,
  50 items per API call, and adds today's price-history point.
- Jobs run in the background with progress, a log and a Cancel button.
- **Daily API budget**: Kroger allows 10,000 Products API calls per day. AzureScraper counts
  calls (`/data/usage.json`) and stops jobs and searches at the budget (default 8,000, change it
  in Settings -> Connections -> Kroger). Work saved before the stop is kept.

- The price update also applies the removal rule (see Data rules).

## Project layout

```
src/
  server.ts                     Fastify server + REST API
  config.ts                     env-var configuration
  core/types.ts                 Product / ScraperModule / Category contracts
  core/registry.ts              which categories and modules exist
  core/connections.ts           saved API keys + provider registry
  core/db.ts                    PostgreSQL connection (Settings -> Connections)
  core/items.ts                 grocery_items + price history: create, save, lookup
  core/jobs.ts                  background job runner (progress, cancel, last run)
  core/grocery-jobs.ts          crawl + price update jobs, crawl term list
  core/usage.ts                 daily API call counter
  core/ratelimit.ts             waits to stay under hourly/minute limits (USDA, Open Food Facts)
  core/schedule.ts              planned automatic schedule (standby until Redis)
  modules/groceries/nutrition/  USDA + Open Food Facts lookups, UPC conversion, fill job
  modules/groceries/kroger/web.ts  Kroger website extension (nutrition, ingredients, allergens)
  scraper/                      engine: runners, extractors, pacer, scrape worker
  modules/groceries/kroger/     Kroger API client + normalizer
  modules/groceries/planned.ts  placeholders for the other stores
public/                         plain HTML/CSS/JS UI
```

## Adding a store module

1. Create `src/modules/groceries/<store>/index.ts` that exports a `ScraperModule`.
2. Convert the store's raw data into `Product` objects.
3. Swap the placeholder in `src/core/registry.ts` for your module.
4. If it needs keys, call `registerProvider({...fields})` in the module (see Kroger) so it
   appears in Settings -> Connections, and read them with `resolveValues("<id>")`.
