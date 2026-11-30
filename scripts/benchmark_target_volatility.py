"""Benchmark all TV strategies on identical, reproducible monthly paths."""

import argparse
from time import perf_counter

import numpy as np
import pandas as pd
from threadpoolctl import threadpool_limits

from app.analytics.bootstrap import analyze_bootstrap, bootstrap_generation
from app.analytics.models import ReturnPanel
from app.analytics.portfolio_controls import downside_sensitivity
from app.analytics.splitting import bootstrap_folds


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--months", type=int, default=240)
    parser.add_argument("--draws", type=int, default=100)
    args = parser.parse_args()
    assets = ["A", "B", "C", "D", "BIL"]
    returns = np.random.default_rng(2026).normal(
        [0.006, 0.005, 0.008, 0.004, 0.002],
        [0.04, 0.03, 0.06, 0.02, 0.001],
        (args.months, len(assets)),
    )
    frame = pd.DataFrame(
        returns, columns=assets, index=pd.period_range("1974-04", periods=args.months, freq="M")
    )
    panel = ReturnPanel(frame[assets[:-1]], assets[:-1], control_returns=frame)
    panel.control_config = {
        "mode": "downside_vol",
        "hedge_weights": {"BIL": 1.0},
        "downside_vol": {
            "target_annual": 0.06,
            "lookback_months": 12,
            "tv_mode": "per_asset",
            "destination": "remaining",
        },
    }
    panel.simulation_options = {
        "transaction_fee_rate": 0.002,
        "capital_gains_tax_rate": 0.15,
        "rebalancing_interval_months": 12,
    }
    weights = dict.fromkeys(assets[:-1], 0.25)
    splits = bootstrap_folds(args.months, 4, "sample")
    indices = np.array(
        [
            np.concatenate([v for _, v in bootstrap_generation(splits, 7, 42, draw)])
            for draw in range(args.draws)
        ]
    )
    print(
        f"{args.months} months, 4 strategic assets + BIL, 0.20% fee, 15% tax, one numerical thread"
    )
    with threadpool_limits(limits=1):
        for sample in (None, indices):
            started = perf_counter()
            result = downside_sensitivity(panel, weights, sample_indices=sample)
            elapsed = perf_counter() - started
            print(
                f"{result['scope']}: {result['iterations']} scenarios x "
                f"{len(result['points']) + 1} paths (includes passive), {elapsed:.3f}s"
            )
            if result["validation_sample_fingerprint"]:
                print(f"Validation SHA-256: {result['validation_sample_fingerprint']}")

        fingerprint = result["validation_sample_fingerprint"]
        for mode, destination in (
            ("portfolio", "hedge"),
            ("per_asset", "hedge"),
            ("per_asset", "remaining"),
        ):
            panel.control_config["downside_vol"].update(tv_mode=mode, destination=destination)
            started = perf_counter()
            result = analyze_bootstrap(
                panel,
                user_weights=weights,
                bootstrap_iterations=args.draws,
                objectives=["gmv"],
                transaction_fee_rate=0.002,
                capital_gains_tax_rate=0.15,
            )
            elapsed = perf_counter() - started
            assert result["status"] == "complete"
            assert result["validation_sample_fingerprint"] == fingerprint
            print(f"bootstrap/{mode}/{destination}: {elapsed:.3f}s", flush=True)


if __name__ == "__main__":
    main()
