from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from cvxpy.atoms.quad_over_lin import quad_over_lin

import app.analytics.consensus as consensus
from app.analytics.consensus import ValidationMarket, fit_consensus, fit_consensus_methods
from app.analytics.constraints import build_constraints
from app.analytics.cross_validation import analyze_cross_validation, portfolio_folds
from app.analytics.estimators import estimate_covariance
from app.analytics.models import OptimizationResult, ReturnPanel
from app.analytics.optimizer import PortfolioOptimizer
from app.analytics.paired_comparison import validation_metrics
from app.schemas.frontier import CrossValidationResult


def markets(means, variances, *, budgets=None):
    constraints = build_constraints(["1", "2"])
    budgets = budgets or [None] * len(means)
    return [
        ValidationMarket(PortfolioOptimizer(np.array(mean), np.diag(var), constraints), {}, risk)
        for mean, var, risk in zip(means, variances, budgets, strict=True)
    ]


def test_gmv_regret_is_equally_weighted_and_optimizer_does_not_average_allocations():
    folds = markets([[0.1, 0.2], [0.3, 0.4]], [[1.0, 9.0], [4.0, 1.0]])
    fit, results, regret = fit_consensus(
        folds, "gmv", risk_free_rate=0.03, target_return=None, user_weights=None
    )
    np.testing.assert_allclose(fit.weights, [2 / 3, 1 / 3], atol=1e-8)
    assert fit.weights[0] != pytest.approx((0.9 + 0.2) / 2)
    assert [row["individual_value"] for row in results] == pytest.approx([0.9, 0.8])
    expected = [
        fit.weights @ f.engine.covariance @ fit.weights - optimum
        for f, optimum in zip(folds, [0.9, 0.8], strict=True)
    ]
    assert [row["regret"] for row in results] == pytest.approx(expected)
    assert regret["mean"] == pytest.approx(np.mean(expected))
    assert regret["p95"] == pytest.approx(np.quantile(expected, 0.95))


def test_gmv_aggregations_match_independent_grid_and_preserve_mean():
    folds = markets([[0.1, 0.2], [0.3, 0.4]], [[1.0, 9.0], [4.0, 1.0]])
    options = dict(risk_free_rate=0.03, target_return=None, user_weights=None)
    results = fit_consensus_methods(folds, "gmv", **options)
    mean, _, regret = fit_consensus(folds, "gmv", **options)
    np.testing.assert_array_equal(mean.weights, results["mean"][0].weights)
    assert regret == pytest.approx(results["mean"][2], abs=1e-13)

    grid = np.linspace(0, 1, 10001)
    losses = np.array([10 * (grid - 0.9) ** 2, 5 * (grid - 0.2) ** 2])
    expected = {
        "mean": losses.mean(0),
        "rmse": np.sqrt(np.mean(losses**2, 0)),
        "minimax": losses.max(0),
    }
    for method, (candidate, rows, summary) in results.items():
        assert candidate.status == "optimal"
        assert candidate.weights[0] == pytest.approx(grid[expected[method].argmin()], abs=1e-4)
        regrets = [row["regret"] for row in rows]
        assert summary["rmse"] == pytest.approx(np.sqrt(np.mean(np.square(regrets))))
        assert summary["standard_deviation"] == pytest.approx(np.std(regrets))
        assert summary["maximum"] == max(regrets)


def test_one_aggregation_solver_failure_preserves_other_results(monkeypatch):
    folds = markets([[0.1, 0.2], [0.3, 0.4]], [[1.0, 9.0], [4.0, 1.0]])
    first = folds[0].engine
    solve = first._solve

    def fail_rmse(problem, variable, **kwargs):
        if isinstance(problem.objective.expr, quad_over_lin):
            return OptimizationResult("solver_error", None, {"reason": "Test solver failure"})
        return solve(problem, variable, **kwargs)

    monkeypatch.setattr(first, "_solve", fail_rmse)
    results = fit_consensus_methods(
        folds, "gmv", risk_free_rate=0.03, target_return=None, user_weights=None
    )
    failed, rows, summary = results["rmse"]
    assert failed.status == "solver_error" and failed.weights is summary is None
    assert all(row["individual_status"] == "optimal" for row in rows)
    assert all(results[method][0].status == "optimal" for method in ("mean", "minimax"))


def test_sharpe_rechecks_a_stalled_method_using_the_other_solutions(monkeypatch):
    folds = markets(
        [[0.176, 0.174], [0.177, 0.195], [0.107, 0.188]],
        [[0.327, 1.64], [1.573, 2.476], [2.577, 2.896]],
    )
    probe = np.array([0.5, 0.5])
    probe_mean = np.mean(
        [
            np.sqrt(np.sum(engine.mean**2 / engine.covariance.diagonal()))
            - engine.mean @ probe / np.sqrt(probe @ engine.covariance @ probe)
            for engine in (market.engine for market in folds)
        ]
    )
    minimize = consensus.minimize

    def stall_mean(fun, x0, **kwargs):
        if len(x0) == 2 and abs(fun(probe)[0] - probe_mean) < 1e-9:
            return SimpleNamespace(x=x0, success=False)
        return minimize(fun, x0, **kwargs)

    monkeypatch.setattr(consensus, "minimize", stall_mean)
    results = fit_consensus_methods(
        folds, "max_sharpe", risk_free_rate=0, target_return=None, user_weights=None
    )
    fit, _, regret = results["mean"]
    assert fit.status == "feasible_candidate"
    assert fit.diagnostics["rechecked_with_other_aggregations"]
    assert regret["mean"] <= min(result[2]["mean"] for result in results.values()) + 1e-7


def test_target_return_respects_every_fold_and_reports_joint_infeasibility():
    folds = markets([[0.12, 0.01], [0.01, 0.12]], [[1.0, 3.0], [1.0, 3.0]])
    impossible = fit_consensus_methods(
        folds, "target_return", risk_free_rate=0.03, target_return=0.10, user_weights=None
    )
    for fit, rows, regret in impossible.values():
        assert fit.status == "infeasible" and fit.weights is regret is None
        assert all(row["individual_status"] == "optimal" for row in rows)
    possible = fit_consensus_methods(
        folds, "target_return", risk_free_rate=0.03, target_return=0.06, user_weights=None
    )
    for fit, rows, _ in possible.values():
        assert fit.status == "optimal"
        assert all(row["consensus_modeled_return"] >= 0.06 - 1e-7 for row in rows)
        assert all(row["constraint_satisfied"] for row in rows)


def test_my_portfolio_budgets_are_fold_local_and_can_be_jointly_infeasible(panel):
    weights = np.array([0.5, 0.5])
    folds = markets([[0.1, 0.2], [0.4, 0.1]], [[1.0, 9.0], [9.0, 1.0]])
    possible = fit_consensus_methods(
        folds,
        "max_return_at_user_risk",
        risk_free_rate=0.03,
        target_return=None,
        user_weights=weights,
    )
    for fit, rows, _ in possible.values():
        assert fit.status == "optimal"
        for market, row in zip(folds, rows, strict=True):
            cov = market.engine.covariance
            assert row["volatility_limit"] == pytest.approx(np.sqrt(weights @ cov @ weights))
            assert np.sqrt(fit.weights @ cov @ fit.weights) <= row["volatility_limit"] + 1e-7
            assert row["regret"] == pytest.approx(
                row["individual_value"] - market.engine.mean @ fit.weights
            )
    restricted = markets([[0.1, 0.2], [0.4, 0.1]], [[1.0, 9.0], [9.0, 1.0]], budgets=[1.0, 1.0])
    joint, rows, _ = fit_consensus(
        restricted,
        "max_return_at_user_risk",
        risk_free_rate=0.03,
        target_return=None,
        user_weights=weights,
    )
    assert all(row["individual_status"] == "optimal" for row in rows)
    assert joint.status == "infeasible"
    assert all(row["risk_budget_source"] == "controlled_validation_net" for row in rows)

    panel.control_config = {
        "mode": "trend",
        "satellite_share": 0.5,
        "hedge_weights": {},
        "trend": {
            "destination": "remaining",
            "asset_rules": {
                "1": {"indicator": "momentum", "lookback_months": 1},
            },
        },
    }
    panel.control_returns = panel.control_signal_returns = panel.returns
    allocation = dict.fromkeys(panel.assets, 1 / len(panel.assets))
    result = analyze_cross_validation(
        panel, user_weights=allocation, objective="max_return_at_user_risk"
    )
    consensus_folds = result["cross_fold_consensus"]["max_return_at_user_risk"]["folds"]
    for fold, legacy in zip(consensus_folds, result["paired_comparison"]["results"], strict=True):
        assert fold["risk_budget_source"] == "controlled_validation_net"
        assert fold["volatility_limit"] == legacy["user"]["annualized_volatility"]


def test_sharpe_multistart_is_reproducible_and_uses_differential_moments(panel):
    # BIL varies by month and is correlated with asset 1.
    panel.risk_free_returns = panel.values[:, 0] / 5
    options = {"objective": "max_sharpe", "group_constraints": {"Equity": {"max": 0.8}}}
    results = analyze_cross_validation(panel, **options)["consensus_aggregations"]["max_sharpe"]
    again = analyze_cross_validation(panel, **options)["consensus_aggregations"]["max_sharpe"]
    for method, fit in results.items():
        assert fit["weights"] == again[method]["weights"]
        assert fit["status"] == again[method]["status"]
        assert fit["regret"] == again[method]["regret"]
        assert not fit["diagnostics"]["global_optimality_guaranteed"]
        w = np.array(list(fit["weights"].values()))
        assert w.sum() == pytest.approx(1) and w[0] + w[2] <= 0.8 + 1e-7
    result = results["mean"]
    assert result["diagnostics"]["starts"] > 1
    assert not result["diagnostics"]["global_optimality_guaranteed"]
    w = np.array(list(result["weights"].values()))
    for (_, indices), fold in zip(portfolio_folds(len(panel.values)), result["folds"], strict=True):
        excess = (panel.values[indices] - panel.risk_free_returns[indices, None]) @ w
        assert fold["consensus_value"] == pytest.approx(
            excess.mean() / excess.std(ddof=1) * np.sqrt(12)
        )


@pytest.mark.parametrize(
    "objective", ["gmv", "max_sharpe", "target_return", "max_return_at_user_risk"]
)
def test_cv_fits_only_selected_objective_and_reuses_train_weights(panel, objective, monkeypatch):
    calls = []
    optimize = PortfolioOptimizer.optimize

    def traced(self, name, *args, **kwargs):
        calls.append(name)
        return optimize(self, name, *args, **kwargs)

    monkeypatch.setattr(PortfolioOptimizer, "optimize", traced)
    allocation = dict.fromkeys(panel.assets, 1 / len(panel.assets))
    result = analyze_cross_validation(
        panel,
        objective=objective,
        user_weights=allocation,
        target_return=0.0 if objective == "target_return" else None,
        transaction_fee_rate=0.002,
        capital_gains_tax_rate=0.1,
        rebalancing_interval_months=3,
    )
    CrossValidationResult.model_validate(result)
    assert calls == [objective] * (1 + 2 * result["cv_folds"])
    splits = portfolio_folds(len(panel.values))
    comparisons = result["validation_competitors"]
    assert set(comparisons) == set(result["cross_fold_consensus"]) == {objective}
    assert comparisons[objective]["train"] == result["paired_comparison"]
    outcomes = result["consensus_aggregations"][objective]
    assert outcomes["mean"] == result["cross_fold_consensus"][objective]
    for method, key in [("mean", "mean"), ("rmse", "rmse"), ("minimax", "maximum")]:
        report = outcomes[method]
        assert report["status"] in {"optimal", "local_optimum"}
        assert report["regret"][key] <= min(o["regret"][key] for o in outcomes.values()) + 1e-7
        assert report["diagnostics"]["aggregation_value"] == report["regret"][key]
        match = "consensus" if method == "mean" else method
        records = comparisons[objective][match]["results"]
        mean_cagr = np.mean([row["optimized"]["annualized_cagr"] for row in records])
        assert report["mean_metrics"]["annualized_cagr"] == pytest.approx(mean_cagr)
        for row, baseline, paired in zip(
            report["folds"], outcomes["mean"]["folds"], records, strict=True
        ):
            assert row["constraint_satisfied"]
            assert row["individual_value"] == baseline["individual_value"]
            assert row["covariance_parameters"] == baseline["covariance_parameters"]
            assert row["validation"] == paired["validation"] == baseline["validation"]
            assert paired["weights"] == report["weights"]
            assert "optimized" in paired["wealth_log_f32"]
            if objective == "target_return":
                assert row["consensus_modeled_return"] >= row["minimum_return"] - 1e-7
            if objective == "max_return_at_user_risk":
                assert row["consensus_modeled_volatility"] <= row["volatility_limit"] + 1e-7
    for (_, valid), fold, trained, saved in zip(
        splits,
        result["folds"],
        result["paired_comparison"]["results"],
        comparisons[objective]["consensus"]["results"],
        strict=True,
    ):
        rf = np.full(len(valid), (1.03 ** (1 / 12)) - 1)
        assert trained["training"] == fold["training"]
        assert trained["validation"] == fold["validation"]
        assert trained["weights"] == fold["weights"]
        weights = result["cross_fold_consensus"][objective]["weights"]
        assert saved["weights"] == weights
        expected = validation_metrics(
            panel.values[valid],
            np.array([weights[asset] for asset in panel.assets]),
            rf,
            **panel.path_options(valid),
        )
        assert saved["optimized"] == expected
        assert saved["differences"]["delta_cagr"] == (
            expected["annualized_cagr"] - saved["user"]["annualized_cagr"]
        )
        assert (
            trained["optimized"]["annualized_cagr"] == fold["validation_metrics"]["historical_cagr"]
        )
    assert (
        result["cross_fold_consensus"][objective]["weights_comparison"]["averaged_train"]
        == result["ensemble"]["weights"]
    )


def test_cv_linear_uses_validation_estimates_or_reports_short_history(panel):
    unavailable = analyze_cross_validation(panel, covariance_method="cv_linear")
    assert unavailable["status"] == "complete"
    report = unavailable["cross_fold_consensus"]["gmv"]
    assert report["status"] == "unavailable" and report["weights"] is None
    assert all("CV Linear Shrinkage" in row["reason"] for row in report["folds"])

    values = np.random.default_rng(12).normal([0.01, 0.006], [0.03, 0.02], (244, 2))
    frame = pd.DataFrame(
        values, index=pd.period_range("2000-01", periods=len(values), freq="M"), columns=["1", "2"]
    )
    report = analyze_cross_validation(
        ReturnPanel(frame, list(frame.columns)), cv_folds=2, covariance_method="cv_linear"
    )["cross_fold_consensus"]["gmv"]
    assert report["status"] == "optimal"
    for (_, indices), fold in zip(portfolio_folds(len(values), 2), report["folds"], strict=True):
        expected = estimate_covariance(values[indices], "cv_linear", folds=2).parameters
        assert fold["covariance_parameters"] == expected
