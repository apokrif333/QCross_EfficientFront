# MSCI monthly index data

The MSCI source covers the 36 approved codes in `app/ingestion/msci/catalog.py`.
Validated USD Gross Total Return index levels are converted to monthly simple
returns in the existing database. The MSCI code is the source identifier.
Each observation records its source segment, while the series records the
official name, launch date and optimization currency when supplied.
Europe Minimum Volatility uses `700999`, the EUR-optimized index, with
official returns reported in USD. Its user-selected early archive is the
Europe Minimum Volatility (EUR) file. Archive levels are rebased at the join.
An exact match with the labeled source establishes the archive's NETR variant.

## Inventory and import

Run the read-only inventory against the archive and the existing code workbook.
The default report is `data/reports/msci-import.json`, accompanied by per-index
and per-region CSV summaries. The archive inventory records file names,
candidate dates and explicit currency or return type where available.

```powershell
qcross msci --archive "<archive-directory>" --catalog "<MsciAllIndexesCodes.xlsx>"
```

To import, add `--official-dir "<authorized-export-directory>"`. Use MSCI Excel
or CSV exports with the official index names and explicit USD and GRTR metadata.
For an export known to have been generated with those settings, a filename ending
in `_USD_GRTR` can carry the declaration. The minimum-volatility optimization
currency printed in the index title is separate from this declaration.

Archives are joined only when they have at least 36 consecutive overlapping
monthly returns, agree within the precision of the levels, and contain a
continuous extension up to the official level anchor. Explicit NETR, PRTR and
non-USD archives stay out of the validated database. Region coverage is
calculated from the intersection of actual monthly return dates for all six
indexes.

The explicit files in `USER_APPROVED_ARCHIVES` are user-selected proxies
for the early segment. They still need a continuous extension to the
official anchor and a sufficient overlap for diagnostics. Their differences
from the official series are reported alongside the approval, and analytics
identifies periods using a proxy. An exact match with a labeled source can
establish the proxy's return variant, including NETR. The official series
remains USD GRTR throughout its available period.

## Authorized automated feed

MSCI's public legal notice requires permission for automated extraction and
populating a database. Configure `MSCI_REMOTE_ENABLED=true` only for an
authorized feed. Set `MSCI_ENDPOINT` if the provider has specified a different
URL implementing the index-level export contract. An optional
`MSCI_BEARER_TOKEN` may be supplied through the environment. For the first
load, run the inventory command with `--download` in place of `--official-dir`.

For an index with an official name already verified and stored, the default
JSON endpoint `getLevelDataForGraph` validates the index code, currency and
return type from the response. Provider error codes and messages appear in
the report. When no trusted name is stored, the importer uses the Excel
export to validate the name on first import.

With the Excel endpoint, the first uncached download opens the public
`https://app2.msci.com/products/index-data-search/` page in the same HTTP
session used by `downloadLevelData`.
The request count includes this one initialization request. A fully cached run
issues no requests. A separately configured endpoint is called directly.
Each historical request covers one index, with a six-second minimum interval
between requests. This gives each index its own available start date. Network
errors identify the index and the failing request.
The default request starts on `1997-01-01`, the earliest calculation date
accepted by MSCI. Available start dates vary by index. A January 1997 level
supports the first monthly return in February unless the archive supplies an
earlier level. Use `--download --start-date` to select a different window.

After the initial import, the existing monthly refresh checks for missing MSCI
observations from the fifth of each month. The request includes the preceding
month's level and requests each missing code separately. Starting another process
shares the existing refresh lock. Successful raw responses and checkpoints are
kept under `data/cache/msci`. The reports and the database are also local
runtime files and must be kept private.

Provider references

- [MSCI index-level search](https://www-cdn.msci.com/web/msci/index-tools/end-of-day-index-data-search)
- [MSCI Index API](https://developer.msci.com/apis/index-api)
- [MSCI Notice & Disclaimer](https://www.msci.com/legal/notice-and-disclaimer)
