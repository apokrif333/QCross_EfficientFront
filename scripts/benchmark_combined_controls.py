"""Benchmark combined management on a reproducible 608-month synthetic panel."""

from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import numpy as np
import pandas as pd
from threadpoolctl import threadpool_limits

from app.analytics.bootstrap import analyze_bootstrap
from app.analytics.bootstrap_samples import (
    generate_bootstrap_samples,
    history_sha256,
    read_indices,
    sample_spec,
)
from app.analytics.combined_controls import combined_sensitivity
from app.analytics.models import ReturnPanel
from app.schemas.portfolio_controls import PortfolioControls


def main():
    months, draws, folds = 608, 200, 10
    rng = np.random.default_rng(2026)
    names = list("ABCDEF")
    factor = rng.normal(0.004, 0.022, months)
    values = rng.normal(0.003, 0.033, (months, len(names))) + factor[:, None]
    frame = pd.DataFrame(
        values, index=pd.period_range("1974-01", periods=months, freq="M"), columns=names
    )
    hedge = rng.normal(0.0025, 0.005, months)
    panel = ReturnPanel(frame, names, control_returns=frame.assign(hedge=hedge))
    panel.control_config = PortfolioControls.model_validate(
        {"mode": "trend_tv", "hedge_weights": {"hedge": 1}}
    ).model_dump()
    weights = dict.fromkeys(names, 1 / len(names))
    with TemporaryDirectory() as folder, threadpool_limits(limits=1):
        spec = sample_spec(
            panel,
            history_sha256(panel),
            bootstrap_iterations=draws,
            cv_folds=folds,
            expected_block_length=7,
            seed=42,
        )
        start = perf_counter()
        generate_bootstrap_samples(None, directory=folder, spec=spec)
        path = Path(folder, spec["sample_id"], "indices.npy")
        print(
            f"Generate indices: {perf_counter() - start:.3f} s; {path.stat().st_size:,} bytes",
            flush=True,
        )
        start = perf_counter()
        result = analyze_bootstrap(
            panel,
            bootstrap_iterations=draws,
            cv_folds=folds,
            expected_block_length=7,
            user_weights=weights,
            transaction_fee_rate=0.002,
            capital_gains_tax_rate=0.1,
            objectives=["gmv"],
            _bootstrap_indices_file=path,
            _bootstrap_sample_id=spec["sample_id"],
        )
        print(
            f"Full Bootstrap: {perf_counter() - start:.3f} s; "
            f"managed Validation scenarios: {len(result['portfolio_control_samples'])}/{draws}",
            flush=True,
        )
        paired = result["paired_comparison"]
        print(f"EF My Portfolio pairs: {paired['valid_count']}/{draws}", flush=True)
        print(
            f"EF statuses: {dict(Counter(row['status'] for row in paired['results']))}", flush=True
        )
        start = perf_counter()
        indices = read_indices(path)[:, -months:]
        sensitivity = combined_sensitivity(panel, weights, sample_indices=indices)
        del indices
        print(
            f"Bootstrap sensitivity: {perf_counter() - start:.3f} s; "
            f"{len(sensitivity['points'])} settings across {sensitivity['iterations']} scenarios",
            flush=True,
        )
    assert result["status"] == "complete"
    assert len(result["portfolio_control_samples"]) == draws
    assert sensitivity["validation_sample_fingerprint"] == result["validation_sample_fingerprint"]
    print(f"Validation SHA-256: {result['validation_sample_fingerprint']}", flush=True)


if __name__ == "__main__":
    main()
