"""One allocation minimizing equally weighted Validation-fold regret."""

from dataclasses import dataclass

import cvxpy as cp
import numpy as np
from scipy.optimize import Bounds, LinearConstraint, minimize

from app.analytics.constraints import AllocationConstraints
from app.analytics.models import AnalyticsError, OptimizationResult
from app.analytics.optimizer import PortfolioOptimizer

TOLERANCE = 1e-7
MIN_SHARPE_VOLATILITY = 1e-10


@dataclass
class ValidationMarket:
    engine: PortfolioOptimizer
    covariance_parameters: dict
    controlled_volatility: float | None = None
    sharpe_error: str | None = None
    user_risk_error: str | None = None

    def excess_moments(self, risk_free_rate):
        engine = self.engine
        if engine.differential_mean is not None:
            return engine.differential_mean, engine.differential_covariance
        return engine.mean - risk_free_rate, engine.covariance


def unsuccessful(status, reason):
    return OptimizationResult(status, None, {"reason": reason})


def _multi_start_sharpe(
    markets, optima, baselines, risk_free_rate, constraints: AllocationConstraints
):
    fold_means, fold_covariances = zip(
        *(market.excess_moments(risk_free_rate) for market in markets), strict=True
    )
    means, covariances = np.stack(fold_means), np.stack(fold_covariances)
    n = len(constraints.assets)
    floor = MIN_SHARPE_VOLATILITY**2

    def value_and_gradient(weights):
        cov_w = covariances @ weights
        excess = means @ weights
        variance = cov_w @ weights
        scale = np.sqrt(np.maximum(floor, variance))
        gradient = means - (excess / scale**2 * (variance > floor))[:, None] * cov_w
        return float(np.mean(baselines - excess / scale)), -(gradient / scale[:, None]).mean(0)

    def feasible(weights):
        return (
            weights is not None
            and np.isfinite(weights).all()
            and constraints.violation(weights) <= TOLERANCE
            and np.all((covariances @ weights) @ weights > floor)
        )

    engine = markets[0].engine
    point = cp.Parameter(n)
    projection = cp.Problem(cp.Minimize(cp.sum_squares(engine.weights - point)), engine.rules)
    rng = np.random.default_rng(0)
    starts = [*optima]
    for seed in [np.full(n, 1 / n), *rng.dirichlet(np.ones(n), size=6)]:
        point.value = seed
        starts.append(engine._solve(projection, engine.weights).weights)
    unique = []
    for weights in starts:
        if feasible(weights) and not any(np.allclose(weights, w, atol=1e-9) for w in unique):
            unique.append(weights)
    if not unique:
        return unsuccessful(
            "undefined_sharpe", "No feasible start has defined Sharpe on every fold."
        )

    linear = [LinearConstraint(np.ones((1, n)), 1, 1)]
    if constraints.group_names:
        fixed = constraints.group_lower == constraints.group_upper
        for mask in (fixed, ~fixed):
            if mask.any():
                linear.append(
                    LinearConstraint(
                        constraints.group_matrix[mask],
                        constraints.group_lower[mask],
                        constraints.group_upper[mask],
                    )
                )
    best = min(unique, key=lambda w: value_and_gradient(w)[0])
    best_loss = value_and_gradient(best)[0]
    converged = 0
    best_converged = False
    for start in unique:
        fit = minimize(
            value_and_gradient,
            start,
            jac=True,
            method="SLSQP",
            bounds=Bounds(constraints.lower, constraints.upper),
            constraints=linear,
            options={"ftol": 1e-12, "maxiter": 300},
        )
        if not feasible(fit.x):
            continue
        loss = value_and_gradient(fit.x)[0]
        converged += int(fit.success)
        if loss < best_loss - 1e-12 or (
            fit.success and not best_converged and abs(loss - best_loss) <= 1e-12
        ):
            best, best_loss, best_converged = fit.x, loss, bool(fit.success)
    return OptimizationResult(
        "local_optimum" if best_converged else "feasible_candidate",
        best,
        {
            "solver": "SLSQP",
            "starts": len(unique),
            "converged_starts": converged,
            "global_optimality_guaranteed": False,
        },
    )


def fit_consensus(markets, objective, *, risk_free_rate, target_return, user_weights):
    # An unavailable fold is represented by its estimation error; it stays in the report.
    rows = []
    optima = []
    for market in markets:
        row = {
            "individual_status": None,
            "individual_value": None,
            "consensus_value": None,
            "regret": None,
            "constraint_satisfied": None,
        }
        rows.append(row)
        optima.append(None)
        if isinstance(market, str):
            row.update(individual_status="estimation_failed", reason=market)
            continue
        row["covariance_parameters"] = market.covariance_parameters
        engine = market.engine
        if objective == "target_return":
            row["minimum_return"] = target_return
            if target_return is None:
                row.update(
                    individual_status="unavailable", reason="Annual target return is required."
                )
                continue
        if objective == "max_return_at_user_risk" and user_weights is None:
            row.update(
                individual_status="unavailable",
                reason="My Portfolio requires an explicit allocation.",
            )
            continue
        if (
            objective == "max_return_at_user_risk"
            and user_weights is not None
            and not market.user_risk_error
        ):
            row["volatility_limit"] = (
                market.controlled_volatility
                if market.controlled_volatility is not None
                else float(np.sqrt(user_weights @ engine.covariance @ user_weights))
            )
            row["risk_budget_source"] = (
                "controlled_validation_net"
                if market.controlled_volatility is not None
                else "fixed_weight_covariance"
            )
        try:
            if objective == "max_sharpe" and market.sharpe_error:
                raise AnalyticsError(market.sharpe_error)
            if objective == "max_return_at_user_risk" and market.user_risk_error:
                raise AnalyticsError(market.user_risk_error)
            optimum = engine.optimize(
                objective,
                risk_free_rate,
                target_return,
                user_weights,
                user_risk_limit=market.controlled_volatility,
            )
            row["individual_status"] = optimum.status
            if optimum.weights is not None:
                row["individual_value"] = _objective_value(
                    market, optimum.weights, objective, risk_free_rate
                )
                if row["individual_value"] is not None:
                    optima[-1] = optimum.weights
                else:
                    row.update(
                        individual_status="undefined_sharpe", reason="Zero modeled volatility."
                    )
            elif optimum.status == "risk_infeasible":
                row["reason"] = (
                    "Controlled Validation volatility is below the minimum modeled "
                    "volatility achievable under the allocation constraints."
                )
            elif "reason" in optimum.diagnostics:
                row["reason"] = optimum.diagnostics["reason"]
        except (AnalyticsError, np.linalg.LinAlgError) as exc:
            row.update(individual_status="failed", reason=str(exc))
    if any(weights is None for weights in optima):
        infeasible = any(
            row["individual_status"] in {"infeasible", "risk_infeasible"} for row in rows
        )
        reason = "An individual optimum is unavailable on at least one Validation fold."
        if objective == "target_return" and target_return is None:
            reason = "Set the annual target return before running Cross-Validation."
        elif objective == "max_return_at_user_risk" and user_weights is None:
            reason = "My Portfolio requires an explicit allocation."
        fit = unsuccessful(
            "infeasible" if infeasible else "unavailable",
            reason,
        )
        return fit, rows, None

    engine = markets[0].engine
    constraints = engine.constraints
    if objective == "max_sharpe":
        fit = _multi_start_sharpe(
            markets,
            optima,
            np.array([row["individual_value"] for row in rows]),
            risk_free_rate,
            constraints,
        )
    else:
        weights = engine.weights
        rules = list(engine.rules)
        losses = []
        for market, row in zip(markets, rows, strict=True):
            mean, covariance = market.engine.mean, market.engine.covariance
            optimum = row["individual_value"]
            if objective == "max_return_at_user_risk":
                rules.append(
                    cp.SOC(row["volatility_limit"], np.linalg.cholesky(covariance).T @ weights)
                )
                losses.append(optimum - mean @ weights)
            else:
                if objective == "target_return":
                    rules.append(mean @ weights >= target_return)
                losses.append(cp.quad_form(weights, cp.psd_wrap(covariance)) - optimum)
        fit = engine._solve(cp.Problem(cp.Minimize(cp.sum(losses) / len(rows)), rules), weights)
        if fit.status == "infeasible":
            fit.diagnostics["reason"] = (
                "No allocation satisfies the constraints of every Validation fold."
            )

    if fit.weights is None:
        return fit, rows, None

    regrets = []
    for market, row in zip(markets, rows, strict=True):
        weights = fit.weights
        engine = market.engine
        value = _objective_value(market, weights, objective, risk_free_rate)
        violation = constraints.violation(weights)
        if objective == "target_return":
            expected = float(engine.mean @ weights)
            row["consensus_modeled_return"] = expected
            violation = max(violation, target_return - expected)
        if objective == "max_return_at_user_risk":
            modeled = float(np.sqrt(weights @ engine.covariance @ weights))
            row["consensus_modeled_volatility"] = modeled
            violation = max(violation, modeled - row["volatility_limit"])
        row.update(
            consensus_value=value,
            constraint_satisfied=violation <= TOLERANCE,
            constraint_violation=violation,
        )
        if value is not None:
            regret = value - row["individual_value"]
            if objective in {"max_sharpe", "max_return_at_user_risk"}:
                regret = -regret
            row["regret"] = regret
            regrets.append(regret)
    if len(regrets) != len(rows) or not all(row["constraint_satisfied"] for row in rows):
        return (
            unsuccessful("constraint_violation", "Candidate failed the per-fold checks."),
            rows,
            None,
        )
    fit.diagnostics["constraint_violation"] = max(row["constraint_violation"] for row in rows)
    p5, p95 = np.quantile(regrets, [0.05, 0.95]).tolist()
    return (
        fit,
        rows,
        {
            "mean": float(np.mean(regrets)),
            "median": float(np.median(regrets)),
            "p5": p5,
            "p95": p95,
            "minimum": min(regrets),
            "maximum": max(regrets),
        },
    )


def _objective_value(market, weights, objective, risk_free_rate):
    engine = market.engine
    if objective == "max_return_at_user_risk":
        return float(engine.mean @ weights)
    if objective == "max_sharpe":
        mean, covariance = market.excess_moments(risk_free_rate)
        volatility = np.sqrt(max(0, weights @ covariance @ weights))
        return float(mean @ weights / volatility) if volatility > MIN_SHARPE_VOLATILITY else None
    return float(weights @ engine.covariance @ weights)
