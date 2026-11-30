# Portfolio controls

Requests default to `portfolio_controls.mode=none`. Enabled controls require an
explicit original portfolio and a separate 100% hedge. The original optimizer
universe remains limited to 15 instruments. Hedge instruments are aligned once,
before Nominal/Real conversion, and history shortening is reported. The special
hedge ID `BIL_REFERENCE` uses the validated historical monthly USD BIL series.

SMA, Momentum and Downside Volatility signals use nominal asset returns in both
reporting modes. Real mode applies the monthly inflation adjustment to portfolio
and hedge performance. Historical runs and sensitivity sweeps use the same
signal convention, including on resampled months.

## Target Volatility

`mode=downside_vol` uses a single annual `target_annual` in `(0, 10]` as a decimal
fraction and a single integer `lookback_months` in `[1, 24]`. Both TV modes use
`sqrt(12 * mean(min(r, 0)^2))`, with positive-return months contributing a zero to
the mean. Warm-up keeps the original target weights. Signals use completed
monthly observations and set the weights for the following month. Zero downside
gives full exposure.

**Portfolio TV** (`tv_mode=portfolio`, the default for old requests) measures
downside on monthly returns of the fixed strategic allocation. It scales all
strategic weights together and sends the released capital to the hedge. Its
existing rounding rule keeps the nearest 10 percentage points of exposure,
with half steps rounded up. A raw 85% exposure becomes 90%. The signal history
reports `raw_alpha` and rounded `alpha`. `destination=hedge` is the only
redistribution setting for Portfolio TV.

**Per-Asset TV** (`tv_mode=per_asset`) calculates downside individually for each
strategic asset using the same target and lookback. It retains
`strategic_weight * min(1, target / downside)` without exposure rounding and
recomputes from the strategic allocation every month. `asset_signals` reports
each strategic asset's downside and exposure coefficient `alpha` before
redistribution. The hedge sleeve follows its configured weights.

- **Hedge Portfolio** (`destination=hedge`, the default) sends all released
  capital to the hedge. Eligible strategic assets keep their starting weights.
- **Remaining Assets** (`destination=remaining`) allocates released capital
  in proportion to the original strategic weights of assets whose downside is
  at or below the target. With no eligible strategic weight it uses the hedge.

Calendar or threshold rules apply when target weights stay the same. At month
end, the self-financing simulator combines the strategic and hedge weights of
overlapping instruments and executes one set of net trades. The same execution
handles a simultaneous tax close and rebalance, including commissions and
annual net realized capital gains using average cost basis.

Per-Asset TV controls asset exposures. Total portfolio volatility still depends
on asset volatilities, correlations and the final allocation. The downside
target offers no guaranteed limit on future volatility. Remaining Assets can
concentrate capital in assets with low recent downside, which can still realize
high future volatility. The hedge portfolio also contributes investment risk.

Results retain original metrics. `portfolio_controls` contains baseline and
controlled paths, costs, weights and signals. CV adds separate per-validation
comparisons, with signals restarted within each fold. Bootstrap uses the exact
existing sampled indices and returns all comparisons as
`portfolio_control_samples`. Joined Bootstrap Validation carries holdings and
the lookback history across every fold boundary. Bootstrap retains its original training and paired
comparison definitions. CV with controls enabled uses the controlled Validation
path as the user comparator. Its My Portfolio objective and paired optimizer
use the controlled Train path's realized annual volatility after fees and taxes as their
risk budget, with warm-up restarted within that Train interval. Validation
observations never enter that budget. An unattainably low budget is reported
as `risk_infeasible`, not replaced by another objective. Reference fingerprints include the
joint original/hedge matrix and configuration. Legacy requests remain mode none.

## SMA / Momentum

`mode=trend` requires `trend.destination` (`remaining` or `hedge`) and per-original
asset `trend.asset_rules`: indicator `disabled`, `sma` or `momentum`, and integer
`lookback_months` 1–36. Missing rules are disabled. During warm-up assets remain
active. SMA uses the last L completed month-end TRI values including the current
one; equality is active. Momentum compares current TRI against L months earlier,
with the initial index at t=0. Zero momentum is active. Log TRI calculations
avoid cumulative-index overflow. A permanently zero TRI is inactive once ready.

Remaining mode normalizes active original target weights proportionally. Hedge
mode retains each active original target and routes the excluded target mass
to the common hedge. With no active original positions, either mode uses the
specified hedge. Reentry restores permitted target allocations. An asset may be
excluded from the original sleeve and still held through the hedge. Original
and hedge assets are combined by instrument ID; `BIL_REFERENCE` is resolved to
the actual BIL instrument ID before aggregation, including overlapping aliases.

The control signal is a month-end target change, not an intramonth stop. It
does not guarantee a volatility cap or future improvement. Execution occurs
once on the aggregate target, with the existing annual/calendar/threshold rule
applied to the permitted allocation. No terminal trade is made without a
following observation.

## Requests and output

```json
{
  "instrument_ids": [1, 175, 243],
  "user_weights": {"1": 0.6, "175": 0.2, "243": 0.2},
  "return_basis": "real",
  "risk_free_source": "historical_bil",
  "transaction_fee_rate": 0.001,
  "portfolio_controls": {
    "mode": "trend",
    "hedge_weights": {"BIL_REFERENCE": 1.0},
    "trend": {
      "destination": "hedge",
      "asset_rules": {"1": {"indicator": "momentum", "lookback_months": 12}}
    }
  }
}
```

Use the trend request with Frontier, CV or Bootstrap. Rebalancing Optimization
supports passive portfolios and both TV modes. Preview performs hedge alignment
and reports any shortening. For Per-Asset TV use this control object:

```json
{
  "mode": "downside_vol",
  "hedge_weights": {"BIL_REFERENCE": 1.0},
  "downside_vol": {
    "tv_mode": "per_asset",
    "destination": "remaining",
    "target_annual": 0.09,
    "lookback_months": 12
  }
}
```

The compact editor is next to original weights. It has exactly three modes and
a common searchable hedge editor. Results show both gross/net paths, statistics,
actual combined holdings, desired original/hedge fractions and monthly signals.
CV tables and Bootstrap distribution summaries keep the controlled comparison
separate from the original trained portfolio comparison. Trade logs disclose
entries, exits, policy events and aggregate executed asset notionals.

TV sensitivity evaluates Portfolio TV and both Per-Asset TV destinations over
the same data. One sweep varies the common lookback from 1 to 24 months while
holding the request target fixed. The other varies the common target by factors
of 0.5, 0.75, 1, 1.25, 1.5 and 2 at the request lookback, respecting the API
maximum. Historical jobs report full-period statistics with passive and, when
available, selected Efficient Frontier benchmarks. Bootstrap sensitivity reports
medians for the original joined Validation scenarios, with passive and optimized
benchmarks from the same scenarios. Both views offer gross and net CAGR, maximum
drawdown and realized annual volatility. The sweeps are diagnostics and do not
select parameter values for the main calculation.

SMA/Momentum sensitivity evaluates lookbacks from 1 to 36 months for the whole portfolio and
for eligible individual assets. The whole-portfolio run applies the lookback
to all active rules. It keeps the selected indicators, fees, hedges and weights.
Gross and Net views use saved scenario statistics.

In Stationary Bootstrap, the separate Sensitivity job reuses the same joined
Validation paths across all lookbacks. Each simulation warms up once at the
start of the path. The chart shows density clouds for CAGR against drawdown or
volatility. The table compares lookbacks on matched generations and marks
Pareto-efficient periods. See [the Bootstrap methodology](bidirectional-stationary-bootstrap.md).

## Target Volatility benchmark

Run `python -m scripts.benchmark_target_volatility` from the repository root.
The local benchmark used one numerical thread, 240 synthetic months, four
strategic assets plus BIL, 0.20% transaction fees and a 15% capital gains tax.
The three full Bootstrap runs used 100 identical Validation scenarios, four
folds and the GMV objective with the paired comparison enabled. The sensitivity
engine evaluated 87 TV settings and one passive benchmark per scenario.

| Run | Elapsed |
| --- | ---: |
| Historical sensitivity | 0.034 s |
| Bootstrap Validation sensitivity, 100 scenarios | 1.078 s |
| Full Bootstrap, Portfolio TV | 10.650 s |
| Full Bootstrap, Per-Asset TV → Hedge Portfolio | 16.612 s |
| Full Bootstrap, Per-Asset TV → Remaining Assets | 18.072 s |

## Historical verification of the controls implementation

The remote main inspected before implementation was
`d316e451c4b47fae292e58def7b6f25bbcdd6ecc`. The first stage was committed as
`938a707` after targeted downside/API/simulator tests and UI tests/build passed.
The second commit adds trend routing, sensitivity and further integration checks.

Final verification commands:

```powershell
.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider --tb=short
.venv\Scripts\python.exe -m ruff check app tests
.venv\Scripts\python.exe -m ruff format --check app tests
# ui working directory:
npm.cmd test
npm.cmd run build
npm.cmd run format:check
$env:PLAYWRIGHT_CHANNEL='chrome'; npm.cmd exec playwright test
```

The controls-specific backend tests cover exact scaling, warm-up, zero downside,
SMA/Momentum timing, routing, reentry, overlapping net trades, original/BIL ID
deduplication, external hedge alignment and shortening, Real and Nominal API
jobs, all four covariance methods, fingerprints and unchanged Bootstrap outcomes.
UI tests cover exclusive controls, hedge validation and actual sensitivity data.
Browser tests import an actual synthetic simulator snapshot and render its 35
WebGL sensitivity points. No live market observations or production DB were
modified. Five Live browser scenarios require a connected backend and are skipped.

A local synthetic 240-month / three-asset benchmark with one numerical thread,
0.1% commissions and Momentum control completed 500 Bootstrap datasets in
18.070 seconds, including 250 paired comparisons, 500 controlled comparisons
without failures and 35 full-history sensitivity points. This is a local
measurement, not a production runtime guarantee; worker limits are unchanged.

Observed final checks: backend **468 passed**, 1 symlink-permission skip and 1
opt-in network test deselected (243.14 seconds). An additional controls and
Resampled Frontier provenance run passed all 29 tests. Frontend **53 passed**;
TypeScript/Vite build and Prettier passed. Full Chrome suite: **12 passed**, 5
Live scenarios skipped. Ruff lint passed and 122 Python files passed formatting.
Existing upstream deprecation/solver-accuracy and Plotly bundle-size warnings
remain; no failing final checks or production deployment is claimed.

## Changed files across both commits

```text
README.md
app/analytics/bootstrap.py
app/analytics/control_loader.py
app/analytics/models.py
app/analytics/portfolio_controls.py
app/analytics/portfolio_simulator.py
app/analytics/provenance.py
app/analytics/rebalancing.py
app/api/routes/frontier.py
app/schemas/frontier.py
app/schemas/portfolio_controls.py
docs/analytics-api.md
docs/analytics.md
docs/portfolio-controls.md
docs/rebalancing-engine.md
docs/rebalancing-optimization.md
tests/analytics/test_portfolio_controls.py
ui/e2e/rebalancing.spec.ts
ui/src/App.tsx
ui/src/components/ControlResults.tsx
ui/src/components/PortfolioControls.tsx
ui/src/lib/validation.ts
ui/src/test/portfolioControls.test.tsx
ui/src/test/rebalancingFixture.ts
ui/src/types.ts
```
