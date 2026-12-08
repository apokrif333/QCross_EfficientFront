import numpy as np


def historical_metrics(monthly: np.ndarray) -> dict:
    """Summarize an existing monthly portfolio path, including initial wealth."""
    monthly = np.asarray(monthly, dtype=float)
    wealth = np.concatenate(([1.0], np.cumprod(1 + monthly)))
    peak = np.maximum.accumulate(wealth)
    drawdown = np.divide(wealth, peak, out=np.zeros_like(wealth), where=peak > 0) - 1
    cagr = -1.0 if np.any(monthly == -1) else float(np.expm1(np.log1p(monthly).mean() * 12))
    return {"historical_cagr": cagr, "historical_max_drawdown": float(-drawdown.min())}


def _rolling_three_year_counts(wealth: list[float | None]) -> dict[str, int]:
    values = np.asarray(wealth, dtype=float)
    start, end = values[:-36], values[36:]
    valid = np.isfinite(start) & np.isfinite(end) & (start > 0) & (end >= 0)
    with np.errstate(divide="ignore", over="ignore"):
        annualized = np.expm1((np.log(end[valid]) - np.log(start[valid])) / 3)
    finite = annualized[np.isfinite(annualized)]
    return {"positive": int(np.count_nonzero(finite > 0)), "total": int(finite.size)}


def portfolio_metrics(
    weights: np.ndarray,
    values: np.ndarray,
    mean: np.ndarray,
    covariance: np.ndarray,
    risk_free_rate: float = 0.03,
    *,
    risk_free_returns=None,
    differential=None,
    simulation_options=None,
    history_months=None,
    sharpe_covariance=None,
) -> dict:
    from app.analytics.portfolio_simulator import TRADING_METRICS, simulate_portfolio
    from app.analytics.references import sharpe_metrics

    rf = (
        risk_free_returns
        if risk_free_returns is not None
        else np.full(len(values), (1 + risk_free_rate) ** (1 / 12) - 1)
    )
    simulation = simulate_portfolio(
        values,
        weights,
        rf,
        record_history=False,
        allow_solver_residuals=True,
        **(simulation_options or {}),
    )
    net, gross = simulation["net"], simulation["gross"]
    expected = float(weights @ mean)
    volatility = float(np.sqrt(max(0, weights @ covariance @ weights)))
    if risk_free_returns is None:
        sharpe = sharpe_metrics(
            weights,
            values,
            rf,
            mean - risk_free_rate,
            covariance if sharpe_covariance is None else sharpe_covariance,
        )
        sharpe["risk_free_mean_return"] = risk_free_rate
    else:
        estimate = differential.get("differential_estimate")
        raw = estimate.unregularized if estimate is not None else None
        sharpe = sharpe_metrics(
            weights,
            values,
            risk_free_returns,
            differential["differential_mean"],
            differential["differential_covariance"] if raw is None else raw * 12,
        )
    return {
        **sharpe,
        "expected_return": expected,
        "volatility": volatility,
        "historical_volatility": net["annualized_volatility"],
        "historical_cagr": net["annualized_cagr"],
        "historical_max_drawdown": net["maximum_drawdown"],
        "historical_sharpe_ratio": net["historical_sharpe_ratio"],
        "historical_arithmetic_return": net["annualized_arithmetic_return"],
        "terminal_wealth": net["terminal_wealth"],
        "tax_insolvent": simulation["tax_insolvent"],
        "rolling_3y": _rolling_three_year_counts(simulation["net_wealth"]),
        "gross_historical_metrics": gross,
        **(
            {
                "wealth_history": {
                    "months": history_months,
                    "net": simulation["net_wealth"],
                    "gross": simulation["gross_wealth"],
                }
            }
            if history_months is not None
            else {}
        ),
        "trading_costs": {k: simulation[k] for k in TRADING_METRICS},
    }


def correlation_diagnostics(values: np.ndarray, assets: list[str]) -> dict:
    sample = np.cov(values, rowvar=False, ddof=1)
    scales = np.sqrt(np.maximum(np.diag(sample), 0))
    divisor = np.outer(scales, scales)
    correlation = np.divide(sample, divisor, out=np.full_like(sample, np.nan), where=divisor > 0)
    warnings = [
        f"Correlation is undefined for zero-variance asset {assets[i]}."
        for i in range(len(assets))
        if scales[i] == 0
    ]
    for i in range(len(assets)):
        for j in range(i + 1, len(assets)):
            if abs(correlation[i, j]) > 0.98:
                warnings.append(f"Absolute correlation exceeds 0.98: {assets[i]}, {assets[j]}.")
    return {
        "matrix": [[float(x) if np.isfinite(x) else None for x in row] for row in correlation],
        "warnings": warnings,
    }
