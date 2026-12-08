from decimal import Decimal, localcontext

import numpy as np
import pytest

from app.analytics.consensus import ValidationMarket, fit_consensus
from app.analytics.constraints import build_constraints
from app.analytics.estimators import _hilbert_kernel, estimate_covariance
from app.analytics.models import OptimizationResult
from app.analytics.optimizer import PortfolioOptimizer
from app.analytics.references import differential_moments


def test_nonlinear_shrinkage_preserves_the_high_variance_direction():
    months = 66
    eigenvalues = np.array(
        [4.3e-10, 1.28e-9, 1.39e-8, 2.2e-6, 8.8e-6, 3.32e-5, 0.000122, 0.000286, 0.000828, 0.00465]
    )
    # Orthogonal, zero-mean columns with the chosen sample variances.
    phase = np.pi * (np.arange(months)[:, None] + 0.5) / months
    values = np.cos(phase * np.arange(1, 11)) * np.sqrt(2 * (months - 1) * eigenvalues / months)
    estimated = estimate_covariance(values, "nonlinear")
    # Reference from evaluating the published Hilbert kernel at 55 decimal digits.
    assert estimated.matrix[-1, -1] == pytest.approx(0.00472794902752231, rel=1e-8)


def test_hilbert_kernel_at_support_edges_and_series_switch():
    support = np.sqrt(5)
    switch = 2 * support
    points = np.array(
        [
            0,
            1e-35,
            np.nextafter(support, 0),
            support,
            np.nextafter(support, np.inf),
            np.nextafter(switch, 0),
            switch,
            np.nextafter(switch, np.inf),
            1e7,
            1e30,
        ]
    )
    with localcontext() as ctx:
        ctx.prec = 150
        root = Decimal(5).sqrt()
        pi = Decimal("3.141592653589793238462643383279502884197169399375105820974944")
        expected = []
        for point in points:
            x = Decimal.from_float(float(point))
            value = -3 * x / (10 * pi) + (
                3 / (4 * root * pi) * (1 - x * x / 5) * abs((root - x) / (root + x)).ln()
            )
            expected.append(float(value))
    np.testing.assert_allclose(_hilbert_kernel(points), expected, rtol=2e-13, atol=0)
    np.testing.assert_array_equal(_hilbert_kernel(-points), -_hilbert_kernel(points))
    extreme = np.array([1e100, 1e300])
    np.testing.assert_allclose(_hilbert_kernel(extreme) * extreme, -1 / np.pi, rtol=1e-14)
    near_zero = np.array([1e-100, 1e-300])
    np.testing.assert_allclose(_hilbert_kernel(near_zero) / near_zero, -3 / (5 * np.pi), rtol=1e-14)


def fit_excess_returns(spreads, *, method="sample", controls=None):
    risk_free = np.full(len(spreads), 0.002)
    values = spreads + risk_free[:, None]
    engine = PortfolioOptimizer(
        values.mean(0) * 12,
        estimate_covariance(values, method).matrix * 12,
        controls or build_constraints(["1", "2"]),
        **differential_moments(values, risk_free, method),
    )
    market = ValidationMarket(engine, {})
    return fit_consensus(
        [market, market], "max_sharpe", risk_free_rate=0.03, target_return=None, user_weights=None
    )


def test_consensus_sharpe_is_undefined_when_every_asset_exactly_replicates_bil():
    result, folds, regret = fit_excess_returns(np.zeros((66, 2)))
    assert result.weights is regret is None
    assert all(fold["individual_status"] == "undefined_sharpe" for fold in folds)


def test_exact_bil_replication_does_not_invalidate_a_stochastic_alternative():
    stochastic = np.linspace(-0.02, 0.02, 66) + 0.001
    result, folds, _ = fit_excess_returns(np.column_stack((np.zeros(66), stochastic)))
    assert result.weights is not None
    expected = np.sqrt(12) * stochastic.mean() / stochastic.std(ddof=1)
    assert all(fold["consensus_value"] == pytest.approx(expected) for fold in folds)


@pytest.mark.parametrize("scale", [1e-3, 1e-10])
def test_collinear_near_bil_assets_can_have_a_finite_sharpe(scale):
    spread = (np.linspace(-0.02, 0.02, 66) + 0.001) * scale
    result, folds, _ = fit_excess_returns(np.column_stack((spread, spread)))
    assert result.weights is not None
    expected = np.sqrt(12) * spread.mean() / spread.std(ddof=1)
    assert all(fold["consensus_value"] == pytest.approx(expected, rel=1e-5) for fold in folds)


def test_consensus_rejects_an_unbounded_sharpe_instead_of_using_the_eigenvalue_floor():
    stochastic = np.linspace(-0.02, 0.02, 66) + 0.001
    result, _, regret = fit_excess_returns(np.column_stack((np.full(66, 0.001), stochastic)))
    assert result.weights is regret is None
    assert result.status == "unbounded_sharpe"


def test_null_risk_detection_respects_group_limits():
    stochastic = np.linspace(-0.02, 0.02, 66) + 0.001
    spreads = np.column_stack((np.full(66, 0.001), stochastic))
    only_riskless = build_constraints(
        ["1", "2"], group_bounds={"risk": {"max": 0}}, memberships={"risk": ["2"]}
    )
    only_risky = build_constraints(
        ["1", "2"], group_bounds={"risk": {"min": 0.1}}, memberships={"risk": ["2"]}
    )
    for method in ("sample", "nonlinear", "ledoit_wolf"):
        riskless, _, _ = fit_excess_returns(spreads, method=method, controls=only_riskless)
        assert riskless.status == "undefined_sharpe"
        risky, _, _ = fit_excess_returns(spreads, method=method, controls=only_risky)
        assert risky.weights is not None and risky.weights[1] >= 0.1 - 1e-7


@pytest.mark.parametrize("scale", [1e-16, 1.0, 1e16])
def test_max_sharpe_weights_are_invariant_to_return_and_covariance_units(scale):
    mean = np.array([0.02, 0.03, 0.015])
    covariance = np.diag([0.04, 0.03, 0.01])
    expected = mean / covariance.diagonal()
    expected /= expected.sum()
    fit = PortfolioOptimizer(
        mean * scale, covariance * scale**2, build_constraints(["1", "2", "3"])
    ).max_sharpe(0)
    np.testing.assert_allclose(fit.require_weights(), expected, atol=1e-8)


def test_consensus_rejects_an_inconsistent_fold_maximum_without_clipping_regret(monkeypatch):
    engine = PortfolioOptimizer(
        np.array([0.05, 0.02]), np.diag([0.02, 0.09]), build_constraints(["1", "2"])
    )
    monkeypatch.setattr(
        engine, "max_sharpe", lambda _: OptimizationResult("optimal", np.array([0.5, 0.5]), {})
    )
    result, rows, regret = fit_consensus(
        [ValidationMarket(engine, {})],
        "max_sharpe",
        risk_free_rate=0,
        target_return=None,
        user_weights=None,
    )
    assert result.status == "sharpe_optimization_error"
    assert result.weights is regret is None
    assert rows[0]["regret"] < 0
    assert "exceeds the individual maximum" in rows[0]["optimization_error"]
