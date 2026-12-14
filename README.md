# Post-Quantum Coin Market Cap

`pqcmc.com` is a static GitHub Pages website that tracks blockchain post-quantum transition readiness.

It shows:
- CMC top 800 coins,
- manually curated PQ-claim coins from `data/coins-forced.json`,
- status columns for `Signatures`, `Addresses`, `Transactions`.

Status rendering:
- green cell text: `post-quantum`
- yellow cell text: planned transition date
- red cell text: `vulnerable`

## How updates work

A daily GitHub Action runs `scripts/update.mjs` and updates generated artifacts:
- `data/coins.json` — lean listing (`cmcSlug`, `coingeckoId`, `signatures` / `addresses` / `transactions` as `yes`|`no`|`YYYY-MM-DD` planned)
- `data/ai.json` — AI detail keyed by symbol (why, sources, planned dates; loaded on tip open)
- `data/markets.json` — exchange shortnames keyed by symbol (loaded on market-cap interaction)
- `data/exchanges.json` — exchange metadata
- `data/sources.json`
- `assets/logos/coins/*` (only missing logos are downloaded; lazy on the page)

Data pipeline:
1. Fetch top `(800 − nForced + 1)` from CoinMarketCap API.
2. Merge forced PQ list from `data/coins-forced.json` (skip if already listed).
3. Refresh market caps + GitHub links from CoinMarketCap.
4. Decide which coins need xAI refresh:
   - stale cache by rank / forced TTL,
   - planned transitions nearing date,
   - newly detected by script diff (not AI),
   - forced-list coins on first appearance and every ~30 days.
5. Run xAI checks (passing prior `ai.json` result into the prompt) and save cache.

TTL rules (`nForced` = size of forced list; listing fetch is `800 − nForced + 1`):
- forced coins: 30 days
- CMC rank ≤ 50: 7 days
- CMC rank ≤ 200: 30 days
- else: infinity (never age-stale)

AI runner is token hungry and script time consuming:
- check script on one coin befor full update

## Flags update.mjs
* --force=TICKER, force AI for one ticker only (updates `ai.json` + that coin’s lean fields in `coins.json`; does not refresh markets / stats / sources)
* --check=TICKER [--name="Full Name"], one-off AI check for any project (prints result, writes `data/ai.json` only; does not add to the site list)
* --no-ai, for development update witout ai
* --skip=n, skip n tickers
* --jobs=k, write concurrently with buckets in k tikers
* --only-coingecko, GitHub backfill from CoinGecko only (reuse coins.json)
* --update-favicon, force regenerate favicon from capitalization distribution (otherwise once / 30 days by `assets/favicon.svg` mtime)

## Repository layout

- `index.html` + `assets/` - static UI
- `data/` - generated data + `coins-forced.json`
- `scripts/` - update pipeline
- `.github/workflows/` - daily update and Pages deployment

## Contributor quick start

1. Add repo secrets in GitHub:
   - `Settings` -> `Secrets and variables` -> `Actions` -> `New repository secret`
   - Add:
     - `CMC_API_KEY`
     - `XAI_API_KEY`
2. Enable Pages:
   - `Settings` -> `Pages` -> Source: `GitHub Actions`
3. Trigger first run:
   - `Actions` -> `Daily Data Update` -> `Run workflow`
4. Deploy happens from `Deploy Pages` workflow after push/update.

## Contribution rules

- Keep UI code simple and readable.
- Do not hardcode API keys anywhere.
- Do not commit secrets or logs containing credentials.
- Extend `data/coins-forced.json` for PQ-claim coins outside the CMC listing window.
- Generated files may change daily; review PRs accordingly.

## 2do
- improve coingecko integration 
- improve button on markets/names