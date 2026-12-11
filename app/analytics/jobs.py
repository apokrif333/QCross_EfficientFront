"""Small bounded in-memory process runner; no uncontrolled executor threads/queues."""

import asyncio
import multiprocessing as mp
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from typing import Any

from app.db.history import history_usage


class JobCapacityError(RuntimeError):
    pass


CALIBRATION_KINDS = {"bootstrap-calibration", "bootstrap-calibration-holdout"}
PROGRESS_KINDS = CALIBRATION_KINDS | {
    "pairwise-momentum",
    "pairwise-momentum-random",
    "pairwise-momentum-temporal",
    "adaptive-markets",
    "adaptive-momentum",
    "stability-samples",
    "stability-analysis",
    "factor-analysis",
    "factor-bootstrap",
}


def _worker(connection, panel, kind: str, options: dict) -> None:
    # Imports inside the worker keep process management independent of numerical code.
    from threadpoolctl import threadpool_limits

    from app.analytics import factor_stability
    from app.analytics.adaptive_markets import create_markets
    from app.analytics.adaptive_momentum import adaptive_path, adaptive_real, analyze_adaptive
    from app.analytics.bootstrap import analyze_bootstrap, analyze_resampled_frontier
    from app.analytics.bootstrap_calibration import analyze_calibration
    from app.analytics.bootstrap_samples import generate_bootstrap_samples, read_indices
    from app.analytics.combined_controls import analyze_bootstrap_combined_sensitivity
    from app.analytics.cross_validation import analyze_cross_validation
    from app.analytics.frontier import analyze_frontier
    from app.analytics.pairwise_momentum import (
        analyze_pairwise_momentum,
        analyze_random_market,
        analyze_temporal_stability,
    )
    from app.analytics.portfolio_controls import (
        analyze_asset_trend_sensitivity,
        analyze_bootstrap_downside_sensitivity,
        analyze_bootstrap_trend_sensitivity,
        has_enabled_trend_rules,
    )
    from app.analytics.rebalancing import analyze_rebalancing
    from app.analytics.rebalancing_stability import analyze_stability, generate_stability
    from app.analytics.rolling_efficiency import analyze_rolling_efficiency

    handlers = {
        "frontier": analyze_frontier,
        "cross-validation": analyze_cross_validation,
        "bootstrap": analyze_bootstrap,
        "bootstrap-samples": generate_bootstrap_samples,
        "resampled-frontier": analyze_resampled_frontier,
        "rolling-efficiency": analyze_rolling_efficiency,
        "rebalancing-optimization": analyze_rebalancing,
        "stability-samples": generate_stability,
        "stability-analysis": analyze_stability,
        "asset-trend-sensitivity": analyze_asset_trend_sensitivity,
        "bootstrap-trend-sensitivity": analyze_bootstrap_trend_sensitivity,
        "bootstrap-downside-sensitivity": analyze_bootstrap_downside_sensitivity,
        "bootstrap-combined-sensitivity": analyze_bootstrap_combined_sensitivity,
        "bootstrap-calibration": analyze_calibration,
        "bootstrap-calibration-holdout": analyze_calibration,
        "pairwise-momentum": analyze_pairwise_momentum,
        "pairwise-momentum-random": analyze_random_market,
        "pairwise-momentum-temporal": analyze_temporal_stability,
        "adaptive-markets": create_markets,
        "adaptive-momentum": analyze_adaptive,
        "adaptive-momentum-path": adaptive_path,
        "adaptive-momentum-real": adaptive_real,
        "factor-analysis": factor_stability.analyze,
        "factor-samples": factor_stability.generate_samples,
        "factor-bootstrap": factor_stability.analyze_bootstrap,
        "factor-detail": factor_stability.detail,
    }
    try:
        api_request = options.pop("_api_request", None)
        versions = options.pop("_history_versions", {})
        progress = None

        def report_progress(update):
            nonlocal progress
            progress = update
            connection.send({"progress": update})

        if kind in PROGRESS_KINDS:
            options["_report_progress"] = report_progress
        validation_file = options.pop("_bootstrap_validation_file", None)
        if validation_file is not None:
            options["_sample_indices"] = read_indices(validation_file)[:, -len(panel.returns) :]
        bootstrap_control_source = None
        user_weights = options.get("user_weights")
        if (
            kind == "bootstrap"
            and panel.controls_enabled
            and (
                panel.control_config.get("mode") in {"downside_vol", "trend_tv"}
                or has_enabled_trend_rules(panel, user_weights)
            )
        ):
            indices_file = options.get("_bootstrap_indices_file")
            if indices_file is None:
                indices_file = options["_sample_indices"] = []
            bootstrap_control_source = (panel, user_weights, indices_file)
        with threadpool_limits(limits=1):
            result = handlers[kind](panel, **options)
        if kind in {"stability-samples", "stability-analysis"}:
            result = {
                "stability_lab": True,
                "reproducibility": result.pop("reproducibility"),
                "data": result,
            }
        if kind.startswith("factor-"):
            result = {
                "factor_lab": True,
                "reproducibility": result.pop("reproducibility"),
                "data": result,
            }
        calibration_details = None
        if kind in CALIBRATION_KINDS:
            result, calibration_details = result
        result["reproducibility"]["api_request"] = api_request
        if versions:
            result["reproducibility"]["data_versions"] = versions
        result["reproducibility"]["random_seed"] = (
            api_request.get("random_seed") if api_request else None
        )
        result["reproducibility"]["optimization_parameters"] = {
            k: v
            for k, v in options.items()
            if k != "bootstrap_control_cache" and not k.startswith("_")
        }
        if progress is not None:
            report_progress({**progress, "phase": "transferring"})
        connection.send(
            {
                "result": result,
                "bootstrap_control_source": bootstrap_control_source,
                "calibration_details": calibration_details,
            }
        )
    except Exception as exc:
        connection.send({"error": f"{type(exc).__name__}: {exc}"})
    finally:
        connection.close()


@dataclass
class _Job:
    job_id: str
    kind: str
    submitted_at: str
    started: float
    process: Any
    connection: Any
    status: str = "running"
    result: dict | None = None
    error: str | None = None
    progress: dict | None = None
    finished: float | None = None
    bootstrap_control_source: tuple[Any, dict, Path | list] | None = None
    calibration_source: tuple[Any, dict] | None = None
    calibration_details: dict | None = None
    calibration_holdout_job_id: str | None = None
    calibration_holdout_period: tuple | None = None
    pairwise_source: tuple[Any, dict] | None = None


class AnalyticsJobs:
    def __init__(
        self,
        *,
        workers: int = 2,
        timeout_seconds: float = 300,
        max_jobs: int = 32,
        retention_seconds: float = 3600,
    ) -> None:
        self.workers, self.timeout = workers, timeout_seconds
        self.max_jobs, self.retention = max_jobs, retention_seconds
        self.context = mp.get_context("spawn")
        self.jobs: dict[str, _Job] = {}
        self.viewed_holdouts: list[tuple] = []
        self.lock = RLock()

    def _timeout(self, job: _Job) -> float:
        if job.kind in {
            "adaptive-momentum",
            "stability-samples",
            "stability-analysis",
            "factor-analysis",
            "factor-bootstrap",
        }:
            return max(self.timeout, 1800)
        return (
            max(self.timeout, 600)
            if job.kind in CALIBRATION_KINDS | {"pairwise-momentum-random"}
            else self.timeout
        )

    def _finish(self, job: _Job) -> None:
        if job.process.is_alive():
            job.process.join(timeout=0.1)
        if job.process.is_alive():
            job.process.terminate()
            job.process.join(timeout=0.5)
        if job.process.is_alive():
            job.process.kill()
            job.process.join(timeout=0.5)
        job.connection.close()
        job.process.close()
        job.finished = time.monotonic()

    def _receive(self, job: _Job) -> None:
        try:
            while job.connection.poll():
                payload = job.connection.recv()
                if "progress" in payload:
                    job.progress = payload["progress"]
                    continue
                job.result, job.error = payload.get("result"), payload.get("error")
                job.bootstrap_control_source = payload.get("bootstrap_control_source")
                job.calibration_details = payload.get("calibration_details")
                job.status = "failed" if job.error else "completed"
                if job.status == "completed":
                    if job.progress and job.progress.get("total_steps") is not None:
                        job.progress = {
                            **job.progress,
                            "phase": "completed",
                            "completed_steps": job.progress["total_steps"],
                        }
                    if job.calibration_holdout_period:
                        self.viewed_holdouts = [
                            *self.viewed_holdouts[-255:],
                            job.calibration_holdout_period,
                        ]
                self._finish(job)
                return
        except (EOFError, OSError) as exc:
            job.status, job.error = "failed", f"Worker transfer failed: {exc}"
            self._finish(job)

    def refresh(self) -> None:
        with self.lock:
            now = time.monotonic()
            for key, job in list(self.jobs.items()):
                if job.finished is not None:
                    if now - job.finished > self.retention:
                        del self.jobs[key]
                    continue
                # Deadlines include child startup and transfer; late results are not accepted.
                if now - job.started >= self._timeout(job):
                    job.status, job.error = "timed_out", "Analytics execution exceeded its timeout."
                    self._finish(job)
                elif job.connection.poll():
                    self._receive(job)
                elif not job.process.is_alive():
                    job.status, job.error = (
                        "failed",
                        f"Worker exited with code {job.process.exitcode}.",
                    )
                    self._finish(job)

    def submit(self, panel, kind: str, options: dict) -> dict:
        if "_history_versions" not in options and (used := history_usage.get()):
            options = {**options, "_history_versions": dict(used)}
        with self.lock:
            self.refresh()
            running = sum(job.status == "running" for job in self.jobs.values())
            if running >= min(self.workers, self.max_jobs):
                raise JobCapacityError(
                    "Analytics capacity is full; retry after a running job finishes."
                )
            reader, writer = self.context.Pipe(duplex=False)
            process = self.context.Process(
                target=_worker, args=(writer, panel, kind, options), daemon=True
            )
            job_id = uuid.uuid4().hex
            job = _Job(
                job_id, kind, datetime.now(UTC).isoformat(), time.monotonic(), process, reader
            )
            if kind in PROGRESS_KINDS:
                job.progress = {"phase": "starting", "completed_steps": 0}
            if kind == "bootstrap-calibration":
                job.calibration_source = (panel, options)
            if kind == "pairwise-momentum":
                job.pairwise_source = (panel, options)
            try:
                process.start()
            except Exception:
                reader.close()
                writer.close()
                raise
            writer.close()
            if len(self.jobs) >= self.max_jobs:
                # At least one job has finished because running is below max_jobs.
                _, oldest = min(
                    (job.finished, key)
                    for key, job in self.jobs.items()
                    if job.finished is not None
                )
                del self.jobs[oldest]
            self.jobs[job_id] = job
            return self._read(job)

    def submit_calibration_holdout(self, job_id: str) -> dict:
        with self.lock:
            self.refresh()
            source = self.jobs.get(job_id)
            if source is None:
                raise LookupError("Calibration job not found or expired.")
            if not source.calibration_source or not source.result:
                raise ValueError("A completed Calibration job is required.")
            existing = self.jobs.get(source.calibration_holdout_job_id)
            if existing and existing.status in {"completed", "running"}:
                return self._read(existing)
            if source.result["holdout_status"] != "available":
                raise ValueError("This Calibration has no evaluable Holdout.")
            panel, options = source.calibration_source
            test = source.result["preview"]["holdout"]["test"]
            assets, start, end = frozenset(panel.assets), test["start"], test["end"]
            evaluated = any(
                assets == previous_assets and start <= previous_end and end >= previous_start
                for previous_assets, previous_start, previous_end in self.viewed_holdouts
            )
            submission = self.submit(
                panel,
                "bootstrap-calibration-holdout",
                {
                    **options,
                    "_holdout_length": source.result["optimal_length"],
                    "_holdout_viewed": evaluated,
                },
            )
            source.calibration_holdout_job_id = submission["job_id"]
            self.jobs[submission["job_id"]].calibration_holdout_period = (assets, start, end)
            return submission

    def calibration_detail(self, job_id, fold, horizon, metrics, member, lengths):
        from app.analytics.bootstrap_calibration import calibration_detail

        with self.lock:
            self.refresh()
            job = self.jobs.get(job_id)
            if job is None:
                raise LookupError("Calibration job not found or expired.")
            if job.calibration_details is None:
                raise ValueError("A completed Calibration or Holdout job is required.")
            details = job.calibration_details
        try:
            return calibration_detail(details, fold, horizon, metrics, member, lengths)
        except KeyError as exc:
            raise ValueError("Requested fold, horizon or block length was not evaluated.") from exc

    def cancel_calibration(self, job_id):
        with self.lock:
            self.refresh()
            job = self.jobs.get(job_id)
            if job is None or job.kind not in CALIBRATION_KINDS:
                return None
            if job.status == "running":
                job.status, job.error = "cancelled", "Calibration cancelled."
                self._finish(job)
            return self._read(job)

    def _completed_pairwise(self, job_id: str):
        job = self.jobs.get(job_id)
        if job is None or job.pairwise_source is None:
            raise LookupError("The historical Momentum job was not found or has expired.")
        if job.status != "completed":
            raise ValueError("Complete the historical Momentum analysis first.")
        return job

    def submit_pairwise_temporal(self, job_id: str, settings: dict) -> dict:
        with self.lock:
            self.refresh()
            job = self._completed_pairwise(job_id)
            panel, options = job.pairwise_source
            costs = {
                key: options[key]
                for key in ("plateau_tolerance", "transaction_fee_rate", "capital_gains_tax_rate")
            }
            return self.submit(
                panel,
                "pairwise-momentum-temporal",
                {
                    **costs,
                    **settings,
                    "_api_request": settings,
                    "_history_versions": options.get("_history_versions", {}),
                },
            )

    def submit_pairwise_random(
        self, job_id: str, temporal_job_id: str | None = None, interval_index: int | None = None
    ) -> dict:
        with self.lock:
            self.refresh()
            job = self._completed_pairwise(job_id)
            panel, options = job.pairwise_source
            if temporal_job_id is None:
                return self.submit(
                    panel,
                    "pairwise-momentum-random",
                    {
                        **options,
                        "_historical": job.result["best"],
                        "_historical_fixed": job.result["fixed_timing_premiums"],
                    },
                )
            temporal = self.jobs.get(temporal_job_id)
            if temporal is None or temporal.kind != "pairwise-momentum-temporal":
                raise LookupError("The temporal Momentum job was not found or has expired.")
            if temporal.status != "completed" or temporal.result["historical_job_id"] != job_id:
                raise ValueError("Complete the temporal analysis on this historical sample first.")
            intervals = temporal.result["intervals"]
            if interval_index is None or not 0 <= interval_index < len(intervals):
                raise ValueError("Choose an evaluated historical interval.")
            row = intervals[interval_index]
            lookback = temporal.result["lookback"]
            return self.submit(
                panel,
                "pairwise-momentum-random",
                {
                    **options,
                    "_api_request": {
                        "historical_job_id": job_id,
                        "temporal_job_id": temporal_job_id,
                        "interval_index": interval_index,
                    },
                    "_temporal": {"start": row["start"], "end": row["end"], "lookback": lookback},
                    "_historical_fixed": {"interval": row["median_timing_premium"]},
                    "_historical": {
                        "interval": {
                            **row["best"],
                            "median_timing_premium": row["median_timing_premium"][lookback - 1],
                        }
                    },
                },
            )

    def submit_bootstrap_sensitivity(self, job_id: str, *, mode: str) -> dict:
        with self.lock:
            self.refresh()
            job = self.jobs.get(job_id)
            if job is None:
                raise LookupError("Исходный расчёт Bootstrap истёк. Выполните его снова.")
            source = job.bootstrap_control_source
            if source is None or source[0].control_config["mode"] != mode:
                raise ValueError("Нужен завершённый расчёт Bootstrap с выбранным управлением.")
            panel, weights, sample_indices = source
            api_request = job.result["reproducibility"]["api_request"]
            options = {
                "user_weights": weights,
                "_api_request": api_request,
                "_history_versions": job.result["reproducibility"].get("data_versions", {}),
            }
            if isinstance(sample_indices, Path):
                options["_bootstrap_validation_file"] = sample_indices
            else:
                options["_sample_indices"] = sample_indices
            kind = "bootstrap-trend-sensitivity"
            if mode == "downside_vol":
                from app.analytics.portfolio_controls import downside_bootstrap_benchmark

                kind = "bootstrap-downside-sensitivity"
                options["optimized"] = downside_bootstrap_benchmark(
                    job.result, (api_request or {}).get("objective")
                )
            elif mode == "trend_tv":
                kind = "bootstrap-combined-sensitivity"
            return self.submit(
                panel,
                kind,
                options,
            )

    def _read(self, job: _Job, *, include_result: bool = False) -> dict:
        base = f"/api/v1/analytics/jobs/{job.job_id}"
        source = job.bootstrap_control_source
        control_mode = source[0].control_config["mode"] if source else None
        result = {
            "job_id": job.job_id,
            "kind": job.kind,
            "status": job.status,
            "submitted_at": job.submitted_at,
            "elapsed_seconds": (job.finished or time.monotonic()) - job.started,
            "timeout_seconds": self._timeout(job),
            "status_url": base,
            "result_url": f"{base}/result",
            "error": job.error,
            "progress": job.progress,
            "bootstrap_trend_sensitivity_available": control_mode == "trend",
            "bootstrap_downside_sensitivity_available": control_mode == "downside_vol",
            "bootstrap_combined_sensitivity_available": control_mode == "trend_tv",
        }
        if include_result:
            result["result"] = job.result
        return result

    def get(self, job_id: str, *, include_result: bool = False) -> dict | None:
        with self.lock:
            self.refresh()
            job = self.jobs.get(job_id)
            return self._read(job, include_result=include_result) if job else None

    async def monitor(self) -> None:
        while True:
            self.refresh()
            await asyncio.sleep(0.25)

    def close(self) -> None:
        with self.lock:
            for job in self.jobs.values():
                if job.status == "running":
                    job.status, job.error = "failed", "Application shutdown."
                    self._finish(job)
