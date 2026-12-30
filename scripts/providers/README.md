# Data providers

The website never talks to a price API directly. `scripts/fetch-data.mjs` calls one
provider module, validates the result, and writes `data/prices.json`, which the
browser loads. To switch sources you only change the provider — the UI and the
prediction logic stay the same.

## Contract

A provider is a module in this folder exporting:

```js
export async function fetchPrices({ apiKey }) { ... }
```

that resolves to:

```jsonc
{
  "generatedAt": "2026-09-13T21:00:00Z",
  "source": { "id": "eia", "name": "...", "url": "...", "cadence": "weekly", "note": "..." },
  "grades": {                     // which fuels this file carries; keys match js/regions.js (GRADES)
    "regular": { "name": "Regular", "lead": "rbob", "outlook": "regular" },
    "diesel":  { "name": "Diesel",  "lead": "ulsd", "outlook": "diesel" }
  },
  "areas": {
    "STX": {                      // area ids must match js/regions.js (AREAS)
      "name": "Texas",
      "kind": "state",            // national | metro | state | region
      "padd": "R30",              // region used for the outlook and as the fallback area
      "prices": {
        "regular": { "weekly": [ { "date": "2026-09-07", "price": 3.618 } ],   // oldest → newest
                     "daily":  [ { "date": "2026-09-12", "price": 3.62 } ] },  // optional; preferred when present
        "premium": { "weekly": [ ... ] }
        // a grade missing here makes the UI fall back to the area's padd, then NUS
      }
    }
  },
  "outlook": {                    // monthly forecast, $/gal, by outlook family then padd id
    "regular": { "R30": [ { "month": "2026-10", "price": 3.59 } ] },
    "diesel":  { "NUS": [ { "month": "2026-10", "price": 3.95 } ] }
  },
  "wholesale": {                  // daily spot prices, oldest → newest; points may carry "est": true
                                  // (filled from NYMEX futures after EIA's latest posting — see futures.mjs)
    "wti":  [ { "date": "2026-09-09", "price": 97.26 } ],       // $/bbl (optional)
    "rbob": [ { "date": "2026-09-09", "price": 3.289 } ],       // $/gal, required (leads gasoline)
    "ulsd": [ { "date": "2026-09-09", "price": 3.221 } ]        // $/gal, optional (leads diesel)
  }
}
```

Prices are dollars per gallon. Every area needs `prices.regular` with at least 8
points; other grades are optional per area.

## Adding a paid / daily provider later

1. Create `scripts/providers/<name>.mjs` implementing `fetchPrices`. If the API gives
   station-level or daily state prices, aggregate them per area and fill `daily`
   (keep `weekly` too if you have it — the chart and model use whichever is present).
   You can keep calling the EIA provider for `outlook` and `wholesale` and merge the
   results — see `eia.mjs` for the requests.
2. Add any new area ids to `js/regions.js` (`AREAS`, and the `STATES` map so
   geolocation and the state dropdown find them).
3. Put the API key in a repository secret and pass it through in
   `.github/workflows/update-data.yml` (add an `env:` line next to `EIA_API_KEY`).
4. Set the repository variable `DATA_PROVIDER=<name>` (Settings → Secrets and
   variables → Actions → Variables). The next scheduled run switches over; no code
   changes to the site are needed.

Candidate sources when you're ready to spend money: CollectAPI gas prices (state-level,
daily, small free tier), OPIS/GasBuddy commercial feeds (station-level).

## EIA reliability fallback

The default EIA provider still uses the API first. If EIA replies with
HTTP 403, 429, or 5xx, or the request fails/times out, the provider starts
a fresh fetch from the official
[EIA bulk downloads](https://www.eia.gov/opendata/bulk-downloads.php).
It streams the Petroleum and Short-Term Energy Outlook ZIP archives,
retaining only the matching retail, spot, and outlook series. No EIA API
key is needed for the downloadable archives. Normalization, NYMEX
estimation, prediction, and output schema remain the same; the result
records `source.transport` ("api" or "bulk").

The fallback checks current coverage (all three gasoline grades across
29 areas, the 11 published diesel areas, all three wholesale series and
the regional/national outlooks), units, and freshness before publishing.
If the alternate data is stale or incomplete, the update fails and
the previous published snapshot stays in place. HTTP 400/401 do not
automatically switch sources: inspect invalid requests or credentials.
Errors avoid printing the API key or the raw API response.

Set the Actions repository variable `EIA_BULK_ONLY=1` to deliberately use
the official bulk data without requesting the API; remove or set it to
`0` to restore the API-first behavior. A read-only smoke test (Ubuntu,
Node 24 and `unzip`) can be run without publishing:

```sh
out="$(mktemp -d)"
cp data/prices.json data/verdict-history.json "$out/"
EIA_BULK_ONLY=1 OUTPUT="$out/prices.json" HISTORY="$out/verdict-history.json" FEEDS_DIR="$out" node scripts/fetch-data.mjs
OUTPUT="$out/prices.json" node scripts/check-health.mjs
rm -rf "$out"
```

Run `node --test scripts/test-predict.mjs scripts/test-eia-bulk.mjs` for
the offline tests. The read-only Verify EIA provider PR workflow also
runs a live bulk smoke test; it does not commit data or deploy the site.
The bulk downloads are larger than the filtered API (roughly 60 MB
compressed for the two files combined), so each archive is downloaded
only once per refresh.
