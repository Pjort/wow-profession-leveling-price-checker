# WoW Profession Leveling Price‑Checker

A [Blood](https://github.com/anomalyco/blood) CLI and static WebAssembly web planner that estimate the cost of leveling World of Warcraft: Forever professions using real recipes, real auction‑house prices, trainer rank fees, and character‑level gates.

Defaults target **WoW Forever, Roleplay ruleset, Alliance, EU**. Change them with `--ruleset`, `--faction`, and `--region`.

## Real data sources

The primary mode is `--sync`, which fetches:

* **Recipes** from Umbral Market's free WoW Forever API (`/api/forever/v1/recipes`): recipe name, profession, product, reagents, taught‑by recipe items, required skill, yellow and grey thresholds.
* **Recipe learn-skill thresholds** from [EverlookDB](https://everlookdb.com/credits.html)'s game-client spell data (`skillrank` and `source`): the learned‑at (orange) skill each recipe needs, so trainer recipes are not scheduled before they can be learned. Recipe-item required skills from the Umbral recipe API take precedence for item-taught recipes, and auto-learned recipes start at skill 1. Yellow/grey thresholds are also cross-checked against the same client data.
* **Recipe source flags** from [Forever Data](https://foreverdata.danpiel.net/)'s professions dataset (Danpiel's LibForeverProfessions, MIT, built from WoW Forever game client and trainer data): whether a recipe is taught by a normal trainer, auto-learned, taught by a recipe item, or only comes from a special/quest-gated source. If the two sources disagree, the Umbral API's recipe-item/taught-by data marks a recipe as normal, and any recipe still missing a trustworthy learn skill falls back conservatively to `yellow` rather than an optimistic estimate.
* **Auction‑house prices** from `/api/forever/v1/items?region=…&set=…&faction=…`, resolved from `/houses`.
* Prices are per **ruleset and faction** because WoW Forever keeps separate economies per ruleset.

> **Attribution and API terms:** Price data is by Umbral Market - https://umbralmarket.com/forever
> The tool prints this credit with price output, as required by the API terms.
> Per https://umbralmarket.com/forever/developers#terms (also in `developers.txt`): wherever the prices appear, show a visible link "Data by Umbral Market" to https://umbralmarket.com/forever; link item names to `https://umbralmarket.com/forever/item/{id}`; send a User-Agent naming the tool; keep requests gentle (about one per auction house per hour is enough); do not sell or re-publish the data as your own price feed or API.
> CLI requests send `User-Agent: wow-profession-leveling-price-checker/0.4.0` (browser fetches use the browser's own User-Agent); the web interface shows the attribution link in each pricing panel and links recipe names to their Umbral Market item pages.

The API is free and needs no key. `--seed`, `--ah-file`, and `--ah-url` remain available for custom/offline data.

## Requirements

* Blood `0.0.26` (`blood --version`).
* Native toolchain for `blood build` / `blood run` / `blood test`:
  * Windows: Clang 16+, `lld-link`, MSVC C++ Build Tools, Windows SDK.
  * Linux/macOS: Clang 16+.
* Optional for rebuilding the web planner: `wasm-ld` (usually shipped with LLVM/Clang) for `--target wasm32-unknown-unknown`.
* Dependencies locked in `package.lock`: `http` (with `schedule`, `tls`, `tls.io` grants).

## Quick start

```sh
# Fetch real recipes + RP/Alliance/EU AH prices and list every profession
blood run . -- --sync --list

# Detailed 1 -> 300 leveling plan for one profession
blood run . -- --plan Cooking

# Plan only a skill range (e.g. 150 -> 225)
blood run . -- --plan Cooking --from-skill 150 --to-skill 225

# Another ruleset/faction/region
blood run . -- --sync --ruleset pvp --faction horde --region us --list

# Refresh only AH prices (hourly job; recipes already synced)
blood run . -- --refresh-prices --ruleset rp --faction alliance
```

`--list` and `--plan` auto-refresh stale caches: AH prices older than 1 hour are refreshed automatically, and a missing/daily-stale recipe catalog triggers a full `--sync` (see [Automatic cache refresh](#automatic-cache-refresh)).

`blood run .` reads and writes the single JSON snapshot `web/data.json` in the project's `web/` folder (run from the project directory). It holds both the profession catalog and the AH price cache, and is shared with the static web UI; there is no database file.

Build a standalone binary (default entry `wow_profession_leveling_price_checker.main`):

```sh
blood build -o wow-profession-leveling-price-checker
./wow-profession-leveling-price-checker --sync --list
```

## CLI flags

| Flag | Description | Default |
|---|---|---|
| `--ruleset <NAME>` | WoW Forever ruleset: `rp`, `pve` (alias `normal`), `pvp`, `rppvp`, or `all`. | `rp` |
| `--faction <NAME>` | `alliance`, `horde`, `neutral`, or `all` (for filtering). `--sync` needs a specific faction. | `alliance` |
| `--region <eu\|us>` | Umbral Market region. | `eu` |
| `--sync` | Fetch real recipes and AH prices from Umbral Market and store both. | off |
| `--refresh-prices` | Refresh only AH prices for the selected ruleset/faction/region. | off |
| `--character-level <N>` | Character level used for trainer rank availability. | `60` |
| `--seed <PATH>` | Import a custom seed JSON into `web/data.json` (old skill model). | — |
| `--ah-file <PATH>` | Import custom AH prices from a local JSON file. | — |
| `--ah-url <URL>` | Fetch custom AH prices from an HTTP(S) JSON endpoint. | — |
| `--list` | Print the cheapest cost for every matching profession. | off |
| `--plan <PROFESSION>` | Print the detailed rank + recipe step plan for one profession. | — |
| `--from-skill <N>` | Starting profession skill for `--plan`. | `1` |
| `--to-skill <N>` | Target profession skill for `--plan`; default is the highest rank cap available at `--character-level`. | cap |
| `--export-web <PATH>` | Write a copy of the JSON snapshot to another path (for example a static deploy copy). | — |
| `-h`, `--help` / `-V`, `--version` | Help / version. | — |

### Automatic cache refresh

When you run `--list` or `--plan` without an explicit data flag:

* If the recipe catalog is missing or its last `--sync` is older than **24 hours**, the tool runs a full `--sync` (recipes + AH prices).
* Otherwise, if the selected market's AH prices are missing or older than **1 hour**, the tool runs a price-only refresh (`--refresh-prices`).
* Otherwise it uses the cached data without network calls.

Auto-refresh is skipped when you pass `--sync`, `--refresh-prices`, `--seed`, `--ah-file`, or `--ah-url` (so custom/offline inputs are never overwritten), or when `--ruleset all` / `--faction all` is selected (those cannot be synced as one market). Catalog sync time is recorded as `catalog_updated_at` in the snapshot; each market has its own `updated_at`.

Exit codes: `0` success, `1` runtime error, `2` CLI usage error.

## Output and currency

WoW uses **gold / silver / copper**:

* 1 gold = 100 silver
* 1 silver = 100 copper
* 1 gold = 10,000 copper

All costs are stored/calculated in **copper** and displayed as `1g 23s 45c` (never "credits"). Seed `training_cost` and AH `price` values are copper.

`--sync --list` prints a cache summary plus a table like:

```text
=== WoW Profession Leveling Price-Checker Cache ===
Ruleset       : rp
Faction       : alliance
Professions   : 12 matching (12 total)
Recipes       : 2072
Materials     : 1091
AH prices     : 5792
Last AH update: 2026-12-29T14:50:16Z
Prices        : Data by Umbral Market (https://umbralmarket.com/forever)
Profession      Ruleset  Faction  Cheapest (est.)
Alchemy         all      all      28g 86s 53c
Blacksmithing   all      all      466g 1s 67c
Cooking         all      all      8g 74s 11c
...
Fishing         all      all      gathering (not costed)
Herbalism       all      all      gathering (not costed)
Mining          all      all      45g 64s 61c (partial)
Skinning        all      all      gathering (not costed)
```

List costs are expected costs including failed yellow/green skill-ups (`Cheapest (est.)`).

`Skills` is not shown for real `--sync` data. That count refers only to seed skill entries from `--seed`; real profession leveling is computed from recipes. A seed import shows `Seed skills` and `Training sum` lines.

`--plan Cooking` prints rank requirements, recipe steps per skill range, and the total. Use `--from-skill` / `--to-skill` for a partial range; rank fees are only charged for ranks needed to extend past the starting skill (plus Apprentice when starting at 1):

```text
Leveling plan for Cooking (rp/alliance):
Skill range: 1 -> 300
Minimum character level: 35
Rank requirements:
  Apprentice at skill 1 (character level 5): 1s 0c [trainer]
  Journeyman at skill 50 (character level 10): 5s 0c [trainer]
  Expert at skill 125 (character level 20): 1g 0s 0c [book]
  Artisan at skill 225 (character level 35): 0c [quest]
Recipe steps (expected crafts include failed skill-ups):
  1-15: Brilliant Smallfish ~14 crafts @ 55c/craft + recipe 88c = 8s 58c
  15-50: Roasted Boar Meat ~35.3 crafts @ 26c/craft = 9s 18c
  50-128: Longjaw Mud Snapper ~151.1 crafts @ 5c/craft + recipe 7s 98c = 15s 54c
  ...
Total (expected): 8g 74s 11c (trainer/book/quest 1g 6s 0c + recipes 7g 68s 11c), covering 299/299 skill levels
Estimate: expected crafts use orange=100% and yellow/green chance=(grey-skill)/(grey-yellow); each recipe starts at its learned-at (orange) skill (fallback conservative yellow when unavailable), recipes that give no skill-ups are skipped, and special-source (quest-gated/drop/special-trainer) recipes are left out of the plan; crafted products left over from earlier steps cover later reagents, so recipe choice also credits products the remaining plan needs; alternating producer/consumer steps are grouped into contiguous recipe blocks when the shorter plan is cheaper or within 10% of that skill range's cost; per-step cost rounded up to copper; AH prices from Umbral Market; recipe skill thresholds from EverlookDB (game client) and source flags from Forever Data (LibForeverProfessions).
```

Example partial plan:

```text
blood run . -- --plan Cooking --from-skill 150 --to-skill 225
Leveling plan for Cooking (rp/alliance):
Skill range: 150 -> 225
Minimum character level: 20
Rank requirements:
  Expert at skill 125 (character level 20): 1g 0s 0c [book]
Recipe steps (expected crafts include failed skill-ups):
  150-175: Bristle Whisker Catfish ~68.5 crafts @ 39c/craft + recipe 17s 88c = 44s 59c
  175-225: Rockscale Cod ~160.1 crafts @ 5c/craft + recipe 48s 49c = 56s 50c
Total (expected): 2g 1s 9c (trainer/book/quest 1g 0s 0c + recipes 1g 1s 9c), covering 75/75 skill levels
```

## WoW profession model

### Professions

**Primary professions (2 slots per character):**

* Crafting: Alchemy, Blacksmithing, Enchanting, Engineering, Leatherworking, Tailoring
* Gathering: Herbalism, Mining, Skinning

**Secondary professions (no slot limit):**

* Cooking, First Aid, Fishing

Max profession skill is **300** in WoW Forever (Classic 1.60.1).

### Rank requirements and fees

Primary professions (and gathering professions):

| Rank | Skill needed | Skill cap | Character level | Cost | Source |
|---|---:|---:|---:|---:|---|
| Apprentice | — | 75 | 5 | 10c | trainer |
| Journeyman | 50 | 150 | 10 | 5s | trainer |
| Expert | 125 | 225 | 20 | 50s | trainer |
| Artisan | 200 | 300 | 35 | 5g | trainer |

Secondary professions (Cooking, First Aid, Fishing):

| Rank | Skill needed | Skill cap | Character level | Cost | Source |
|---|---:|---:|---:|---:|---|
| Apprentice | — | 75 | 5 | 1s | trainer |
| Journeyman | 50 | 150 | 10 | 5s | trainer |
| Expert | 125 | 225 | 20 | 1g | book |
| Artisan | 225 | 300 | 35 | 0 (quest) | quest |

`--character-level` limits the target skill to the highest rank trainable at that level (below 5 cannot learn; 5–9 cap 75; 10–19 cap 150; 20–34 cap 225; 35+ cap 300). Trainer/book/quest fees are included in plan totals. **Quest material costs are not included** (for example Cooking Artisan needs 12 Giant Eggs, 10 Zesty Clam Meat, 20 Alterac Swiss; First Aid/Fishing have their own quests).

### How leveling works and what the planner assumes

In game, you craft recipes for skill-ups while progressing from 1 to 300, training each rank at its skill/character-level gate. Recipe colours change as your skill rises:

* **Orange** — guaranteed skill-up
* **Yellow** — high chance of skill-up
* **Green** — low chance of skill-up
* **Gray** — no skill-up

The **free Umbral Market API only returns `yellow` and `grey`** thresholds (and `skill`, the required skill for item-taught recipes; trainer-taught recipes omit it). Exact orange/green thresholds and the exact skill-up probabilities are not in the free dataset.

Therefore `--plan` / `--list` is an **expected-value estimate** with these explicit assumptions:

* Each recipe is usable from its learned-at (orange) skill up to `grey`. `--sync` fills this from EverlookDB's game-client skill data plus Forever Data's auto-learn flag; item-taught recipes use the Umbral API's required `skill`, and trainer recipes still missing a trustworthy value fall back to `yellow` (conservative) so they are never scheduled before they can be learned.
* Recipes whose learn skill is at or above `grey` give no skill-ups and are skipped (for example quest/cosmetic recipes such as Mana Well).
* Recipes with no normal trainer, auto-learn, or recipe-item source in Forever Data are marked `special_source` (for example quest-gated special trainers like Odd Child/Apothecary Renferrel for the Discolored Healing Potions, drops, or specialization trainers). If the Umbral API says a recipe is item-taught, that wins (so hidden recipe items are not misclassified). Because special trainers can be hard to reach or require quests, `special_source` recipes are left out of the normal leveling plan.
* **Failed skill-ups are modelled as expected crafts.** At skill `s`, a recipe has chance `100%` while orange (`s < yellow`), `0%` at/after `grey`, and in between chance `(grey - s) / (grey - yellow)` for yellow/green. Expected crafts for one skill point is `1 / chance`; expected crafts for a skill range are summed, then cost is rounded up to whole copper per step. Actual results vary with RNG — this is the average, not a guarantee.
* **Crafted products are reused as reagents.** Within one profession plan, products crafted by an earlier step (matched by item id, e.g. Tailoring bolts, Blacksmithing grinding/sharpening stones, Engineering powders/tubes/casings, Mining bars for Bronze/Steel) are tracked as leftover stock and cover later steps' reagent needs before those reagents are bought at AH prices. Steps show the copper saved (`- leftovers …` in the CLI, **Leftover savings** in the web UI), and the plan total is net of that reuse. Cross-profession reuse (for example Mining bars used by Blacksmithing) is not counted because each plan covers one profession.
* **Leftover value steers recipe choice.** The per-skill-point picker credits the expected products of a craft (including products from yellow/green failed skill-ups) against the remaining plan's demand at AH price, capped by that demand. A recipe whose product is needed later can therefore stay the cheapest choice through its yellow/green range, where its extra crafts also build stock for later steps.
* **Alternating steps are coalesced into recipe blocks.** When the per-skill picker ping-pongs between a producer and its consumer, the planner tries single-switch block arrangements (`A...A B...B` or `B...B A...A`) and keeps the shorter plan when it is cheaper or adds at most 10% to that skill range's cost, so plans stay readable without breaking skill availability.
* Recipe purchase cost (taught-by item price on the selected AH) is paid once and amortised when choosing between recipes; recipes whose recipe item is not priced on the selected AH are left out. Trainer-taught recipes have no recipe item purchase cost (`recipe_cost = 0`, shown as `trainer` in the web UI); trainer/book/quest rank fees are still charged separately and included in the plan total.
* Prices are a snapshot of the selected ruleset/faction AH and use market value (`mkt`) when positive, otherwise lowest buyout (`minp`), otherwise median (`med`). Missing material prices make a recipe unavailable.
* Gathering professions (Herbalism, Skinning, Fishing) are marked `gathering (not costed)` because they are leveled by gathering, not by crafting recipes. **Mining is costed** like a crafting profession because it has smelting recipes (`Smelt Copper`, `Smelt Tin`, `Smelt Bronze`, ... up to `Smelt Heavy Thorium`) from the recipe catalog.

Trainer learned-at (orange) skills come from EverlookDB's game-client spell data and auto flags from Forever Data, with item-taught skills from the Umbral API; the exact yellow/green skill-up probabilities are still approximations because the free API does not expose them. Plans are clearly labelled as estimates.

## Storage

There is one persistent data store: **`web/data.json`**. It is the same file the CLI reads/writes and the static web UI fetches. There is no SQLite database. Earlier `wow_professions.db` / `ah_prices.db` files are no longer read or written and can be deleted.

The snapshot shape (also the input to the WebAssembly planner) is:

```json
{
  "generated_at": "2026-12-30T00:00:00Z",
  "catalog_updated_at": "2026-12-29T00:00:00Z",
  "markets": [
    {
      "ruleset": "rp",
      "faction": "alliance",
      "updated_at": "2026-12-29T14:50:16Z",
      "prices": [ { "name": "Peacebloom", "price": 10 } ]
    }
  ],
  "professions": [
    {
      "name": "Alchemy",
      "ruleset": "all",
      "faction": "all",
      "slug": "alchemy",
      "recipes": [
        {
          "name": "Minor Healing Potion",
          "spell": 233,
          "item_id": 118,
          "product_quantity": 1,
          "required_skill": null,
          "learn_skill": 1,
          "special_source": false,
          "yellow": 25,
          "grey": 60,
          "needs_recipe_item": false,
          "materials": [ { "name": "Peacebloom", "item_id": 2447, "quantity": 1 } ],
          "teach_items": []
        }
      ],
      "skills": []
    }
  ]
}
```

* Synced professions use `ruleset = 'all'`, `faction = 'all'` and an Umbral slug (`alchemy`, `first-aid`, …).
* `prices` are copper per unit, isolated per ruleset/faction market. `--sync` / `--refresh-prices` **replace** the selected market's prices with the current scan; `--ah-file` / `--ah-url` upsert custom rows.
* `skills` is only used by custom `--seed` data (old simple skill model); seeded skills carry their `name` so re-imports update in place.
* `--sync` replaces each real profession's `recipes` on each run, fetching the EverlookDB skill data and Forever Data source flags too so each recipe's `learn_skill` and `special_source` are current. Browser refreshes keep the stored `learn_skill` and `special_source` for matching recipe `spell` ids.
* Price-only refresh rewrites only the selected market entry; catalog entries stay untouched. Saves replace `web/data.json` in one write after validation, so a failed import does not partially update the file.
* `--export-web <PATH>` writes a copy of the current snapshot to another path.

## Seed JSON (`--seed`, custom/offline model)

`--seed` imports a separate simple skill-based model, not the real recipe data. Format:

```json
{
  "professions": [
    {
      "name": "Alchemy",
      "ruleset": "rp",
      "faction": "all",
      "skills": [
        {
          "name": "Apprentice Alchemy",
          "training_cost": 100,
          "pattern": {
            "name": "Minor Healing Potion",
            "description": "Craft a Minor Healing Potion",
            "cost": 5,
            "materials": [
              { "name": "Peacebloom", "quantity": 2 }
            ]
          }
        }
      ]
    }
  ]
}
```

Defaults: profession `ruleset` = `rp`, `faction` = `all`, `skills` = `[]`; skill `training_cost` = `0`, `pattern` = none; pattern `description` = `""`, `cost` = `0`, `materials` = `[]`; material `quantity` = `1`. `training_cost`, `cost`, and prices are copper. Seed input is validated before anything is written (non-empty names, non-negative costs, positive quantities), and `web/data.json` is only replaced after validation succeeds. Seed professions use their skills for cost (`min(training_cost, pattern.cost + priced materials)`); `--plan` requires real synced recipes.

## Custom AH price JSON (`--ah-file` / `--ah-url`)

A JSON array of `{name, price, updated_at}`; optional `item_id`. `price` is copper. Missing/empty `updated_at` is stamped with import time. `--ah-url` is a single HTTP(S) GET (30 s timeout, 4 MiB cap, 2xx required, no redirects); HTTP/private addresses are allowed for local testing.

## Hourly refresh

`--list` and `--plan` already refresh prices older than an hour automatically, so a scheduled job is optional (useful to keep the cache warm even when nobody runs the tool). Run the price-only refresh (catalog entries are left untouched):

```cron
0 * * * * cd /path/to/wow-profession-leveling-price-checker && /path/to/wow-profession-leveling-price-checker --refresh-prices --ruleset rp --faction alliance --region eu >/dev/null 2>>ah-refresh.log
```

Windows Task Scheduler:

```powershell
schtasks /Create /SC HOURLY /TN "WoW Profession Leveling Price Checker AH Refresh" ^
  /TR "\"C:\path\to\wow-profession-leveling-price-checker.exe\" --refresh-prices --ruleset rp --faction alliance --region eu"
```

From source: `blood run . -- --refresh-prices --ruleset rp --faction alliance --region eu` (run from the project directory). Use `--sync` occasionally/after game updates to refresh recipes as well. The CLI resolves `web/data.json` relative to the current working directory, so scheduled jobs must run with the project directory as their working directory.

## Static web interface (WebAssembly)

`web/` is a self-contained static site: the recipe planner is compiled to a freestanding
`wasm32-unknown-unknown` module (`web/planner.wasm`) with zero host imports, and `web/app.js`
calls it from the browser to list profession costs and compute leveling plans. It reads the same
`web/data.json` snapshot as the CLI, so there is no export/pass-off step between the two.

The browser can also query Umbral Market directly. `app.js` fetches `/houses`, `/items`, and (when
the recipe catalog is stale) `/recipes`, then passes the raw responses to Blood-exported wasm
functions (`wpc_resolve_set`, `wpc_apply_catalog`, `wpc_apply_prices`) that parse and merge them
with the same shared snapshot code as the CLI. Prices refresh automatically when the selected
market is missing/older than 1 hour, catalog when missing/older than 24 hours, and the **Refresh
from Umbral Market** button forces a refresh (subject to the one-hour per-market cooldown below); the merged snapshot is cached in browser `localStorage` and
also kept in memory for the planner. Failure to fetch leaves the loaded snapshot usable. Browser
refreshes do not write back to the server's `web/data.json`; run the CLI `--sync` or
`--refresh-prices` from the project directory to update the file served to new visitors.

```sh
# Optional: refresh the on-disk snapshot from the CLI
blood run . -- --refresh-prices --ruleset rp --faction alliance --region eu

# (Re)build the WebAssembly planner (needs Clang + wasm-ld)
blood build wow_profession_leveling_price_checker.wasm_root --cdylib --target wasm32-unknown-unknown -o web/planner.wasm

# Serve the static folder over HTTP (fetch() needs http://, not file://)
npx serve web
```

Open the printed URL (for example `http://localhost:3000`). Pick any region, ruleset (`rp`, `normal`/PvE, `pvp`, `rppvp`) and faction (`alliance`, `horde`, `neutral`); markets not yet in `data.json` are fetched from Umbral Market automatically on selection. Pick a character level, click a profession to view its rank requirements and recipe steps, and use
**From skill** / **To skill** for partial ranges. From/To skill apply to the selected plan **and
to every profession total in the sidebar list**. The planner exports `wpc_load`, `wpc_list`,
`wpc_plan`, `wpc_free`, `wpc_resolve_set`, `wpc_apply_catalog`, `wpc_apply_prices`, and
`wpc_snapshot` plus the `blood_alloc`/`blood_free` scratch helpers documented in `blood guide ffi`;
responses are JSON and the page shows the same estimate assumptions and Umbral Market attribution
as the CLI. Recipe and reagent names in plan steps link to their
`https://umbralmarket.com/forever/item/{id}` pages when they have an item id, and hovering/focusing
them shows an in-game-style tooltip (icon, quality, item lines, and vendor sell price) loaded on
demand from Umbral Market's `/item/{id}/tooltip` endpoint and cached in the browser. Each recipe
step lists the **total** quantity of each reagent for whole crafts (expected crafts rounded
up to a full number), and a **Reagents to buy** table totals those quantities across all steps after
subtracting products crafted by earlier steps (leftover reuse; the table shows what still has to be
bought). Each step also shows **Leftover savings** from products used by that step, and the plan
header/sidebar totals include the net reuse saving.
The **Total − vendor** column next to Step total subtracts the minimum recovery from vendoring the
items produced by those whole crafts (vendor sell price × product quantity × crafts) from the step
total, showing green when the step profits; the plan header and each sidebar profession row also
show the overall `(net …)` total in parentheses next to the total. Item details and vendor prices
load on demand in a bounded queue and need network access. Recipe cost `trainer` means the recipe
is taught by a trainer;
trainer/book/quest rank fees are included in the plan total.

The snapshot contains only the markets currently stored in its `markets` array. Use the CLI or the
page's **Refresh from Umbral Market** button to add/update markets. Manual/browser refreshes share a
one-hour cooldown per ruleset/faction/region market (stored in browser `localStorage`, so reloading
the page does not bypass it); the button is disabled until the cooldown expires. Rebuild `planner.wasm` only when the
Blood planner/merge code changes. The old seed skill model is supported in the same snapshot and
rendered by the page. Because `data.json` contains a full price snapshot, note the Umbral Market
rule against re-publishing the data as your own price feed or API if you deploy this publicly.

## Development

```sh
blood check main.blood store.blood wasm.blood main_tests.blood
blood lint main.blood store.blood wasm.blood main_tests.blood
blood test
```

## Files

| File | Purpose |
|---|---|
| `main.blood` | CLI, Umbral Market + EverlookDB/Forever Data recipe metadata fetch, pure recipe planner, pricing, formatting |
| `store.blood` | Shared JSON snapshot store, seed/AH/catalog merge, stats and freshness (used by CLI and wasm) |
| `wasm.blood` | WebAssembly (`wasm32-unknown-unknown`) exports for the web UI (planner + API response merge) |
| `main_tests.blood` | Native tests: store round-trip, seed, validation, pricing, filters, ranks/gates, currency, recipe parsing, sync/plan, ranges, freshness, HTTP, web snapshot/wasm exports |
| `web/` | Static web interface: `index.html`, `style.css`, `app.js`, built `planner.wasm`, and the shared `data.json` snapshot |
| `package.blood` | Manifest (`http` + grants, `wpc_*` exports), version `0.4.0` |
| `package.lock` | Locked dependency versions |
| `README.md` | This document |

## License

MIT
