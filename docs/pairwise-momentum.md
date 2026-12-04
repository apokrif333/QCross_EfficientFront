# Pairwise Momentum Stability

The Live tab «Устойчивость парного Momentum» studies every unordered pair in
one selection of 2–15 instruments. It uses validated USD monthly total-return
series with reinvested distributions. All pairs share one contiguous calendar
panel. The end date is limited to the last completed month with data for all
selected assets. Full-history and interval results show the actual evaluation
dates. Missing months within the common panel require correcting the series or
choosing another period.

Every lookback from 1 to 36 uses the same 36 months of warm-up. Where possible,
warm-up uses the immediately preceding common history before the selected start.
At the end of each month the larger cumulative total return sets the holding
for the following month. Ties retain the holding. A tie at the very first entry
uses the first instrument in ascending ID order. All intervals use the same
continuously calculated signals. Each interval starts with $1 and its own tax
basis on the first evaluated month. Intervals contain whole blocks of the chosen
length from the first evaluation month. The final shorter remainder contributes
to the full-history result.

Net statistics use QCross's self-financing simulator, an initial purchase fee,
and annual net realized gains with average cost. The simulation trades the
next-month target after a signal change and uses the actual calendar months for
tax settlement. Turnover is the annualized two-sided trade notional divided by
pretrade NAV, excluding the initial purchase. Sharpe and Sortino use the
configured fixed annual risk-free rate converted to monthly terms. The study
uses nominal returns. A total loss leaves zero wealth for the remainder of its
evaluation path. The time shares describe the target signals in that case.

Timing Premium is `12 × (mean(gross momentum returns) − mean(static monthly
returns))`. The static portfolio uses monthly rebalancing at fixed weights equal
to the fractions of the evaluation months assigned to each asset. The weights
use the complete sample, so the static reference is a retrospective diagnostic.
The plateau keeps each positive Timing Premium within the specified distance of
its pair's maximum. The default distance is 0.5 percentage points. Individual
cells remain separate, and all pairs or pair–interval combinations enter the
coverage denominator. The summary's medians are across full-history pairs.

Random Market starts from a completed historical job and reuses its exact
dated data panel, including warm-up. It uses 500 permutations with PCG64 seed 42.
Each draw permutes whole rows jointly and recalculates all 36 signals, full and
interval Timing Premium, plateaus, and the best common MOM. The best MOM
maximizes coverage, with ties decided by larger median Timing Premium and then
shorter lookback. Net performance is displayed for historical paths. The two
random statistics use gross Timing Premium and are independent of trading costs.
The empirical percentile is the share of draws at or below the historical
value, including ties. Each comparison also reports a one-sided permutation
p-value, `(1 + count(random statistic >= historical statistic)) / (N + 1)`.
If all draws tie the historical value, the percentile is 100% and the p-value is
1. Pairs that share assets are dependent. The distributions describe the
chosen permutation null and sample, with no separate tests that count the pairs
as independent observations.

The same draws also provide `fixed_lookbacks` for MOM 1–36, with each
period's 500 Timing Premium values, historical value, mean, median,
population standard deviation, P5, P95, positive share, plateau share,
empirical percentile and p-value. Within a draw, Timing Premium for a period is
the median across pairs, or across pair–interval combinations in the pooled
view. With one pair the median is that pair's value. A period enters a draw's
fixed-lookback plateau if the median is positive and within the configured
tolerance of that draw's highest median. The original maximum pair coverage
still uses the per-pair plateaus. Changing the histogram's MOM uses the saved
samples. Fixed-period p-values are unadjusted for retrospective selection of
lookbacks or pairs.

`POST /api/v1/analytics/pairwise-momentum` accepts instrument IDs, dates,
`interval_years`, `plateau_tolerance`, `transaction_fee_rate`,
`capital_gains_tax_rate`, and `risk_free_rate`. `POST
/api/v1/analytics/pairwise-momentum-random` accepts `historical_job_id` from that
run. Both return standard job status and result URLs. The two results share a
`sample_sha256` and have independent execution progress.

## Temporal Stability

The «Устойчивость во времени» section starts from a completed Pairwise
Momentum job and uses its instruments, dates, plateau tolerance and costs.
Evaluation windows contain exactly 60, 120 or 240 months. The first starts
after 36 common months of warm-up. Non-overlapping windows advance by their
length and rolling windows advance by 12 months. The charts omit a trailing
partial window.

Each window uses the 36 common months immediately preceding its start to
generate signals. Only investment months enter the statistics. The first
signal in a window uses the ascending-ID tie rule if the returns are equal.
The window starts with its own initial capital and tax basis. The heatmaps
show coverage and median gross Timing Premium across all pairs. The latter
includes negative values on a symmetric scale centered at zero. Coverage
ties use median Timing Premium and then the shorter lookback.

The selected MOM period applies to every window. Net CAGR delta subtracts
the after-cost CAGR of each pair's diagnostic monthly rebalanced reference
from the after-cost CAGR of its Momentum path, then takes the median of those
paired differences. Reference weights are the within-window time shares.
Both paths use the same calendar-aware simulator, commission and tax.

The per-window Random Market Test permutes the rows of that window and its
36 warm-up months together. Each of the 500 permutations recalculates all 36
lookbacks and their plateaus for the maximum coverage statistic. The median
Timing Premium statistic uses the same selected MOM in every permutation
and on the historical window. Overlapping windows and pairs sharing assets
are dependent. P5 and P95 across pairs describe dispersion in each window.

`POST /api/v1/analytics/pairwise-momentum-temporal` accepts
`historical_job_id`, `horizon_years` (5, 10 or 20), `window_mode` (`disjoint`
or `rolling`) and `lookback` (1–36). Defaults are 10 years, disjoint and
10 months. The existing Random Market endpoint also accepts a
`temporal_job_id` and a zero-based `interval_index` together with the original
`historical_job_id` for a window-specific run.
