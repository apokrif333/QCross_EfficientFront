"""Synthetic market generators and immutable on-disk feature sets."""

import hashlib
import json
import tempfile
from pathlib import Path

import numpy as np

from app.analytics.models import AnalyticsError

WARMUP = 36
MARKET_TYPES = ("iid", "clustered", "trending", "crash_recovery")
MARKET_VERSION = "adaptive-markets-v2"
RANGES = ("cagr", "base_vol", "crisis_slope", "crisis_vol", "crisis_months", "recovery_months")


def lab_result(action, data):
    return {"adaptive_lab": True, "action": action, "data": data, "reproducibility": {}}


def market_id(config):
    return hashlib.sha256(json.dumps([MARKET_VERSION, config], sort_keys=True).encode()).hexdigest()


def market_metadata(directory, identifier):
    folder = Path(directory) / identifier
    if (folder / "features.npz").is_file() and (folder / "metadata.json").is_file():
        return json.loads((folder / "metadata.json").read_text(encoding="utf-8"))
    return None


def market_features(log_returns):
    """Features and 36 sign bits for the start of each evaluated month."""
    prefix = np.pad(np.cumsum(log_returns, axis=-1), ((0, 0), (1, 0)))
    squares = np.pad(np.cumsum(log_returns**2, axis=-1), ((0, 0), (1, 0)))
    end = np.arange(WARMUP, log_returns.shape[-1])

    def sigma(length):
        total = prefix[:, end] - prefix[:, end - length]
        second = squares[:, end] - squares[:, end - length]
        return np.sqrt(np.maximum(0, (second - total**2 / length) * (12 / (length - 1))))

    short, long = sigma(3), sigma(12)
    slope = 4 * (prefix[:, end] - prefix[:, end - 3])
    s = np.abs(slope) / np.maximum(long, 1e-8)
    vr = np.divide(short, long, out=np.ones_like(short), where=long > 1e-8)
    vr = np.maximum(vr, 1e-8)
    bits = np.zeros(s.shape, dtype=np.uint64)
    for lookback in range(1, WARMUP + 1):
        positive = prefix[:, end] >= prefix[:, end - lookback]
        bits |= positive.astype(np.uint64) << np.uint64(lookback - 1)
    return s, vr, bits


def _parameters(rng, config, count, testing):
    limits = [config[key] for key in RANGES]
    unit = rng.random((count, len(limits)))
    novel = np.zeros(count, dtype=bool)
    axes = [i for i, (low, high) in enumerate(limits) if high > low][:2]
    if axes:
        cut = np.array(
            [
                0.5
                if i < 4
                else (limits[i][1] - limits[i][0] + 1) // 2 / (limits[i][1] - limits[i][0] + 1)
                for i in axes
            ]
        )
        if testing:
            novel[rng.permutation(count)[: count // 2]] = True
        held_out = (unit[:, axes] >= cut).all(axis=1)
        repair = held_out & ~novel
        while repair.any():
            unit[np.ix_(repair, axes)] = rng.random((repair.sum(), len(axes)))
            repair = (unit[:, axes] >= cut).all(axis=1) & ~novel
        unit[np.ix_(novel, axes)] = cut + (1 - cut) * unit[np.ix_(novel, axes)]
    sampled = []
    for i, (low, high) in enumerate(limits):
        sampled.append(
            low
            + (
                unit[:, i] * (high - low)
                if i < 4
                else np.floor(unit[:, i] * (high - low + 1)).astype(int)
            )
        )
    return sampled, novel, [RANGES[i] for i in axes]


def _innovations(rng, config, size):
    if config["innovations"] == "student_t":
        return rng.standard_t(5, size=size) * np.sqrt(3 / 5)
    return rng.standard_normal(size=size)


def generate_sample(config):
    n, length = config["paths"], config["months"] + WARMUP
    sizes = [n * 3 // 5, n // 5]
    sizes.append(n - sum(sizes))
    returns = np.empty((n, length))
    types = np.empty(n, dtype=np.int8)
    split = np.repeat([0, 1, 2], sizes)
    novel = np.zeros(n, dtype=bool)
    for partition, seed in enumerate(np.random.SeedSequence(config["seed"]).spawn(3)):
        rng = np.random.default_rng(seed)
        indices = np.flatnonzero(split == partition)
        kind = rng.permutation(np.arange(len(indices)) % len(MARKET_TYPES))
        params, heldout, axes = _parameters(rng, config, len(indices), partition == 2)
        cagr, vol, decline, crisis_vol, duration, recovery = params
        drift = np.log1p(cagr)
        noise = _innovations(rng, config, (len(indices), length))
        out = np.empty_like(noise)
        high = np.zeros(len(indices), dtype=bool)
        phase = np.zeros(len(indices), dtype=int)
        bullish_mean = np.maximum(24, 3 * recovery)
        # A crisis begins on the success month, leaving E[failures] bullish months.
        bull_drift = drift + (drift - decline) * duration / (bullish_mean - 1)
        for month in range(length):
            shock = rng.random(len(indices))
            high = np.where(high, shock >= 0.20, shock < 0.06)
            clustered = (kind == 1) & high
            trending, crashes = kind == 2, kind == 3
            start = (phase == 0) & (
                (trending & (shock < 1 / bullish_mean)) | (crashes & (shock < 0.012))
            )
            phase = np.where(start, duration, phase)
            falling = phase > 0
            recovering = phase < 0
            trend_mu = np.where(falling, decline, bull_drift)
            gap = (drift - decline) * duration
            # The entry month carries most of the crisis shortfall. Recovery offsets
            # that expected shortfall over its configured length, without path fitting.
            crash_mu = np.where(
                start, drift - 0.7 * gap - 0.3 * gap / duration, decline + 0.7 * gap / duration
            )
            crash_mu = np.where((duration == 1) & start, decline, crash_mu)
            crash_mu = np.where(
                falling, crash_mu, np.where(recovering, drift + gap / recovery, drift)
            )
            mu = np.where(trending, trend_mu, np.where(crashes, crash_mu, drift))
            sigma = np.where(
                (trending | crashes) & falling,
                crisis_vol,
                np.where(clustered, np.maximum(vol, crisis_vol), vol),
            )
            out[:, month] = mu / 12 + sigma / np.sqrt(12) * noise[:, month]
            phase = np.where(
                (phase == 1) & crashes,
                -recovery,
                np.where(falling, phase - 1, np.minimum(0, phase + 1)),
            )
        returns[indices] = out
        types[indices] = kind
        novel[indices] = heldout
    return returns, types, split, novel, axes


def create_markets(_panel, *, directory, config, _report_progress=None):
    directory = Path(directory)
    identifier = market_id(config)
    existing = market_metadata(directory, identifier)
    if existing:
        return lab_result("markets", {**existing, "reused": True})
    if _report_progress:
        _report_progress({"phase": "scoring", "completed_steps": 0, "total_steps": 2})
    logs, types, split, novel, axes = generate_sample(config)
    directory.mkdir(parents=True, exist_ok=True)
    metadata = {
        "market_id": identifier,
        "config": config,
        "warmup": WARMUP,
        "split_sizes": np.bincount(split, minlength=3).tolist(),
        "held_out_axes": axes,
        "held_out_paths": int(novel.sum()),
    }
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        staging = Path(temp) / identifier
        staging.mkdir()
        shape = (len(logs), config["months"])
        s = np.empty(shape)
        vr = np.empty(shape)
        bits = np.empty(shape, dtype=np.uint64)
        for start in range(0, len(logs), 512):
            rows = slice(start, start + 512)
            s[rows], vr[rows], bits[rows] = market_features(logs[rows])
        if _report_progress:
            _report_progress({"phase": "scoring", "completed_steps": 1, "total_steps": 2})
        np.savez(
            staging / "features.npz",
            logs=logs,
            types=types,
            split=split,
            novel=novel,
            s=s,
            vr=vr,
            bits=bits,
        )
        (staging / "metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
        try:
            staging.rename(directory / identifier)
        except OSError:
            if not market_metadata(directory, identifier):
                raise
            return lab_result("markets", {**metadata, "reused": True})
    return lab_result("markets", {**metadata, "reused": False})


def load_markets(directory, identifier):
    try:
        with np.load(Path(directory) / identifier / "features.npz", allow_pickle=False) as data:
            return {key: data[key] for key in data.files}
    except FileNotFoundError as exc:
        raise AnalyticsError("Generate the synthetic markets first.") from exc
