"""Monthly covariance estimators and explicit numerical conditioning diagnostics."""

import numpy as np
from sklearn.covariance import LedoitWolf

from app.analytics.models import AnalyticsError, CovarianceEstimate
from app.analytics.splitting import (
    CV_METHODOLOGY,
    MIN_COVARIANCE_TRAIN,
    MIN_COVARIANCE_VALIDATION,
    fold_direction,
    one_sided_folds,
    validation_metadata,
)


def validate_covariance(matrix: np.ndarray) -> tuple[np.ndarray, dict]:
    matrix = np.asarray(matrix, dtype=float)
    if matrix.ndim != 2 or matrix.shape[0] != matrix.shape[1] or not np.isfinite(matrix).all():
        raise AnalyticsError("Covariance must be square and numerically finite.")
    scale = max(float(np.max(np.abs(matrix))), 1e-14)
    symmetry_error = float(np.max(np.abs(matrix - matrix.T)))
    if symmetry_error > scale * 1e-8:
        raise AnalyticsError("Covariance is not symmetric within numerical tolerance.")
    symmetric = (matrix + matrix.T) / 2
    eigenvalues, vectors = np.linalg.eigh(symmetric)
    if eigenvalues[0] < -scale * 1e-8:
        raise AnalyticsError("Covariance has materially negative eigenvalues.")
    floor = max(float(eigenvalues[-1]) * 1e-10, 1e-14)
    adjusted = np.maximum(eigenvalues, floor)
    nearly_singular = bool(eigenvalues[0] < floor)
    result = (vectors * adjusted) @ vectors.T if nearly_singular else symmetric
    condition = None if eigenvalues[0] <= 0 else float(eigenvalues[-1] / eigenvalues[0])
    diagnostics = {
        "finite": True,
        "symmetry_error": symmetry_error,
        "positive_semidefinite": bool(eigenvalues[0] >= -scale * 1e-8),
        "eigenvalues_before": eigenvalues.tolist(),
        "eigenvalues_after": adjusted.tolist(),
        "condition_number_before": condition,
        "condition_number_after": float(adjusted[-1] / adjusted[0]),
        "nearly_singular": nearly_singular,
        "regularization": "eigenvalue_floor" if nearly_singular else "none",
        "eigenvalue_floor": floor if nearly_singular else None,
        "frobenius_change": float(np.linalg.norm(result - matrix)),
    }
    return result, diagnostics


def _hilbert_kernel(x: np.ndarray) -> np.ndarray:
    root5 = np.sqrt(5)
    result = np.empty_like(x, dtype=float)
    tail = np.abs(x) >= 2 * root5
    z = root5 / x[tail]
    # At |z| <= 1/2, the omitted terms are below double precision.
    series = np.zeros_like(z)
    for j in range(26, -1, -1):
        series = 1 / ((2 * j + 1) * (2 * j + 3)) + z**2 * series
    result[tail] = -3 * z * series / (root5 * np.pi)

    t = x[~tail] / root5
    first = -3 * t / (2 * root5 * np.pi)
    # The logarithmic term tends to zero at both support boundaries.
    interior = np.abs(t) != 1
    u = t[interior]
    inside_support = np.abs(u) < 1
    log_ratio = np.empty_like(u)
    near_zero = u[inside_support]
    log_ratio[inside_support] = np.log1p(-near_zero) - np.log1p(near_zero)
    outside = u[~inside_support]
    log_ratio[~inside_support] = np.log(np.abs(1 - outside)) - np.log(np.abs(1 + outside))
    first[interior] += 3 / (4 * root5 * np.pi) * ((1 - u) * (1 + u)) * log_ratio
    result[~tail] = first
    return result


def centered_returns(values: np.ndarray) -> np.ndarray:
    # Subtract the first observation before averaging to center constants exactly.
    shifted = values - values[0]
    return shifted - shifted.mean(axis=0)


def sample_spectrum(centered: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
    _, singular, vectors = np.linalg.svd(centered, full_matrices=False)
    resolution = float(max(centered.shape) * np.finfo(float).eps * singular[0])
    return singular, vectors, resolution


def nonlinear_covariance(values: np.ndarray) -> np.ndarray:
    """Ledoit-Wolf (2020), equations 4.3, 4.7-4.9, p <= n branch.

    Demean and use n=T-1 as in the authors' analshrink.m. The supported application
    has at most 15 assets, so p>n is deliberately rejected. Exact sample
    dependencies are preserved by applying the formula on the stochastic span.
    """
    values = np.asarray(values, dtype=float)
    n, p = len(values) - 1, values.shape[1]
    if n < 12 or p > n:
        raise AnalyticsError("Analytical nonlinear shrinkage requires n=T-1 >= max(12, assets).")
    singular, directions, resolution = sample_spectrum(centered_returns(values))
    rank = int(np.count_nonzero(singular > resolution))
    if rank == 0:
        return np.zeros((p, p))
    eigenvalues = (singular[:rank] / singular[0]) ** 2
    vectors = directions[:rank].T
    h = n ** (-1 / 3)
    bandwidth = h * eigenvalues[None, :]
    x = (eigenvalues[:, None] - eigenvalues[None, :]) / bandwidth
    root5 = np.sqrt(5)
    density = np.mean(3 / (4 * root5) * np.maximum(1 - x**2 / 5, 0) / bandwidth, axis=1)
    hilbert_kernel = _hilbert_kernel(x)
    hilbert = np.mean(hilbert_kernel / bandwidth, axis=1)
    ratio = rank / n
    shrunk = eigenvalues / (
        (np.pi * ratio * eigenvalues * density) ** 2
        + (1 - ratio - np.pi * ratio * eigenvalues * hilbert) ** 2
    )
    return ((vectors * shrunk) @ vectors.T) * (singular[0] ** 2 / n)


def linear_covariance(values: np.ndarray, intensity: float, target: str) -> np.ndarray:
    if not 0 <= intensity <= 1 or target not in {"identity", "diagonal"}:
        raise AnalyticsError("Invalid linear shrinkage intensity or target.")
    sample = np.atleast_2d(np.cov(values, rowvar=False, ddof=1))
    destination = (
        np.eye(sample.shape[0]) * np.trace(sample) / sample.shape[0]
        if target == "identity"
        else np.diag(np.diag(sample))
    )
    return (1 - intensity) * sample + intensity * destination


def gaussian_nll(validation: np.ndarray, mean: np.ndarray, covariance: np.ndarray) -> float:
    """Per-observation Gaussian NLL; validation residuals use the training mean."""
    factor = np.linalg.cholesky(covariance)
    residuals = np.linalg.solve(factor, (validation - mean).T)
    return float(
        0.5
        * (
            validation.shape[1] * np.log(2 * np.pi)
            + 2 * np.log(np.diag(factor)).sum()
            + np.mean(np.sum(residuals**2, axis=0))
        )
    )


def select_shrinkage(values: np.ndarray, folds: int = 4, target: str = "identity") -> dict:
    splits = one_sided_folds(
        len(values), folds, min_train=MIN_COVARIANCE_TRAIN, min_validation=MIN_COVARIANCE_VALIDATION
    )
    grid = np.linspace(0, 1, 101)
    candidates = ("identity", "diagonal") if target == "auto" else (target,)
    totals = np.zeros((len(candidates), len(grid)))
    for train, validation in splits:
        training = values[train]
        for j, candidate in enumerate(candidates):
            if target != "auto":
                for i, intensity in enumerate(grid):
                    matrix, _ = validate_covariance(
                        linear_covariance(training, float(intensity), candidate)
                    )
                    totals[j, i] += len(validation) * gaussian_nll(
                        values[validation], training.mean(0), matrix
                    )
                continue
            # The same Gaussian likelihood in the eigenbasis, evaluated for the whole grid.
            sample = np.atleast_2d(np.cov(training, rowvar=False, ddof=1))
            destination = linear_covariance(training, 1.0, candidate)
            alpha = grid[:, None, None]
            eigenvalues, vectors = np.linalg.eigh((1 - alpha) * sample + alpha * destination)
            floor = np.maximum(eigenvalues[:, -1:] * 1e-10, 1e-14)
            eigenvalues = np.maximum(eigenvalues, floor)
            residuals = values[validation] - training.mean(0)
            second_moment = residuals.T @ residuals / len(residuals)
            projected = np.sum(vectors * (second_moment @ vectors), axis=-2)
            totals[j] += (
                0.5
                * len(validation)
                * (
                    training.shape[1] * np.log(2 * np.pi)
                    + np.log(eigenvalues).sum(axis=-1)
                    + (projected / eigenvalues).sum(axis=-1)
                )
            )
    # K=2 can leave a central unvalidated interval; average over validated rows only.
    row, best = np.unravel_index(np.argmin(totals), totals.shape)
    scores = totals[row] / sum(len(validation) for _, validation in splits)
    return {
        "target": candidates[row],
        "intensity": float(grid[best]),
        "folds": folds,
        "criterion": "validation_gaussian_nll",
        "methodology": CV_METHODOLOGY,
        **validation_metadata(len(values), splits),
        "minimum_train": MIN_COVARIANCE_TRAIN,
        "minimum_validation": MIN_COVARIANCE_VALIDATION,
        "split_periods": [
            {
                "fold": number,
                "training_start_index": int(train[0]),
                "training_end_index": int(train[-1]),
                "training_observations": len(train),
                "validation_start_index": int(validation[0]),
                "validation_end_index": int(validation[-1]),
                "validation_observations": len(validation),
                "training_direction": fold_direction(train, validation),
            }
            for number, (train, validation) in enumerate(splits, 1)
        ],
        "grid": grid.tolist(),
        "nll_scores": scores.tolist(),
    }


def estimate_covariance(
    values: np.ndarray,
    method: str = "sample",
    *,
    folds: int = 4,
    target: str = "identity",
    fixed_parameters: dict | None = None,
) -> CovarianceEstimate:
    values = np.asarray(values, dtype=float)
    if values.ndim != 2 or len(values) < 2 or values.shape[1] < 1 or not np.isfinite(values).all():
        raise AnalyticsError("Covariance estimation requires a finite monthly return matrix.")
    parameters = {}
    if method == "sample":
        matrix = np.atleast_2d(np.cov(values, rowvar=False, ddof=1))
    elif method == "ledoit_wolf":
        estimator = LedoitWolf().fit(values)
        matrix = estimator.covariance_
        parameters = {"target": "identity", "intensity": float(estimator.shrinkage_), "ddof": 0}
    elif method == "nonlinear":
        matrix = nonlinear_covariance(values)
        parameters = {
            "effective_observations": len(values) - 1,
            "bandwidth": (len(values) - 1) ** (-1 / 3),
        }
    elif method == "cv_linear":
        parameters = fixed_parameters or select_shrinkage(values, folds, target)
        matrix = linear_covariance(values, parameters["intensity"], parameters["target"])
    else:
        raise AnalyticsError(f"Unknown covariance method: {method}.")
    regularized, diagnostics = validate_covariance(matrix)
    return CovarianceEstimate(
        regularized,
        method,
        diagnostics,
        parameters,
        unregularized=(matrix + matrix.T) / 2 if diagnostics["nearly_singular"] else None,
    )
