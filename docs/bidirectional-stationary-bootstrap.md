# Bidirectional Block Cross-Validated Stationary Bootstrap

Live Bootstrap uses `bidirectional_block_cv_stationary_bootstrap_v1`. The UI defaults are 500 generations, 4 folds, an expected block length of 12 months, and seed 42. Odd generation counts are valid.

**Generate Bootstrap Samples** saves Train and Validation indices for each generation and Fold. The cache is keyed by the nominal historical asset data, effective calendar and Bootstrap settings. Packs contain a compact `uint16` index matrix and JSON metadata. The server persists them under `data/cache/bootstrap-samples` by default. The directory is configurable with `BOOTSTRAP_SAMPLES_DIR`.

**Run Bootstrap Analysis** reads the pack for the current settings. Weights, control strategies, fees, taxes, rebalancing and estimator settings can change between runs. Each analysis uses the latest settings and keeps the pack's effective calendar. If the new hedge cannot cover that period, generate samples on the new common period. Changes to the underlying panel, generation count, folds, block length or seed require checking the cache for a matching pack through the Generate button. After reopening the page, Generate can recover an identical existing pack from disk. Snapshots saved by the split workflow refer to the server's sample ID for Live replay.

The engine applies `one_sided_folds()` to the aligned historical panel first. Each fold draws a synthetic Train and Validation independently, with geometric blocks and circular wrapping within its own source interval. Joint row indexing preserves asset, hedge and BIL alignment in the selected Nominal/Real basis. Source indices are disjoint between Train and Validation in the same fold. The original Validation blocks cover the full panel in chronological block order. A two-fold configuration therefore needs at least 240 months. Each fold requires 120 Train and 60 Validation months. CV Linear also checks the eligibility of each inner split before the job starts.

At 608 months, 4 folds and 500 generations, the result uses 2,000 synthetic Train sets and 2,000 synthetic Validation blocks. The Train lengths are 456, 304, 304 and 456 months and each Validation block is 152 months. Each selected objective is fitted 2,000 times. Each generation's Validation blocks are concatenated in source block order, yielding 500 paths of 608 months each.

Each fit estimates moments from its synthetic Train. CV Linear jointly selects the shrinkage target (identity or diagonal) and intensity using Gaussian likelihood on inner validation splits entirely within that Train. The asset and BIL differential models each use their own inner search when BIL varies. A constant risk-free series shifts the mean and permits exact reuse of the same Train covariance. Run Bootstrap Analysis measures the current portfolio's realized net volatility on each Train and uses it as the budget for maximizing return on that Train. This also applies when the current portfolio is passive. The ex-post Validation frontier is a descriptive reference.

The simulator starts once per path. At a change of optimized fold weights it trades from the current positions before the next month's return. The cost enters the return for the month ending at that boundary. A coincident calendar rebalance or tax close uses the same execution. Managed and passive portfolios keep their existing policies throughout and have no fold boundary trades triggered by the split. Wealth, peaks, signal history, rebalance calendar, tax basis and realized gain therefore span the full Validation. The tax calendar follows the original panel's month positions. It neither follows the source months in the draw nor resets at fold boundaries. Each synthetic Train keeps its own tax calendar starting at the corresponding original Train month. Annualized commissions and paid tax use NAV immediately before each event, then multiply by 12 divided by path length.

Each distribution has one observation per full Validation and exposes availability by metric. A failed fit prevents an optimized path for that generation. Valid user paths and passive comparisons remain available. Weight summaries pool fold weights from successful generations. These weights describe separate fits. Trend and TV sensitivity each run as an optional follow-up on the retained concatenated indices. Every parameter setting uses the same draws and reports a matching Validation fingerprint. Both TV modes carry their lookback history across fold boundaries. These sweeps are retrospective sensitivity analyses.

The response includes source fold bounds, per-generation fold lengths, unique counts, overlap, hashes, estimator parameters and optimization statuses. `bootstrap_generation()` builds the exact arrays from the versioned seed tuple `[seed, generation, fold, side]`, using PCG64, zero-based generation/fold IDs and side 0 for Train or 1 for Validation. The stored fingerprints verify those indices. Sensitivity reads the Validation portion of the same pack.

Old snapshots keep their original values and carry a legacy-methodology notice. Snapshot comparisons distinguish the two methodologies. Resampled Frontier keeps its existing shared risk-aversion weight averaging on full-panel resamples. Its scenario cache belongs to that methodology and cannot consume the new fold Validation paths.

Bidirectional CV sometimes trains on periods later than the holdout and can reuse one fold's holdout period in another fold's Train. Resampling stays within the corresponding fold interval, but the stitched result is a synthetic scenario rather than a chronological walk-forward out-of-sample history. Five hundred generations represent five hundred synthetic scenarios, not independent historical experiments.

## Benchmark

Local comparison against the previous implementation at `250dd11` on a synthetic 608-month, three-asset panel (seed 2026, means 0.008/0.004/0.006, standard deviations 0.04/0.02/0.03). Each run used seed 42, 12-month blocks, GMV and Max Sharpe, one numerical thread, and no user portfolio.

| Estimator | Generations | Previous | Bidirectional K=4 | Complete generations per objective |
| --- | ---: | ---: | ---: | ---: |
| Sample | 500 | 10.02 s | 20.22 s | 500 / 500 |
| CV Linear | 25 | 0.56 s | 1.18 s | 25 / 25 |

The timings describe these inputs. Active controls, variable BIL and additional assets or folds add work. CV Linear evaluates the same candidate likelihoods across the intensity grid with batched linear algebra. Estimates are never shared across synthetic Train sets.
