"""Persistent compact index packs for the bidirectional stationary Bootstrap."""

import hashlib
import json
import tempfile
from pathlib import Path

import numpy as np

from app.analytics.models import AnalyticsError
from app.analytics.splitting import BOOTSTRAP_METHODOLOGY, bootstrap_folds


def history_sha256(panel):
    """Original nominal asset series, independent of portfolio and estimator settings."""
    order = sorted(panel.assets)
    header = [order, list(map(str, panel.returns.index))]
    digest = hashlib.sha256(json.dumps(header, separators=(",", ":")).encode())
    digest.update(panel.returns[order].to_numpy(dtype="<f8").tobytes(order="C"))
    return digest.hexdigest()


def sample_spec(panel, history, *, bootstrap_iterations, cv_folds, expected_block_length, seed):
    settings = {
        "methodology": BOOTSTRAP_METHODOLOGY,
        "history_sha256": history,
        "start": str(panel.returns.index[0]),
        "end": str(panel.returns.index[-1]),
        "observations": len(panel.returns),
        "bootstrap_iterations": bootstrap_iterations,
        "cv_folds": cv_folds,
        "expected_block_length": expected_block_length,
        "random_seed": seed,
    }
    sample_id = hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()
    return {**settings, "sample_id": sample_id}


def read_sample_spec(directory, sample_id):
    folder = Path(directory) / sample_id
    try:
        spec = json.loads((folder / "sample.json").read_text(encoding="utf-8"))
        if (
            spec["sample_id"] == sample_id
            and spec["methodology"] == BOOTSTRAP_METHODOLOGY
            and (folder / "indices.npy").is_file()
        ):
            return spec
    except FileNotFoundError:
        return None
    return None


def index_offsets(splits):
    return (
        np.cumsum([0, *[len(train) for train, _ in splits]]).tolist(),
        np.cumsum([0, *[len(valid) for _, valid in splits]]).tolist(),
    )


def generate_bootstrap_samples(_panel, *, directory, spec):
    from app.analytics.bootstrap import bootstrap_generation

    directory = Path(directory)
    sample_id = spec["sample_id"]
    existing = read_sample_spec(directory, sample_id)
    if existing:
        return {"sample": existing, "reused": True, "reproducibility": {}}
    splits = bootstrap_folds(spec["observations"], spec["cv_folds"], "sample")
    train_offsets, valid_offsets = index_offsets(splits)
    width = train_offsets[-1] + valid_offsets[-1]
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        folder = Path(temp) / sample_id
        folder.mkdir()
        path = folder / "indices.npy"
        data = np.lib.format.open_memmap(
            path, mode="w+", dtype=np.uint16, shape=(spec["bootstrap_iterations"], width)
        )
        for i in range(len(data)):
            for f, (train, valid) in enumerate(
                bootstrap_generation(splits, spec["expected_block_length"], spec["random_seed"], i)
            ):
                data[i, train_offsets[f] : train_offsets[f + 1]] = train
                data[
                    i,
                    train_offsets[-1] + valid_offsets[f] : train_offsets[-1] + valid_offsets[f + 1],
                ] = valid
        data.flush()
        del data  # Close the Windows mapping before publishing the directory.
        (folder / "sample.json").write_text(json.dumps(spec), encoding="utf-8")
        reused = False
        try:
            folder.rename(directory / sample_id)
        except OSError:
            # A concurrent generator can publish the same immutable pack first.
            if not read_sample_spec(directory, sample_id):
                raise
            reused = True
    return {"sample": spec, "reused": reused, "reproducibility": {}}


def read_indices(path, *, iterations=None, width=None):
    """Map rows containing fold-ordered Train indices followed by fold-ordered Validation."""
    data = np.load(path, mmap_mode="r", allow_pickle=False)
    if (
        data.ndim != 2
        or data.dtype != np.uint16
        or (iterations is not None and data.shape[0] != iterations)
        or (width is not None and data.shape[1] != width)
    ):
        raise AnalyticsError("Stored Bootstrap index pack has an incompatible shape.")
    return data
