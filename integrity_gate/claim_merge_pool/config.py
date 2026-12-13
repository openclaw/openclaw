"""Tunable settings for the claim-and-merge pool, kept in one frozen config object."""

from __future__ import annotations

from dataclasses import dataclass

DEFAULT_LEASE_SECONDS = 30.0
DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 10.0
DEFAULT_MAX_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_SECONDS = 5.0
DEFAULT_IDLE_POLL_SECONDS = 1.0
DEFAULT_SCHEDULER_TICK_SECONDS = 2.0
DEFAULT_MERGE_BATCH_SIZE = 50
DEFAULT_SQLITE_BUSY_TIMEOUT_SECONDS = 5.0

DEFAULT_PRIORITY = 0
DEFAULT_CAPABILITY = "general"
MIN_ATTEMPTS = 1


@dataclass(frozen=True, slots=True)
class PoolConfig:
    """Timing and retry limits shared by the queue, workers, and scheduler."""

    lease_seconds: float = DEFAULT_LEASE_SECONDS
    heartbeat_interval_seconds: float = DEFAULT_HEARTBEAT_INTERVAL_SECONDS
    max_attempts: int = DEFAULT_MAX_ATTEMPTS
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS
    idle_poll_seconds: float = DEFAULT_IDLE_POLL_SECONDS
    scheduler_tick_seconds: float = DEFAULT_SCHEDULER_TICK_SECONDS
    merge_batch_size: int = DEFAULT_MERGE_BATCH_SIZE
    sqlite_busy_timeout_seconds: float = DEFAULT_SQLITE_BUSY_TIMEOUT_SECONDS

    def __post_init__(self) -> None:
        """Reject settings that would let a healthy worker lose its lease."""
        if self.heartbeat_interval_seconds >= self.lease_seconds:
            raise ValueError("heartbeat_interval_seconds must be shorter than lease_seconds")
        if self.max_attempts < MIN_ATTEMPTS:
            raise ValueError(f"max_attempts must be at least {MIN_ATTEMPTS}")
        if self.merge_batch_size < 1:
            raise ValueError("merge_batch_size must be positive")


DEFAULT_CONFIG = PoolConfig()
