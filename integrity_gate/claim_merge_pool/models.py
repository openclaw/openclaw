"""Value types describing tasks as they move through the claim-and-merge pool."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from .config import DEFAULT_CAPABILITY, DEFAULT_PRIORITY


class TaskStatus(StrEnum):
    """Lifecycle states a task can occupy in the shared queue."""

    PENDING = "pending"
    CLAIMED = "claimed"
    SUBMITTED = "submitted"
    MERGED = "merged"
    FAILED = "failed"


TERMINAL_STATUSES: frozenset[TaskStatus] = frozenset({TaskStatus.MERGED, TaskStatus.FAILED})


class MergeVerdict(StrEnum):
    """What happened when the scheduler tried to merge one submitted result."""

    MERGED = "merged"
    REQUEUED = "requeued"
    FAILED = "failed"


@dataclass(frozen=True, slots=True)
class TaskSpec:
    """Work to enqueue; the key is the task's identity and makes enqueueing idempotent."""

    key: str
    payload: str
    capability: str = DEFAULT_CAPABILITY
    priority: int = DEFAULT_PRIORITY
    depends_on: tuple[str, ...] = ()
    merge_key: str | None = None

    def __post_init__(self) -> None:
        """Reject specs that could never be scheduled."""
        if not self.key:
            raise ValueError("task key must not be empty")
        if self.key in self.depends_on:
            raise ValueError(f"task {self.key!r} cannot depend on itself")

    @property
    def resolved_merge_key(self) -> str:
        """Return the merge target, defaulting to the task's own key."""
        return self.merge_key or self.key


@dataclass(frozen=True, slots=True)
class ClaimedTask:
    """A task leased to one worker; the lease token is its proof of ownership."""

    key: str
    payload: str
    capability: str
    merge_key: str
    attempt: int
    lease_token: str
    lease_expires_at: float
    base_version: int


@dataclass(frozen=True, slots=True)
class TaskRecord:
    """Read-only snapshot of one task row, for inspection and tests."""

    key: str
    payload: str
    capability: str
    priority: int
    merge_key: str
    status: TaskStatus
    attempts: int
    claimed_by: str | None
    result: str | None
    last_error: str | None


@dataclass(frozen=True, slots=True)
class MergeOutcome:
    """Result of one merge attempt, with the target version after the attempt."""

    task_key: str
    merge_key: str
    verdict: MergeVerdict
    version: int


@dataclass(frozen=True, slots=True)
class MergedValue:
    """The committed value of a merge target and the task that last wrote it."""

    merge_key: str
    version: int
    value: str
    merged_from: str
