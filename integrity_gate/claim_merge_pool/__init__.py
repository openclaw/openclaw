"""Claim-and-merge task pool: shared queue, self-assigning workers, and a scheduler."""

from .config import DEFAULT_CONFIG, PoolConfig
from .models import (
    ClaimedTask,
    MergedValue,
    MergeOutcome,
    MergeVerdict,
    TaskRecord,
    TaskSpec,
    TaskStatus,
)
from .queue import QueueError, TaskQueue, UnknownDependencyError
from .scheduler import PlanError, Scheduler, TickReport, order_by_dependencies
from .sqlite_queue import SQLiteTaskQueue
from .worker import TaskHandler, Worker, WorkOutcome

__all__ = [
    "DEFAULT_CONFIG",
    "ClaimedTask",
    "MergeOutcome",
    "MergeVerdict",
    "MergedValue",
    "PlanError",
    "PoolConfig",
    "QueueError",
    "SQLiteTaskQueue",
    "Scheduler",
    "TaskHandler",
    "TaskQueue",
    "TaskRecord",
    "TaskSpec",
    "TaskStatus",
    "TickReport",
    "UnknownDependencyError",
    "WorkOutcome",
    "Worker",
    "order_by_dependencies",
]
