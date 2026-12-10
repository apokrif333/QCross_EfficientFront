"""Bidirectional one-sided block portfolio CV for allocation sample sensitivity."""

import time

import numpy as np

from app.analytics.bootstrap_metrics import simulation_metrics
from app.analytics.consensus import ValidationMarket, fit_consensus_methods, unsuccessful
from app.analytics.constraints import user_allocation
from app.analytics.efficiency_distance import efficiency_distance, summarize_distances
from app.analytics.estimators import estimate_covariance
from app.analytics.frontier import data_diagnostics, describe, prepare
from app.analytics.metrics import portfolio_metrics
from app.analytics.models import AnalyticsError, OptimizationResult, ReturnPanel
from app.analytics.optimizer import PortfolioOptimizer
from app.analytics.paired_comparison import (
    JOINED_METRICS,
    compare_validation,
    summarize,
    validation_metrics,
)
from app.analytics.portfolio_controls import compare_controls
from app.analytics.portfolio_simulator import TRADING_METRICS
from app.analytics.provenance import reproducible
from app.analytics.references import differential_moments
from app.analytics.splitting import (
    CV_METHODOLOGY,
    MIN_COVARIANCE_TRAIN,
    MIN_COVARIANCE_VALIDATION,
    MIN_PORTFOLIO_TRAIN,
    MIN_PORTFOLIO_VALIDATION,
    eligible_folds,
    fold_direction,
    minimum_observations,
    one_sided_folds,
    validate_cv_configuration,
    validation_metadata,
)


def portfolio_folds(observations: int, folds: int = 4) -> list[tuple[np.ndarray, np.ndarray]]:
    return one_sided_folds(
        observations, folds, min_train=MIN_PORTFOLIO_TRAIN, min_validation=MIN_PORTFOLIO_VALIDATION
    )


def period_description(panel: ReturnPanel, indices: np.ndarray) -> dict:
    # Preserve the segments field; one-sided folds always have exactly one segment.
    segments = np.split(indices, np.flatnonzero(np.diff(indices) != 1) + 1)
    return {
        "start": str(panel.returns.index[indices[0]]),
        "end": str(panel.returns.index[indices[-1]]),
        "observations": len(indices),
        "segments": [
            {
                "start": str(panel.returns.index[s[0]]),
                "end": str(panel.returns.index[s[-1]]),
                "observations": len(s),
            }
            for s in segments
        ],
    }


def weight_stability(weights: np.ndarray, original: np.ndarray, constraints) -> dict:
    center = weights.mean(0)
    deviations = np.abs(weights - center)
    return {
        "standard_deviation": dict(
            zip(constraints.assets, weights.std(0, ddof=0).tolist(), strict=True)
        ),
        "minimum": dict(zip(constraints.assets, weights.min(0).tolist(), strict=True)),
        "maximum": dict(zip(constraints.assets, weights.max(0).tolist(), strict=True)),
        "mean_absolute_weight_deviation": float(deviations.mean()),
        "maximum_weight_deviation": float(deviations.max()),
        "mean_allocation_turnover_from_original": float(
            np.abs(weights - original).sum(1).mean() / 2
        ),
        "lower_bound_frequency": dict(
            zip(
                constraints.assets,
                np.mean(np.abs(weights - constraints.lower) <= 1e-6, axis=0).tolist(),
                strict=True,
            )
        ),
        "upper_bound_frequency": dict(
            zip(
                constraints.assets,
                np.mean(np.abs(weights - constraints.upper) <= 1e-6, axis=0).tolist(),
                strict=True,
            )
        ),
    }


def _consensus_result(
    panel,
    splits,
    folds,
    objective,
    original_weights,
    ensemble,
    constraints,
    user,
    user_weights,
    target_return,
    risk_free_rate,
    include_paired,
    options,
):
    method = options.get("covariance_method", "sample")
    target = options.get("shrinkage_target", "identity")
    cv_folds = len(splits)
    required = (
        minimum_observations(
            cv_folds, min_train=MIN_COVARIANCE_TRAIN, min_validation=MIN_COVARIANCE_VALIDATION
        )
        if method == "cv_linear"
        else 0
    )
    markets, fold_inputs = [], []
    for (_, indices), fold in zip(splits, folds, strict=True):
        values = panel.values[indices]
        risk_free = (
            panel.risk_free_returns[indices] if panel.risk_free_returns is not None else None
        )
        path_rf = (
            risk_free
            if risk_free is not None
            else np.full(len(indices), (1 + risk_free_rate) ** (1 / 12) - 1)
        )
        fees = panel.path_options(indices)
        train_comparison = fold.get("paired_comparison", {})
        metrics = train_comparison.get("user")
        risk_error = None
        budget = None
        requires_budget = objective == "max_return_at_user_risk"
        if panel.controls_enabled and (requires_budget or include_paired):
            try:
                if metrics is None:
                    metrics = simulation_metrics(
                        compare_controls(panel, user_weights, indices, record_history=False)[
                            "controlled"
                        ],
                        include_wealth=include_paired,
                    )
                if requires_budget:
                    budget = metrics["annualized_volatility"]
                    if budget is None:
                        raise AnalyticsError("Controlled Validation volatility is undefined.")
            except (AnalyticsError, np.linalg.LinAlgError) as exc:
                risk_error = str(exc)
        elif user is not None and include_paired and metrics is None:
            try:
                metrics = validation_metrics(values, user, path_rf, include_wealth=True, **fees)
            except (AnalyticsError, np.linalg.LinAlgError) as exc:
                risk_error = str(exc)
        fold_inputs.append((values, path_rf, fees, metrics, risk_error))
        try:
            if len(values) < required:
                raise AnalyticsError(
                    f"CV Linear Shrinkage with K={cv_folds} requires {required} "
                    f"months in this Validation fold; available: {len(values)}."
                )
            estimate = estimate_covariance(values, method, folds=cv_folds, target=target)
            differential, sharpe_error = {}, None
            try:
                differential = differential_moments(
                    values, risk_free, method, folds=cv_folds, target=target
                )
            except (AnalyticsError, np.linalg.LinAlgError) as exc:
                sharpe_error = str(exc)
            engine = PortfolioOptimizer(
                values.mean(0) * 12,
                estimate.matrix * 12,
                constraints,
                returns=values,
                covariance_estimate=estimate,
                **differential,
            )
            markets.append(
                ValidationMarket(engine, estimate.parameters, budget, sharpe_error, risk_error)
            )
        except (AnalyticsError, np.linalg.LinAlgError) as exc:
            markets.append(str(exc))

    def weights_dict(weights):
        return (
            dict(zip(panel.assets, weights.tolist(), strict=True)) if weights is not None else None
        )

    fits = fit_consensus_methods(
        markets,
        objective,
        risk_free_rate=risk_free_rate,
        target_return=target_return,
        user_weights=user,
    )
    reports, comparisons = {}, {}
    individual_paths = {}
    for aggregation, (fit, rows, regret) in fits.items():
        report, paired = _evaluate_consensus_paths(
            fit,
            rows,
            regret,
            panel,
            folds,
            fold_inputs,
            user,
            user_weights,
            include_paired,
            individual_paths,
        )
        report["weights_comparison"] = {
            "user": weights_dict(user),
            "full_history": weights_dict(original_weights),
            "averaged_train": ensemble["weights"] if ensemble is not None else None,
        }
        reports[aggregation] = report
        comparisons[aggregation] = paired
    return reports, comparisons


CONSENSUS_NET_METRICS = (
    "historical_sharpe_ratio",
    "annualized_cagr",
    "annualized_volatility",
    "maximum_drawdown",
    "calmar_ratio",
    "sortino_ratio",
)


def _evaluate_consensus_paths(
    fit,
    rows,
    regret,
    panel,
    folds,
    fold_inputs,
    user,
    user_weights,
    include_paired,
    individual_paths,
):
    report = {
        "evaluation": "retrospective_validation_optimization",
        "status": fit.status,
        "diagnostics": fit.diagnostics,
        "regret": regret,
        "weights": dict(zip(panel.assets, fit.weights.tolist(), strict=True))
        if fit.weights is not None
        else None,
        "folds": [
            {
                **{key: value for key, value in row.items() if key != "individual_weights"},
                "fold": fold["fold"],
                "validation": fold["validation"],
            }
            for row, fold in zip(rows, folds, strict=True)
        ],
    }
    compare = user is not None and include_paired
    records = []
    for fold, row, model, (values, rf, fees, metrics, error) in zip(
        folds, report["folds"], rows, fold_inputs, strict=True
    ):
        optimized = None
        if fit.weights is not None:
            try:
                optimized = validation_metrics(
                    values, fit.weights, rf, include_wealth=compare, **fees
                )
                row["realized_metrics"] = {key: optimized[key] for key in CONSENSUS_NET_METRICS}
            except (AnalyticsError, np.linalg.LinAlgError) as exc:
                row["realized_error"] = str(exc)
        elif (weights := model.get("individual_weights")) is not None:
            number = fold["fold"]
            if number not in individual_paths:
                try:
                    individual = validation_metrics(values, weights, rf, **fees)
                    individual_paths[number] = {
                        "individual_realized_metrics": {
                            key: individual[key] for key in CONSENSUS_NET_METRICS
                        }
                    }
                except (AnalyticsError, np.linalg.LinAlgError) as exc:
                    individual_paths[number] = {"individual_realized_error": str(exc)}
            row.update(individual_paths[number])
        if compare:
            try:
                problem = error or row.get("realized_error")
                if problem is not None:
                    raise AnalyticsError(problem)
                record = compare_validation(
                    values,
                    rf,
                    user,
                    fit,
                    panel.assets,
                    user_metrics=metrics,
                    optimized_metrics=optimized,
                    include_wealth=True,
                    **fees,
                )
                train_paths = fold.get("paired_comparison", {}).get("wealth_log_f32", {})
                user_wealth = train_paths.get("user")
                if user_wealth is not None:
                    record.setdefault("wealth_log_f32", {})["user"] = user_wealth
            except (AnalyticsError, np.linalg.LinAlgError) as exc:
                record = {"status": "failed", "diagnostics": {"reason": str(exc)}}
            record.update(
                fold=fold["fold"],
                validation=fold["validation"],
                user_portfolio_mode="controlled" if panel.controls_enabled else "passive",
            )
            records.append(record)

    def complete_mean(values):
        return float(np.mean(values)) if values and all(v is not None for v in values) else None

    report["mean_metrics"] = {
        "modeled_sharpe": complete_mean(
            [row.get("consensus_sharpe", {}).get("modeled_sharpe") for row in report["folds"]]
        )
        if fit.weights is not None
        else None,
        **{
            key: complete_mean(
                [row.get("realized_metrics", {}).get(key) for row in report["folds"]]
            )
            for key in CONSENSUS_NET_METRICS
        },
    }
    paired = (
        {
            **summarize(records, metrics=JOINED_METRICS),
            "evaluation": "retrospective_validation_optimization",
            "user_weights": user_weights,
            "user_portfolio_mode": "controlled" if panel.controls_enabled else "passive",
        }
        if compare
        else None
    )
    return report, paired


@reproducible
def analyze_cross_validation(
    panel: ReturnPanel,
    *,
    cv_folds: int = 4,
    objective: str = "gmv",
    target_return: float | None = None,
    risk_free_rate: float = 0.03,
    user_weights: dict | None = None,
    include_efficiency_robustness: bool = True,
    include_paired_comparison: bool = True,
    **options,
) -> dict:
    started = time.perf_counter()
    splits = validate_cv_configuration(
        len(panel.values),
        cv_folds,
        portfolio=True,
        covariance_method=options.get("covariance_method", "sample"),
    )
    constraints, estimate, mean, covariance = prepare(panel, cv_folds=cv_folds, **options)
    fixed_user_weights = user_allocation(panel.assets, user_weights) if user_weights else None
    controls_enabled = panel.controls_enabled
    original_risk = None
    if controls_enabled and objective == "max_return_at_user_risk":
        original_risk = compare_controls(panel, user_weights, record_history=False)["controlled"][
            "net"
        ]["annualized_volatility"]
    original_engine = PortfolioOptimizer(
        mean,
        covariance,
        constraints,
        returns=panel.values,
        covariance_estimate=estimate,
        **panel.differential,
    )
    original = original_engine.optimize(
        objective, risk_free_rate, target_return, fixed_user_weights, user_risk_limit=original_risk
    )
    fold_results, fold_weights = [], []
    paired_enabled = fixed_user_weights is not None and include_paired_comparison
    for number, (training, validation) in enumerate(splits, 1):
        training_risk = None
        result, validation_path = None, None
        train_values, validation_values = panel.values[training], panel.values[validation]
        fold = {
            "fold": number,
            "training": period_description(panel, training),
            "validation": period_description(panel, validation),
            "training_direction": fold_direction(training, validation),
            "training_metrics": None,
            "validation_metrics": None,
            "covariance_parameters": None,
            "covariance_diagnostics": None,
        }
        try:
            if controls_enabled:
                control_train = compare_controls(
                    panel, user_weights, training, record_history=False
                )
                training_risk = control_train["controlled"]["net"]["annualized_volatility"]
                fold["user_training_metrics"] = control_train["controlled"]["net"]
            # Inner covariance selection sees ONLY the outer training array.
            training_estimate = estimate_covariance(
                train_values,
                options.get("covariance_method", "sample"),
                folds=cv_folds,
                target=options.get("shrinkage_target", "identity"),
            )
            training_mean, training_covariance = (
                train_values.mean(0) * 12,
                training_estimate.matrix * 12,
            )
            training_rf = (
                panel.risk_free_returns[training] if panel.risk_free_returns is not None else None
            )
            differential = differential_moments(
                train_values,
                training_rf,
                options.get("covariance_method", "sample"),
                folds=cv_folds,
                target=options.get("shrinkage_target", "identity"),
            )
            training_engine = PortfolioOptimizer(
                training_mean,
                training_covariance,
                constraints,
                returns=train_values,
                covariance_estimate=training_estimate,
                **differential,
            )
            result = training_engine.optimize(
                objective,
                risk_free_rate,
                target_return,
                fixed_user_weights,
                user_risk_limit=training_risk,
            )
            fold.update(
                status=result.status,
                diagnostics=result.diagnostics,
                weights=None,
                differential_covariance_parameters=differential["differential_estimate"].parameters
                if differential
                else {},
                differential_covariance_diagnostics=differential[
                    "differential_estimate"
                ].diagnostics
                if differential
                else {},
                covariance_parameters=training_estimate.parameters,
                covariance_diagnostics=training_estimate.diagnostics,
                training_metrics=None,
                validation_metrics=None,
            )
            if result.weights is not None:
                weights = result.weights
                fold_weights.append(weights)
                fold["weights"] = dict(zip(panel.assets, weights.tolist(), strict=True))
                fold["training_metrics"] = portfolio_metrics(
                    weights,
                    train_values,
                    training_mean,
                    training_covariance,
                    risk_free_rate,
                    risk_free_returns=training_rf,
                    differential=differential,
                    sharpe_covariance=training_engine.sharpe_covariance
                    if objective == "max_sharpe"
                    else None,
                    simulation_options=panel.path_options(training),
                )
                from app.analytics.portfolio_simulator import simulate_portfolio

                validation_rf_path = (
                    panel.risk_free_returns[validation]
                    if panel.risk_free_returns is not None
                    else np.full(len(validation), (1 + risk_free_rate) ** (1 / 12) - 1)
                )
                validation_path = path = simulate_portfolio(
                    validation_values,
                    weights,
                    validation_rf_path,
                    record_history=False,
                    allow_solver_residuals=True,
                    **panel.path_options(validation),
                )
                realized = np.asarray(path["net_returns"])
                realized_return = float(realized.mean() * 12)
                realized_volatility = float(realized.std(ddof=1) * np.sqrt(12))
                fold["validation_metrics"] = {
                    "realized_annual_arithmetic_return": realized_return,
                    "realized_annual_volatility": realized_volatility,
                    "realized_sharpe_ratio": (realized_return - risk_free_rate)
                    / realized_volatility
                    if len(realized) >= 2 and realized_volatility > 1e-10
                    else None,
                    "realized_total_return": float(np.prod(1 + realized) - 1),
                    "historical_cagr": path["net"]["annualized_cagr"],
                    "historical_max_drawdown": path["net"]["maximum_drawdown"],
                    "gross_metrics": path["gross"],
                    "trading_costs": {k: path[k] for k in TRADING_METRICS},
                    "tax_insolvent": path["tax_insolvent"],
                    "historical_sharpe_ratio": None,
                }
                validation_rf = (
                    panel.risk_free_returns[validation]
                    if panel.risk_free_returns is not None
                    else np.full(len(validation), (1 + risk_free_rate) ** (1 / 12) - 1)
                )
                differences = realized - validation_rf
                deviation = differences.std(ddof=1)
                ratio = (
                    float(np.sqrt(12) * differences.mean() / deviation)
                    if deviation > 1e-12
                    else None
                )
                fold["validation_metrics"].update(
                    {
                        "historical_sharpe_ratio": ratio,
                        "risk_free_mean_return": float(validation_rf.mean() * 12),
                        "realized_sharpe_ratio": ratio,
                    }
                )
        except (AnalyticsError, np.linalg.LinAlgError) as exc:
            fold.update(status="failed", weights=None, diagnostics={"reason": str(exc)})
        if fixed_user_weights is not None:
            try:
                method = options.get("covariance_method", "sample")
                fixed_parameters = None
                if method == "cv_linear":
                    fixed_parameters = fold.get("covariance_parameters")
                    if not fixed_parameters:
                        raise AnalyticsError(
                            "Training fold did not produce cv_linear shrinkage parameters."
                        )
                validation_estimate = estimate_covariance(
                    validation_values,
                    method,
                    folds=cv_folds,
                    target=options.get("shrinkage_target", "identity"),
                    fixed_parameters=fixed_parameters,
                )
                fold["efficiency_robustness"] = efficiency_distance(
                    validation_values,
                    validation_estimate.matrix,
                    fixed_user_weights,
                    constraints,
                    estimator_parameters=validation_estimate.parameters,
                    covariance_diagnostics=validation_estimate.diagnostics,
                )
            except Exception as exc:  # Optional diagnostics do not change CV fold outcomes.
                fold["efficiency_robustness"] = {
                    "status": "failed",
                    "diagnostics": {"reason": str(exc)},
                }
        if paired_enabled:
            try:
                trained = (
                    result
                    if result is not None and fold["status"] != "failed"
                    else unsuccessful(
                        "failed",
                        fold["diagnostics"].get("reason", "Training optimization failed."),
                    )
                )
                if result is trained:
                    trained = OptimizationResult(
                        trained.status,
                        trained.weights,
                        dict(
                            trained.diagnostics,
                            covariance_parameters=fold["covariance_parameters"],
                            covariance_diagnostics=fold["covariance_diagnostics"],
                        ),
                    )
                rf = (
                    panel.risk_free_returns[validation]
                    if panel.risk_free_returns is not None
                    else np.full(len(validation), (1 + risk_free_rate) ** (1 / 12) - 1)
                )
                validation_user_metrics = None
                if controls_enabled:
                    comparison = compare_controls(panel, user_weights, validation)
                    fold["portfolio_controls"] = comparison
                    validation_user_metrics = simulation_metrics(
                        comparison["controlled"], include_wealth=True
                    )
                fold["paired_comparison"] = compare_validation(
                    validation_values,
                    rf,
                    fixed_user_weights,
                    trained,
                    panel.assets,
                    user_metrics=validation_user_metrics,
                    optimized_metrics=simulation_metrics(validation_path, include_wealth=True)
                    if validation_path is not None and trained.weights is not None
                    else None,
                    include_wealth=True,
                    **panel.path_options(validation),
                )
            except Exception as exc:
                fold["paired_comparison"] = {
                    "status": "failed",
                    "diagnostics": {"reason": str(exc)},
                }
            fold["paired_comparison"].update(
                fold=number,
                training=fold["training"],
                training_direction=fold["training_direction"],
                validation=fold["validation"],
                user_portfolio_mode="controlled" if controls_enabled else "passive",
            )
        fold_results.append(fold)
    ensemble, stability = None, None
    if len(fold_weights) == cv_folds and original.weights is not None:
        weights = np.stack(fold_weights)
        average = weights.mean(0)
        constraints.require_feasible(average)
        ensemble = describe(
            OptimizationResult(
                "averaged", average, {"constraint_violation": constraints.violation(average)}
            ),
            panel,
            mean,
            covariance,
            risk_free_rate,
        )
        stability = weight_stability(weights, original.weights, constraints)
    paired_summary = None
    if paired_enabled:
        paired_summary = summarize(
            [f["paired_comparison"] for f in fold_results if "paired_comparison" in f],
            metrics=JOINED_METRICS,
        )
        paired_summary.update(
            evaluation="train_to_validation",
            user_portfolio_mode="controlled" if controls_enabled else "passive",
            user_weights=user_weights,
        )
    consensus, consensus_summary = _consensus_result(
        panel,
        splits,
        fold_results,
        objective,
        original.weights,
        ensemble,
        constraints,
        fixed_user_weights,
        user_weights,
        target_return,
        risk_free_rate,
        include_paired_comparison,
        options,
    )
    return {
        **data_diagnostics(panel, estimate, risk_free_rate),
        "status": "complete" if ensemble else "incomplete",
        "assets": panel.assets,
        "currency": "USD",
        "objective": objective,
        "user_portfolio_mode": "controlled" if controls_enabled else "passive",
        "target_return": target_return,
        "risk_free_rate": risk_free_rate,
        "cv_folds": cv_folds,
        "methodology": CV_METHODOLOGY,
        **validation_metadata(len(panel.values), splits),
        "minimum_portfolio_train": MIN_PORTFOLIO_TRAIN,
        "minimum_portfolio_validation": MIN_PORTFOLIO_VALIDATION,
        "minimum_covariance_train": MIN_COVARIANCE_TRAIN,
        "minimum_covariance_validation": MIN_COVARIANCE_VALIDATION,
        "eligible_portfolio_folds": eligible_folds(
            len(panel.values),
            min_train=MIN_PORTFOLIO_TRAIN,
            min_validation=MIN_PORTFOLIO_VALIDATION,
        ),
        "validation_interpretation": (
            "Sample sensitivity and allocation stability diagnostics. Some folds train on "
            "later observations; validation is not a historical investable backtest or "
            "independent forward out-of-sample performance. No embargo or purge gap."
        ),
        "ensemble_evaluation": "full_sample_descriptive_not_independent_out_of_sample",
        "covariance_method": estimate.method,
        "covariance_parameters": estimate.parameters,
        "covariance_diagnostics": estimate.diagnostics,
        "period": period_description(panel, np.arange(len(panel.values))),
        "source_metadata": panel.metadata,
        "original": describe(
            original,
            panel,
            mean,
            covariance,
            risk_free_rate,
            sharpe_covariance=original_engine.sharpe_covariance
            if objective == "max_sharpe"
            else None,
        ),
        "folds": fold_results,
        "paired_comparison": paired_summary,
        "cross_fold_consensus": {objective: consensus["mean"]},
        "consensus_aggregations": {objective: consensus},
        "validation_competitors": (
            {
                objective: {
                    "train": paired_summary,
                    "consensus": consensus_summary["mean"],
                    "rmse": consensus_summary["rmse"],
                    "minimax": consensus_summary["minimax"],
                }
            }
            if paired_enabled
            else {}
        ),
        "efficiency_robustness": {
            "user_weights": dict(zip(panel.assets, fixed_user_weights.tolist(), strict=True)),
            "evaluation": "retrospective_validation_sample_frontiers",
            **summarize_distances(
                [f["efficiency_robustness"] for f in fold_results if f.get("efficiency_robustness")]
            ),
        }
        if fixed_user_weights is not None
        else None,
        "ensemble": ensemble,
        "stability": stability,
        "execution_seconds": time.perf_counter() - started,
    }
