"""Backend-neutral contract for the shared work queue (SQLite today, Redis later)."""

from __future__ import annotations

from collections.abc import Callable, Collection, Sequence
from typing import Protocol

from .models import ClaimedTask, MergedValue, MergeOutcome, TaskRecord, TaskSpec, TaskStatus

Clock = Callable[[], float]


class QueueError(Exception):
    """Base class for errors raised by queue backends."""


class UnknownDependencyError(QueueError):
    """Raised when a task depends on a key that has not been enqueued."""

    def __init__(self, task_key: str, missing_key: str) -> None:
        """Record which task referenced which missing dependency."""
        super().__init__(f"task {task_key!r} depends on unknown task {missing_key!r}")
        self.task_key = task_key
        self.missing_key = missing_key


class TaskQueue(Protocol):
    """Operations every queue backend must provide; all writes must be atomic."""

    def enqueue_many(self, specs: Sequence[TaskSpec]) -> list[str]:
        """Insert tasks in order, skipping keys that already exist; return new keys."""
        ...

    def claim(self, worker_id: str, capabilities: Collection[str]) -> ClaimedTask | None:
        """Atomically lease the best eligible task for these capabilities, if any."""
        ...

    def heartbeat(self, task_key: str, lease_token: str) -> bool:
        """Extend a live lease; return False if the caller no longer owns the task."""
        ...

    def submit(self, task_key: str, lease_token: str, result: str) -> bool:
        """Record a result for a live lease; return False if ownership was lost."""
        ...

    def release(self, task_key: str, lease_token: str, error: str) -> bool:
        """Give a task back after a handler failure so it can be retried or failed."""
        ...

    def reap_expired_leases(self) -> int:
        """Return tasks whose leases expired to the pool; return how many were reaped."""
        ...

    def fail_blocked_dependents(self) -> int:
        """Fail pending tasks whose dependencies failed; return how many were failed."""
        ...

    def merge_submitted(self, limit: int) -> list[MergeOutcome]:
        """Commit up to limit submitted results using optimistic version checks."""
        ...

    def get_task(self, task_key: str) -> TaskRecord | None:
        """Return a snapshot of one task, or None if the key is unknown."""
        ...

    def merged_value(self, merge_key: str) -> MergedValue | None:
        """Return the committed value for a merge target, or None if never merged."""
        ...

    def status_counts(self) -> dict[TaskStatus, int]:
        """Return how many tasks are in each lifecycle state."""
        ...
