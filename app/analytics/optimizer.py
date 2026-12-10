import time
from functools import cached_property
from itertools import combinations, product
from math import comb

import cvxpy as cp
import numpy as np
from scipy.optimize import linprog

from app.analytics.constraints import AllocationConstraints
from app.analytics.estimators import centered_returns, sample_spectrum
from app.analytics.models import AnalyticsError, OptimizationResult


class PortfolioOptimizer:
    """Reusable parameterized CVXPY QPs; annual means/covariances at the boundary."""

    def __init__(
        self,
        mean: np.ndarray,
        covariance: np.ndarray,
        constraints: AllocationConstraints,
        *,
        differential_mean=None,
        differential_covariance=None,
        differential_estimate=None,
        differential_returns=None,
        returns=None,
        covariance_estimate=None,
    ):
        self.differential_mean, self.differential_covariance = (
            differential_mean,
            differential_covariance,
        )
        self.mean, self.covariance, self.constraints = mean, covariance, constraints
        self.sharpe_returns = differential_returns if differential_mean is not None else returns
        self.sharpe_estimate = (
            differential_estimate if differential_mean is not None else covariance_estimate
        )
        self.weights = cp.Variable(len(mean))
        self.target = cp.Parameter()
        self.aversion = cp.Parameter(nonneg=True)
        self.rules = constraints.cvx(self.weights)
        variance = cp.quad_form(self.weights, cp.psd_wrap(covariance))
        self.gmv_problem = cp.Problem(cp.Minimize(variance), self.rules)
        self.target_problem = cp.Problem(
            cp.Minimize(variance), self.rules + [mean @ self.weights >= self.target]
        )
        self.return_problem = cp.Problem(cp.Maximize(mean @ self.weights), self.rules)
        self.utility_problem = cp.Problem(
            cp.Minimize(variance - self.aversion * (mean @ self.weights)), self.rules
        )

    def _solve(
        self,
        problem: cp.Problem,
        variable: cp.Variable,
        *,
        normalize: bool = False,
        retry_within_tolerance: bool = False,
    ) -> OptimizationResult:
        started = time.perf_counter()
        tolerances = (1e-10, 1e-8) if retry_within_tolerance else (1e-10,)
        try:
            for tolerance in tolerances:
                problem.solve(
                    solver="CLARABEL",
                    max_iter=300,
                    tol_gap_abs=tolerance,
                    tol_feas=tolerance,
                    tol_gap_rel=tolerance,
                )
                if problem.status != cp.OPTIMAL_INACCURATE:
                    break
        except cp.SolverError as exc:
            return OptimizationResult(
                "solver_error", None, {"solver": "CLARABEL", "reason": str(exc)}
            )
        stats = problem.solver_stats
        diagnostics = {
            "solver": "CLARABEL",
            "solver_status": problem.status,
            "solve_seconds": stats.solve_time,
            "iterations": stats.num_iters,
            "wall_seconds": time.perf_counter() - started,
        }
        retried = tolerance != tolerances[0]
        if retried:
            diagnostics["solver_tolerance"] = tolerance
        if problem.status != cp.OPTIMAL or variable.value is None:
            return OptimizationResult(
                "optimal_inaccurate" if retried else str(problem.status), None, diagnostics
            )
        weights = np.asarray(variable.value).ravel()
        if normalize:
            if weights.sum() <= 0:
                return OptimizationResult("normalization_failed", None, diagnostics)
            weights = weights / weights.sum()
        diagnostics["constraint_violation"] = self.constraints.violation(weights)
        try:
            self.constraints.require_feasible(weights)
        except AnalyticsError as exc:
            return OptimizationResult(
                "constraint_violation", None, dict(diagnostics, reason=str(exc))
            )
        return OptimizationResult("optimal", weights, diagnostics)

    def gmv(self) -> OptimizationResult:
        return self._solve(self.gmv_problem, self.weights)

    def max_return_at_user_risk(
        self,
        user_weights,
        *,
        training_volatility=None,
        retry_within_tolerance=False,
    ) -> OptimizationResult:
        if user_weights is None:
            raise AnalyticsError("My Portfolio requires explicit user_weights.")
        user_weights = np.asarray(user_weights, dtype=float)
        if user_weights.shape != self.mean.shape or not np.isfinite(user_weights).all():
            raise AnalyticsError("My Portfolio requires aligned finite user_weights.")
        self.constraints.require_feasible(user_weights)
        limit = float(user_weights @ self.covariance @ user_weights)
        if training_volatility is not None:
            if not np.isfinite(training_volatility) or training_volatility < 0:
                raise AnalyticsError("Training volatility must be finite and nonnegative.")
            limit = float(training_volatility) ** 2
            minimum = self.gmv()
            if minimum.weights is None:
                return minimum
            minimum_risk = float(
                np.sqrt(max(0, minimum.weights @ self.covariance @ minimum.weights))
            )
            if training_volatility + 1e-7 < minimum_risk:
                return OptimizationResult(
                    "risk_infeasible",
                    None,
                    {
                        "reason": (
                            "Controlled Train volatility is below the minimum risk achievable "
                            "by the optimizer under the selected constraints."
                        ),
                        "training_user_volatility": training_volatility,
                        "minimum_achievable_volatility": minimum_risk,
                        "risk_budget_source": "controlled_training_path",
                    },
                )
        risk_limit = float(np.sqrt(max(0, limit)))
        # Express the volatility bound directly as a second-order cone. The
        # generic quadratic epigraph can lose feasibility precision at a
        # maximum-return corner where the volatility bound is also tight.
        risk_factor = np.linalg.cholesky(self.covariance).T
        problem = cp.Problem(
            cp.Maximize(self.mean @ self.weights),
            self.rules + [cp.SOC(risk_limit, risk_factor @ self.weights)],
        )
        retry = {"retry_within_tolerance": True} if retry_within_tolerance else {}
        result = self._solve(problem, self.weights, **retry)
        result.diagnostics["formulation"] = "volatility_second_order_cone"
        result.diagnostics["training_user_volatility"] = risk_limit
        result.diagnostics["risk_budget_source"] = (
            "controlled_training_path"
            if training_volatility is not None
            else "fixed_weight_covariance"
        )
        result.diagnostics["risk_tolerance"] = 1e-7
        candidate = result.weights
        if result.status == cp.OPTIMAL_INACCURATE and self.weights.value is not None:
            candidate = np.asarray(self.weights.value).ravel()
        if candidate is not None and np.isfinite(candidate).all():
            risk = float(np.sqrt(max(0, candidate @ self.covariance @ candidate)))
            result.diagnostics["candidate_volatility"] = risk
            result.diagnostics["candidate_risk_excess"] = risk - risk_limit
            result.diagnostics["candidate_constraint_violation"] = self.constraints.violation(
                candidate
            )
            if result.weights is not None and risk > risk_limit + 1e-7:
                return OptimizationResult("risk_violation", None, result.diagnostics)
        return result

    def maximum_return(self) -> OptimizationResult:
        return self._solve(self.return_problem, self.weights)

    def target_return(self, target: float, *, retry_within_tolerance=False) -> OptimizationResult:
        self.target.value = target
        retry = {"retry_within_tolerance": True} if retry_within_tolerance else {}
        result = self._solve(self.target_problem, self.weights, **retry)
        if result.weights is not None and float(self.mean @ result.weights) < target - 1e-7:
            return OptimizationResult("target_violation", None, result.diagnostics)
        return result

    def utility(self, return_preference: float) -> OptimizationResult:
        # Equivalent to maximizing mu'w - gamma*w'Sigma*w with gamma=1/preference.
        self.aversion.value = return_preference
        return self._solve(self.utility_problem, self.weights)

    def max_sharpe(self, risk_free_rate: float = 0.03) -> OptimizationResult:
        result = self._max_sharpe(risk_free_rate)
        if self.differential_mean is not None:
            result.diagnostics["sharpe_objective"] = "estimated_differential_returns"
        return result

    def sharpe_mean(self, risk_free_rate):
        return (
            self.differential_mean
            if self.differential_mean is not None
            else self.mean - risk_free_rate
        )

    @cached_property
    def sharpe_covariance(self):
        if self.sharpe_estimate is not None and self.sharpe_estimate.unregularized is not None:
            return self.sharpe_estimate.unregularized * 12
        return (
            self.differential_covariance if self.differential_mean is not None else self.covariance
        )

    @cached_property
    def sharpe_sample_spectrum(self):
        if self.sharpe_returns is not None:
            s, basis, resolution = sample_spectrum(centered_returns(self.sharpe_returns))
            annual = np.sqrt(12 / (len(self.sharpe_returns) - 1))
            mask = s > resolution
            return basis[mask], s[mask] * annual, resolution * annual
        eigenvalues, vectors = np.linalg.eigh(self.sharpe_covariance)
        tolerance = len(eigenvalues) * np.finfo(float).eps * max(0.0, eigenvalues[-1])
        mask = eigenvalues > tolerance
        return vectors[:, mask].T, np.sqrt(eigenvalues[mask]), np.sqrt(tolerance)

    def sharpe_historical_volatility(self, weights):
        basis, sd, _ = self.sharpe_sample_spectrum
        return float(np.linalg.norm(sd * (basis @ weights)))

    def sharpe_has_risk(self, weights):
        basis, _, resolution = self.sharpe_sample_spectrum
        return len(basis) == len(weights) or (
            self.sharpe_historical_volatility(weights) > resolution * np.linalg.norm(weights)
        )

    def _sharpe_linear_fit(self, direction, equalities=None):
        rules = self.constraints
        # Vertex solutions avoid mistaking interior-point residuals at zero
        # weight bounds for positive sample risk.
        budget = np.ones((1, len(direction)))
        groups = bool(rules.group_names)
        result = linprog(
            -direction,
            A_ub=np.vstack((rules.group_matrix, -rules.group_matrix)) if groups else None,
            b_ub=np.r_[rules.group_upper, -rules.group_lower] if groups else None,
            A_eq=np.vstack((budget, equalities)) if equalities is not None else budget,
            b_eq=np.r_[1.0, np.zeros(len(equalities))] if equalities is not None else [1.0],
            bounds=list(zip(rules.lower, rules.upper, strict=True)),
            method="highs",
            options={"primal_feasibility_tolerance": 1e-10, "dual_feasibility_tolerance": 1e-10},
        )
        if result.success:
            return OptimizationResult("optimal", result.x, {"solver": "HiGHS"})
        return OptimizationResult(
            "infeasible" if result.status == 2 else "sharpe_optimization_error",
            None,
            {"solver": "HiGHS", "reason": result.message},
        )

    def _risky_allocation(self, equalities=None):
        # A direction is zero throughout the feasible polytope iff both its linear extrema are zero.
        basis, _, _ = self.sharpe_sample_spectrum
        for direction in basis:
            for sign in (1, -1):
                result = self._sharpe_linear_fit(sign * direction, equalities)
                if result.weights is None or self.sharpe_has_risk(result.weights):
                    return result
        return OptimizationResult(
            "undefined_sharpe",
            None,
            {"reason": "No feasible allocation has positive sample excess-return risk."},
        )

    def _max_sharpe(self, risk_free_rate):
        excess = self.sharpe_mean(risk_free_rate)
        covariance = self.sharpe_covariance
        basis, _, _ = self.sharpe_sample_spectrum
        if not len(basis):
            return OptimizationResult(
                "undefined_sharpe",
                None,
                {"reason": "The feasible domain has zero sample excess-return risk."},
            )
        mean_scale = float(np.max(np.abs(excess)))
        normalized_excess = excess / mean_scale if mean_scale else excess
        # Relative tolerance for signs of dimensionless excess means.
        mean_resolution = 32 * len(excess) * np.finfo(float).eps
        if len(basis) < len(excess):
            null_fit = self._sharpe_linear_fit(normalized_excess, basis)
            if null_fit.weights is not None and not self.sharpe_has_risk(null_fit.weights):
                risky = self._risky_allocation()
                if risky.weights is None:
                    return risky
                if normalized_excess @ null_fit.weights > mean_resolution:
                    return OptimizationResult(
                        "unbounded_sharpe",
                        None,
                        {
                            "reason": (
                                "A feasible portfolio has positive excess return "
                                "and zero sample excess-return risk."
                            )
                        },
                    )
            elif null_fit.weights is None and null_fit.status != "infeasible":
                return null_fit

        attainable = self._solve(
            cp.Problem(cp.Maximize(normalized_excess @ self.weights), self.rules), self.weights
        )
        if attainable.weights is None:
            return attainable
        best_mean = normalized_excess @ attainable.weights
        if best_mean <= mean_resolution:
            if best_mean >= -mean_resolution:
                boundary = attainable
                if not self.sharpe_has_risk(attainable.weights):
                    boundary = self._risky_allocation(normalized_excess[None, :])
                if boundary.weights is not None:
                    boundary.diagnostics["formulation"] = "zero_excess_return_boundary"
                    return boundary
                if boundary.status != "undefined_sharpe":
                    return boundary
            return self._negative_sharpe(normalized_excess, covariance)

        # Unit-scale mean and covariance preserve the optimal allocation.
        covariance_scale = float(np.max(np.abs(covariance)))
        if not covariance_scale:
            return OptimizationResult(
                "undefined_sharpe",
                None,
                {"reason": "The estimated excess-return covariance is zero."},
            )
        y, scale = cp.Variable(len(excess)), cp.Variable(nonneg=True)
        problem = cp.Problem(
            cp.Minimize(cp.quad_form(y, cp.psd_wrap(covariance / covariance_scale))),
            self.constraints.cvx(y, scale) + [normalized_excess @ y == 1],
        )
        result = self._solve(problem, y, normalize=True)
        result.diagnostics["formulation"] = "homogeneous_convex_qp"
        if result.weights is not None and (
            not self.sharpe_has_risk(result.weights)
            or result.weights @ covariance @ result.weights <= 0
        ):
            return OptimizationResult(
                "sharpe_optimization_error",
                None,
                dict(
                    result.diagnostics,
                    reason="The optimizer returned nonpositive excess-return risk.",
                ),
            )
        return result

    def _negative_sharpe(self, excess: np.ndarray, covariance: np.ndarray) -> OptimizationResult:
        # With excess'w < 0 everywhere, maximizing Sharpe is equivalent to
        # maximizing ||Sigma^(1/2)w|| / (-excess'w). Its maximum on a polytope
        # is attained at a vertex (linear-fractional image followed by a norm).
        # Exhaustively enumerate vertices; never substitute a local optimum.
        rules, n = self.constraints, len(excess)
        candidates = []
        examined = 0
        if not rules.group_names:
            for free in range(n):
                others = [i for i in range(n) if i != free]
                choices = [sorted({rules.lower[i], rules.upper[i]}) for i in others]
                for boundary in product(*choices):
                    w = np.zeros(n)
                    w[others] = boundary
                    w[free] = 1 - w.sum()
                    examined += 1
                    if rules.violation(w) <= 1e-9:
                        candidates.append(w)
        else:
            matrix = np.vstack((np.eye(n), -np.eye(n), rules.group_matrix, -rules.group_matrix))
            bound = np.concatenate(
                (rules.upper, -rules.lower, rules.group_upper, -rules.group_lower)
            )
            count = comb(len(bound), n - 1)
            if count > 300000:
                return OptimizationResult(
                    "computational_limit",
                    None,
                    {
                        "reason": "Nonpositive-excess Max Sharpe exceeds 300,000 vertex bases.",
                        "candidate_bases": count,
                    },
                )
            for active in combinations(range(len(bound)), n - 1):
                system = np.vstack((np.ones(n), matrix[list(active)]))
                examined += 1
                try:
                    w = np.linalg.solve(system, np.r_[1, bound[list(active)]])
                except np.linalg.LinAlgError:
                    continue
                if rules.violation(w) <= 1e-9:
                    candidates.append(w)
        candidates = [w for w in candidates if self.sharpe_has_risk(w) and w @ covariance @ w > 0]
        if not candidates:
            return OptimizationResult("vertex_enumeration_failed", None, {})
        weights = max(candidates, key=lambda w: float(excess @ w / np.sqrt(w @ covariance @ w)))
        rules.require_feasible(weights)
        return OptimizationResult(
            "optimal",
            weights,
            {
                "formulation": "exhaustive_vertex_enumeration_nonpositive_excess",
                "examined_bases": examined,
                "constraint_violation": rules.violation(weights),
            },
        )

    def optimize(
        self,
        objective: str,
        risk_free_rate: float = 0.03,
        target_return: float | None = None,
        user_weights=None,
        *,
        user_risk_limit=None,
    ) -> OptimizationResult:
        if objective == "gmv":
            return self.gmv()
        if objective == "max_return_at_user_risk":
            if user_risk_limit is not None:
                return self.max_return_at_user_risk(
                    user_weights, training_volatility=user_risk_limit
                )
            return self.max_return_at_user_risk(user_weights)
        if objective == "max_sharpe":
            return self.max_sharpe(risk_free_rate)
        if objective == "target_return" and target_return is not None:
            return self.target_return(target_return)
        raise AnalyticsError("Unknown objective or missing target expected return.")
