"""Shared fixtures: a manual clock and a temp-file SQLite queue."""

from __future__ import annotations

from pathlib import Path

import pytest

from claim_merge_pool import PoolConfig, SQLiteTaskQueue

START_TIME = 1_000.0
TEST_LEASE_SECONDS = 10.0
TEST_HEARTBEAT_SECONDS = 2.0
TEST_MAX_ATTEMPTS = 2
TEST_BACKOFF_SECONDS = 1.0


class FakeClock:
    """Manually advanced clock so lease and backoff timing is deterministic."""

    def __init__(self, start: float = START_TIME) -> None:
        """Start the clock at a fixed instant."""
        self.now = start

    def __call__(self) -> float:
        """Return the current fake time."""
        return self.now

    def advance(self, seconds: float) -> None:
        """Move the clock forward."""
        self.now += seconds


@pytest.fixture
def clock() -> FakeClock:
    """Provide a fresh fake clock."""
    return FakeClock()


@pytest.fixture
def config() -> PoolConfig:
    """Provide a small, fast config for tests."""
    return PoolConfig(
        lease_seconds=TEST_LEASE_SECONDS,
        heartbeat_interval_seconds=TEST_HEARTBEAT_SECONDS,
        max_attempts=TEST_MAX_ATTEMPTS,
        retry_backoff_seconds=TEST_BACKOFF_SECONDS,
    )


@pytest.fixture
def queue(tmp_path: Path, config: PoolConfig, clock: FakeClock) -> SQLiteTaskQueue:
    """Provide a queue backed by a temporary SQLite file."""
    return SQLiteTaskQueue(tmp_path / "pool.sqlite3", config=config, clock=clock)
