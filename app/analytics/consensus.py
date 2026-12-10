"""One allocation minimizing a chosen aggregate of Validation-fold regrets."""

from dataclasses import dataclass

import cvxpy as cp
import numpy as np
from scipy.optimize import Bounds, LinearConstraint, minimize

from app.analytics.constraints import AllocationConstraints
from app.analytics.models import AnalyticsError, OptimizationResult
from app.analytics.optimizer import PortfolioOptimizer

TOLERANCE = 1e-7
# Annual return/volatility units. Allow for the conic solver's 1e-10
# feasibility tolerance when fixing the optima of the preceding stages.
SHORTFALL_TOLERANCE = 1e-9
# Relative agreement after the individual QP and Consensus feasibility solves.
SHARPE_COMPARISON_TOLERANCE = 1e-7
REGRET_AGGREGATIONS = ("mean", "rmse", "minimax")


@dataclass
class ValidationMarket:
    engine: PortfolioOptimizer
    covariance_parameters: dict
    controlled_volatility: float | None = None
    sharpe_error: str | None = None
    user_risk_error: str | None = None

    def excess_moments(self, risk_free_rate):
        return self.engine.sharpe_mean(risk_free_rate), self.engine.sharpe_covariance

    def sharpe_diagnostics(self, weights, risk_free_rate):
        mean, covariance = self.excess_moments(risk_free_rate)
        model = float(np.sqrt(max(0.0, weights @ covariance @ weights)))
        engine = self.engine
        historical = (
            engine.sharpe_historical_volatility(weights)
            if engine.sharpe_returns is not None
            else None
        )
        excess = float(mean @ weights)
        observed = excess
        if engine.differential_mean is None and engine.sharpe_returns is not None:
            observed = float(
                (engine.sharpe_returns.mean(0) @ weights - np.expm1(np.log1p(risk_free_rate) / 12))
                * 12
            )
        has_risk = engine.sharpe_has_risk(weights)
        return {
            "modeled_volatility": model,
            "historical_volatility": historical,
            "modeled_sharpe": excess / model if has_risk and model > 0 else None,
            "historical_sharpe": observed / historical if has_risk and historical else None,
        }


def unsuccessful(status, reason):
    return OptimizationResult(status, None, {"reason": reason})


def _multi_start_sharpe(
    markets, optima, baselines, risk_free_rate, constraints: AllocationConstraints, aggregations
):
    fold_means, fold_covariances = zip(
        *(market.excess_moments(risk_free_rate) for market in markets), strict=True
    )
    means, covariances = np.stack(fold_means), np.stack(fold_covariances)
    n = len(constraints.assets)
    # Divide each quadratic form and rescale its numerator by matching units.
    covariance_scales = np.max(np.abs(covariances), axis=(1, 2))
    covariances /= covariance_scales[:, None, None]
    means /= np.sqrt(covariance_scales[:, None])

    def regrets_and_gradients(weights):
        cov_w = covariances @ weights
        excess = means @ weights
        variance = cov_w @ weights
        if np.any(variance <= 0):
            return np.full(len(markets), np.inf), np.zeros_like(means)
        scale = np.sqrt(variance)
        gradient = means - (excess / variance)[:, None] * cov_w
        return baselines - excess / scale, -gradient / scale[:, None]

    def feasible(weights):
        return (
            weights is not None
            and np.isfinite(weights).all()
            and constraints.violation(weights) <= TOLERANCE
            and np.all((covariances @ weights) @ weights > 0)
            and all(market.engine.sharpe_has_risk(weights) for market in markets)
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
        failure = unsuccessful(
            "undefined_sharpe", "No feasible start has defined Sharpe on every fold."
        )
        return dict.fromkeys(aggregations, failure)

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

    def fit_aggregation(aggregation, starts):
        minimax = aggregation == "minimax"

        def value_and_gradient(point):
            if minimax:
                return float(point[-1]), np.r_[np.zeros(n), 1.0]
            regret, gradient = regrets_and_gradients(point)
            if not np.isfinite(regret).all():
                return np.inf, np.zeros(n)
            if aggregation == "mean":
                return float(regret.mean()), gradient.mean(0)
            loss = np.linalg.norm(regret) / np.sqrt(len(regret))
            derivative = (regret @ gradient) / (len(regret) * loss) if loss else np.zeros(n)
            return float(loss), derivative

        def upper_bound(point):
            return point[-1] - regrets_and_gradients(point[:-1])[0]

        def upper_bound_gradient(point):
            return np.column_stack((-regrets_and_gradients(point[:-1])[1], np.ones(len(markets))))

        lower, upper = constraints.lower, constraints.upper
        rules = linear
        if minimax:
            lower, upper = np.r_[lower, -np.inf], np.r_[upper, np.inf]
            rules = [
                LinearConstraint(np.column_stack((rule.A, np.zeros(len(rule.A)))), rule.lb, rule.ub)
                for rule in linear
            ] + [{"type": "ineq", "fun": upper_bound, "jac": upper_bound_gradient}]

        def loss(weights):
            return _aggregate_regret(aggregation, regrets_and_gradients(weights)[0])

        best = min(starts, key=loss)
        best_loss = loss(best)
        converged = 0
        best_converged = False
        for start in starts:
            point = np.r_[start, loss(start)] if minimax else start
            fit = minimize(
                value_and_gradient,
                point,
                jac=True,
                method="SLSQP",
                bounds=Bounds(lower, upper),
                constraints=rules,
                options={"ftol": 1e-12, "maxiter": 300},
            )
            weights = fit.x[:-1] if minimax else fit.x
            if not feasible(weights):
                continue
            candidate_loss = loss(weights)
            success = bool(fit.success and (not minimax or candidate_loss <= fit.x[-1] + TOLERANCE))
            converged += int(success)
            if candidate_loss < best_loss - 1e-12 or (
                success and not best_converged and abs(candidate_loss - best_loss) <= 1e-12
            ):
                best, best_loss, best_converged = weights, candidate_loss, success
        return OptimizationResult(
            "local_optimum" if best_converged else "feasible_candidate",
            best,
            {
                "solver": "SLSQP",
                "starts": len(starts),
                "converged_starts": converged,
                "global_optimality_guaranteed": False,
            },
        )

    fits = {method: fit_aggregation(method, unique) for method in aggregations}
    for _ in aggregations:
        weights = [fit.weights for fit in fits.values()]
        losses = [regrets_and_gradients(w)[0] for w in weights]
        retries = [
            method
            for index, method in enumerate(aggregations)
            if _has_better_candidate(method, index, losses)
        ]
        if not retries:
            break
        for method in retries:
            fits[method] = fit_aggregation(method, weights)
            fits[method].diagnostics["rechecked_with_other_aggregations"] = True
    return fits


def _aggregate_regret(aggregation, regrets):
    if aggregation == "rmse":
        return float(np.linalg.norm(regrets) / np.sqrt(len(regrets)))
    if aggregation == "minimax":
        return float(np.max(regrets))
    return float(np.mean(regrets))


def _has_better_candidate(aggregation, index, regrets):
    own = _aggregate_regret(aggregation, regrets[index])
    best = min(_aggregate_regret(aggregation, candidate) for candidate in regrets)
    return own - best > TOLERANCE * max(1.0, abs(own), abs(best))


def _individual_optima(
    markets, objective, risk_free_rate, target_return, user_weights, *, adjusted_limits=None
):
    # An unavailable fold is represented by its estimation error; it stays in the report.
    rows = []
    optima = []
    for index, market in enumerate(markets):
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
        adjusted = None if adjusted_limits is None else float(adjusted_limits[index])
        if objective == "max_sharpe" and not market.sharpe_error:
            rank = len(engine.sharpe_sample_spectrum[0])
            if rank < len(engine.mean):
                row["sharpe_warning"] = (
                    f"Sample excess-return rank is {rank}/{len(engine.mean)}. "
                    "Sample dependencies do not establish zero future risk."
                )
        if objective == "target_return":
            row["minimum_return"] = target_return
            if adjusted is not None:
                row["adjusted_minimum_return"] = adjusted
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
            if adjusted is not None:
                row["adjusted_volatility_limit"] = adjusted
        try:
            if objective == "max_sharpe" and market.sharpe_error:
                raise AnalyticsError(market.sharpe_error)
            if objective == "max_return_at_user_risk" and market.user_risk_error:
                raise AnalyticsError(market.user_risk_error)
            if adjusted is None:
                optimum = engine.optimize(
                    objective,
                    risk_free_rate,
                    target_return,
                    user_weights,
                    user_risk_limit=market.controlled_volatility,
                )
            elif objective == "target_return":
                optimum = engine.target_return(adjusted, retry_within_tolerance=True)
            else:
                optimum = engine.max_return_at_user_risk(
                    user_weights, training_volatility=adjusted, retry_within_tolerance=True
                )
            row["individual_status"] = optimum.status
            if optimum.weights is not None:
                if objective == "max_sharpe":
                    row["individual_sharpe"] = market.sharpe_diagnostics(
                        optimum.weights, risk_free_rate
                    )
                    row["individual_value"] = row["individual_sharpe"]["modeled_sharpe"]
                else:
                    row["individual_value"] = _objective_value(market, optimum.weights, objective)
                if row["individual_value"] is not None:
                    optima[-1] = optimum.weights
                    row["individual_weights"] = optimum.weights.tolist()
                    if objective == "target_return":
                        row["individual_modeled_return"] = float(engine.mean @ optimum.weights)
                    if objective == "max_return_at_user_risk":
                        row["individual_modeled_volatility"] = float(
                            np.sqrt(optimum.weights @ engine.covariance @ optimum.weights)
                        )
                else:
                    row.update(
                        individual_status="undefined_sharpe", reason="Zero modeled volatility."
                    )
            elif objective == "target_return" and optimum.status == "infeasible":
                maximum = engine.maximum_return()
                if maximum.weights is not None:
                    row["maximum_individual_return"] = float(engine.mean @ maximum.weights)
            elif optimum.status == "risk_infeasible":
                row["minimum_achievable_volatility"] = optimum.diagnostics.get(
                    "minimum_achievable_volatility"
                )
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
        statuses = {row["individual_status"] for row in rows}
        status = "infeasible" if infeasible else "unavailable"
        if objective == "max_sharpe":
            for failure in ("unbounded_sharpe", "undefined_sharpe", "sharpe_optimization_error"):
                if failure in statuses:
                    status = failure
                    break
        return rows, optima, unsuccessful(status, reason)
    return rows, optima, None


def _fit_convex(markets, rows, objective, aggregations, *, adjusted=False):
    engine = markets[0].engine
    weights = engine.weights
    rules = list(engine.rules)
    losses = []
    for market, row in zip(markets, rows, strict=True):
        mean, covariance = market.engine.mean, market.engine.covariance
        optimum = row["individual_value"]
        if objective == "max_return_at_user_risk":
            rules.append(
                cp.SOC(
                    row.get("adjusted_volatility_limit", row["volatility_limit"]),
                    np.linalg.cholesky(covariance).T @ weights,
                )
            )
            losses.append(optimum - mean @ weights)
        else:
            if objective == "target_return":
                rules.append(
                    mean @ weights >= row.get("adjusted_minimum_return", row["minimum_return"])
                )
            losses.append(cp.quad_form(weights, cp.psd_wrap(covariance)) - optimum)
    # Put the epigraph in typical objective units to condition its conic solve.
    scale = (
        max(
            float(
                np.max(
                    np.abs(
                        market.engine.mean
                        if objective == "max_return_at_user_risk"
                        else market.engine.covariance
                    )
                )
            )
            for market in markets
        )
        or 1.0
    )
    fits = {}
    retry = {"retry_within_tolerance": True} if adjusted else {}
    for method in aggregations:
        method_rules = rules
        if method == "mean":
            loss = cp.sum(losses) / len(rows)
        elif method == "rmse":
            # True fold regrets are nonnegative. The sum of squares of
            # their upper bounds therefore gives the same minimum as RMSE.
            upper = cp.Variable(len(rows), nonneg=True)
            method_rules = rules + [cp.hstack(losses) / scale <= upper]
            loss = cp.sum_squares(upper)
        else:
            loss = cp.max(cp.hstack(losses) / scale)
        fit = engine._solve(cp.Problem(cp.Minimize(loss), method_rules), weights, **retry)
        if method == "rmse" and fit.status == "optimal_inaccurate":
            # The unsquared norm has the same minimizer and a different
            # conic formulation for Clarabel to try.
            fit = engine._solve(
                cp.Problem(cp.Minimize(cp.norm(upper, 2)), method_rules), weights, **retry
            )
            fit.diagnostics["retried_with_norm_objective"] = True
        if fit.status == "infeasible":
            fit.diagnostics["reason"] = (
                "No allocation satisfies the constraints of every Validation fold."
            )
        fits[method] = fit
    return fits


def _confirmed_individual_shortfall(row, objective):
    if objective == "target_return":
        maximum = row.get("maximum_individual_return")
        return (
            row["individual_status"] == "infeasible"
            and maximum is not None
            and maximum < row["minimum_return"] - TOLERANCE
        )
    minimum = row.get("minimum_achievable_volatility")
    return (
        row["individual_status"] == "risk_infeasible"
        and minimum is not None
        and minimum > row["volatility_limit"] + TOLERANCE
    )


def _fit_with_minimum_shortfall(
    markets, rows, objective, risk_free_rate, target_return, user_weights, aggregations
):
    engine = markets[0].engine
    weights = engine.weights
    slacks = cp.Variable(len(markets), nonneg=True)
    is_return = objective == "target_return"
    if is_return:
        limits = np.full(len(markets), target_return)
        means = np.stack([market.engine.mean for market in markets])
        deviation = limits - means @ weights
    else:
        limits = np.array([row["volatility_limit"] for row in rows])
        factors = np.stack([np.linalg.cholesky(market.engine.covariance).T for market in markets])
        deviation = cp.hstack([cp.norm(factor @ weights, 2) for factor in factors]) - limits

    def actual_shortfalls(candidate):
        residual = (
            limits - means @ candidate
            if is_return
            else (np.linalg.norm(factors @ candidate, axis=1) - limits)
        )
        return np.maximum(0.0, residual)

    def failed(stage, fit):
        diagnostics = dict(fit.diagnostics, shortfall_stage=stage, underlying_status=fit.status)
        reason = f"Minimum Shortfall could not verify the {stage} stage ({fit.status})."
        diagnostics.setdefault("reason", reason)
        return dict.fromkeys(
            aggregations, OptimizationResult("shortfall_optimization_error", None, diagnostics)
        ), rows

    rules = [*engine.rules, deviation <= slacks]
    mean_slack = cp.sum(slacks) / len(markets)
    first = engine._solve(
        cp.Problem(cp.Minimize(mean_slack), rules), weights, retry_within_tolerance=True
    )
    if first.weights is None:
        return failed("mean", first)
    minimum_mean = float(actual_shortfalls(first.weights).mean())
    if minimum_mean <= SHORTFALL_TOLERANCE:
        return failed(
            "feasibility check",
            unsuccessful(
                "inconsistent_feasibility",
                "The strict solve failed but its constraints are feasible.",
            ),
        )

    mean_bound = minimum_mean + SHORTFALL_TOLERANCE
    fixed_mean_rules = [*rules, mean_slack <= mean_bound]
    second = engine._solve(
        cp.Problem(cp.Minimize(cp.sum_squares(slacks)), fixed_mean_rules),
        weights,
        retry_within_tolerance=True,
    )
    if second.status == "optimal_inaccurate":
        second = engine._solve(
            cp.Problem(cp.Minimize(cp.norm(slacks, 2)), fixed_mean_rules),
            weights,
            retry_within_tolerance=True,
        )
    if second.weights is None:
        return failed("RMSE", second)
    shortfalls = actual_shortfalls(second.weights)
    if abs(shortfalls.mean() - minimum_mean) > 2 * SHORTFALL_TOLERANCE:
        return failed(
            "RMSE",
            unsuccessful(
                "constraint_violation", "The candidate does not match the fixed mean shortfall."
            ),
        )
    # Only pad relaxed bounds, to keep the face selected by both stages
    # feasible in the individual and joint solves despite rounding.
    frozen = shortfalls + np.where(shortfalls > 0, SHORTFALL_TOLERANCE, 0)
    adjusted = limits - frozen if is_return else limits + frozen
    adjusted_rows, _, refit_error = _individual_optima(
        markets, objective, risk_free_rate, target_return, user_weights, adjusted_limits=adjusted
    )
    if refit_error is not None:
        return failed("adjusted individual optima", refit_error)

    fits = _fit_convex(markets, adjusted_rows, objective, aggregations, adjusted=True)
    for aggregation, fit in fits.items():
        if fit.status == "infeasible":
            fit = OptimizationResult(
                "shortfall_optimization_error",
                None,
                dict(
                    fit.diagnostics,
                    underlying_status=fit.status,
                    reason="Regret solver could not verify the adjusted feasible constraints.",
                ),
            )
            fits[aggregation] = fit
        fit.diagnostics.update(
            constraint_mode="minimum_shortfall",
            minimum_mean_shortfall=minimum_mean,
            minimum_rmse_shortfall=_aggregate_regret("rmse", shortfalls),
        )
    return fits, adjusted_rows


def fit_consensus(markets, objective, *, risk_free_rate, target_return, user_weights):
    """Mean-regret solution used by existing callers and diagnostics."""
    return fit_consensus_methods(
        markets,
        objective,
        risk_free_rate=risk_free_rate,
        target_return=target_return,
        user_weights=user_weights,
        aggregations=("mean",),
    )["mean"]


def fit_consensus_methods(
    markets,
    objective,
    *,
    risk_free_rate,
    target_return,
    user_weights,
    aggregations=REGRET_AGGREGATIONS,
):
    rows, optima, failure = _individual_optima(
        markets, objective, risk_free_rate, target_return, user_weights
    )
    target_constrained = objective in {"target_return", "max_return_at_user_risk"}
    if failure is not None:
        verified = [_confirmed_individual_shortfall(row, objective) for row in rows]
        if target_constrained and all(verified):
            failure = OptimizationResult("target_unreachable_on_all_folds", None, {})
            return {method: (failure, rows, None) for method in aggregations}
        if not target_constrained or not all(
            optimum is not None or shortfall
            for optimum, shortfall in zip(optima, verified, strict=True)
        ):
            if target_constrained:
                unverified = next(
                    row
                    for row, optimum, shortfall in zip(rows, optima, verified, strict=True)
                    if optimum is None and not shortfall
                )
                status = unverified["individual_status"]
                failure = unsuccessful(
                    "unavailable"
                    if status in {"infeasible", "risk_infeasible", "failed"}
                    else status,
                    unverified.get("reason", failure.diagnostics["reason"]),
                )
            return {method: (failure, rows, None) for method in aggregations}
        fits, rows = _fit_with_minimum_shortfall(
            markets, rows, objective, risk_free_rate, target_return, user_weights, aggregations
        )
    elif objective == "max_sharpe":
        fits = _multi_start_sharpe(
            markets,
            optima,
            np.array([row["individual_value"] for row in rows]),
            risk_free_rate,
            markets[0].engine.constraints,
            aggregations,
        )
    else:
        fits = _fit_convex(markets, rows, objective, aggregations)
        if target_constrained and all(fit.status == "infeasible" for fit in fits.values()):
            fits, rows = _fit_with_minimum_shortfall(
                markets, rows, objective, risk_free_rate, target_return, user_weights, aggregations
            )

    results = {
        method: _evaluate_fit(fit, markets, [row.copy() for row in rows], objective, risk_free_rate)
        for method, fit in fits.items()
    }
    valid = [
        (method, [row["regret"] for row in fold_rows])
        for method, (_, fold_rows, regret) in results.items()
        if regret is not None
    ]
    regrets = [values for _, values in valid]
    for index, (method, values) in enumerate(valid):
        fit, fold_rows, regret = results[method]
        fit.diagnostics["aggregation_value"] = _aggregate_regret(method, values)
        if _has_better_candidate(method, index, regrets):
            diagnostics = dict(
                fit.diagnostics,
                reason="Another aggregation produced a feasible candidate with a lower loss.",
            )
            results[method] = (
                OptimizationResult("regret_optimization_error", fit.weights, diagnostics),
                fold_rows,
                regret,
            )
    return results


def _evaluate_fit(fit, markets, rows, objective, risk_free_rate):

    if fit.weights is None:
        return fit, rows, None

    regrets = []
    for market, row in zip(markets, rows, strict=True):
        weights = fit.weights
        engine = market.engine
        if objective == "max_sharpe":
            row["consensus_sharpe"] = market.sharpe_diagnostics(weights, risk_free_rate)
            value = row["consensus_sharpe"]["modeled_sharpe"]
        else:
            value = _objective_value(market, weights, objective)
        if objective != "max_sharpe" and not market.sharpe_error:
            row["consensus_sharpe"] = market.sharpe_diagnostics(weights, risk_free_rate)
        violation = engine.constraints.violation(weights)
        if objective == "target_return":
            expected = float(engine.mean @ weights)
            row["consensus_modeled_return"] = expected
            original = row["minimum_return"]
            violation = max(violation, row.get("adjusted_minimum_return", original) - expected)
            row["shortfall"] = max(0.0, original - expected)
        if objective == "max_return_at_user_risk":
            modeled = float(np.sqrt(weights @ engine.covariance @ weights))
            row["consensus_modeled_volatility"] = modeled
            original = row["volatility_limit"]
            violation = max(violation, modeled - row.get("adjusted_volatility_limit", original))
            row["shortfall"] = max(0.0, modeled - original)
        if "shortfall" in row:
            row["original_constraint_satisfied"] = row["shortfall"] <= TOLERANCE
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
            tolerance = SHARPE_COMPARISON_TOLERANCE * max(
                1.0, abs(value), abs(row["individual_value"])
            )
            if regret < -tolerance:
                limit = {
                    "max_sharpe": "maximum",
                    "max_return_at_user_risk": "maximum",
                }.get(objective, "minimum")
                row["optimization_error"] = (
                    f"A feasible Consensus candidate exceeds the individual {limit} "
                    f"by {-regret:.6g} (numerical tolerance {tolerance:.3g})."
                )
    if len(regrets) != len(rows) or not all(row["constraint_satisfied"] for row in rows):
        return (
            unsuccessful("constraint_violation", "Candidate failed the per-fold checks."),
            rows,
            None,
        )
    if any("optimization_error" in row for row in rows):
        return (
            unsuccessful(
                "sharpe_optimization_error"
                if objective == "max_sharpe"
                else "regret_optimization_error",
                "A feasible Consensus candidate improves on an individual fold optimum.",
            ),
            rows,
            None,
        )
    fit.diagnostics["constraint_violation"] = max(row["constraint_violation"] for row in rows)
    if objective in {"target_return", "max_return_at_user_risk"}:
        fit.diagnostics.setdefault("constraint_mode", "strict")
        shortfalls = [row["shortfall"] for row in rows]
        fit.diagnostics.update(
            mean_shortfall=float(np.mean(shortfalls)),
            max_shortfall=max(shortfalls),
            target_folds=sum(row["original_constraint_satisfied"] for row in rows),
        )
    p5, p95 = np.quantile(regrets, [0.05, 0.95]).tolist()
    return (
        fit,
        rows,
        {
            "mean": float(np.mean(regrets)),
            "rmse": _aggregate_regret("rmse", regrets),
            "median": float(np.median(regrets)),
            "standard_deviation": float(np.std(regrets)),
            "p5": p5,
            "p95": p95,
            "minimum": min(regrets),
            "maximum": max(regrets),
        },
    )


def _objective_value(market, weights, objective):
    engine = market.engine
    if objective == "max_return_at_user_risk":
        return float(engine.mean @ weights)
    return float(weights @ engine.covariance @ weights)
