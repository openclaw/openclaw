"""Behaviour of self-assigning workers against a real temp-file queue."""

from __future__ import annotations

import pytest

from claim_merge_pool import ClaimedTask, SQLiteTaskQueue, TaskSpec, TaskStatus, Worker, WorkOutcome


def echo_handler(task: ClaimedTask) -> str:
    """Return the payload upper-cased."""
    return task.payload.upper()


def failing_handler(task: ClaimedTask) -> str:
    """Raise unconditionally to simulate a broken task."""
    raise RuntimeError(f"cannot process {task.key}")


def test_worker_rejects_empty_capabilities(queue: SQLiteTaskQueue) -> None:
    """A worker must advertise at least one capability."""
    with pytest.raises(ValueError):
        Worker(queue, "w", set(), echo_handler)


def test_idle_when_queue_empty(queue: SQLiteTaskQueue) -> None:
    """With nothing to claim the worker reports idle."""
    assert Worker(queue, "w", {"general"}, echo_handler).run_once() is WorkOutcome.IDLE


def test_worker_claims_and_submits(queue: SQLiteTaskQueue) -> None:
    """The worker pulls its own task and submits the handler's result."""
    queue.enqueue_many([TaskSpec(key="t1", payload="hello")])
    assert Worker(queue, "w", {"general"}, echo_handler).run_once() is WorkOutcome.SUBMITTED
    record = queue.get_task("t1")
    assert record is not None
    assert record.status is TaskStatus.SUBMITTED and record.result == "HELLO"
    assert record.claimed_by == "w"


def test_handler_failure_releases_task(queue: SQLiteTaskQueue) -> None:
    """An exception in the handler releases the task instead of crashing the worker."""
    queue.enqueue_many([TaskSpec(key="t1", payload="")])
    assert Worker(queue, "w", {"general"}, failing_handler).run_once() is WorkOutcome.RELEASED
    record = queue.get_task("t1")
    assert record is not None and record.status is TaskStatus.PENDING
    assert record.last_error is not None and "RuntimeError" in record.last_error
