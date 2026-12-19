"""Behaviour of the SQLite queue: claims, leases, retries, dependencies, and merges."""

from __future__ import annotations

import pytest

from claim_merge_pool import (
    MergeVerdict,
    SQLiteTaskQueue,
    TaskSpec,
    TaskStatus,
    UnknownDependencyError,
)

from .conftest import TEST_BACKOFF_SECONDS, TEST_LEASE_SECONDS, FakeClock

WORKER = "worker-a"
OTHER_WORKER = "worker-b"
GENERAL = {"general"}
BATCH = 10


def test_enqueue_is_idempotent(queue: SQLiteTaskQueue) -> None:
    """Enqueueing the same key twice inserts it once."""
    spec = TaskSpec(key="t1", payload="{}")
    assert queue.enqueue_many([spec]) == ["t1"]
    assert queue.enqueue_many([spec]) == []
    assert queue.status_counts()[TaskStatus.PENDING] == 1


def test_claim_prefers_priority_then_age(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """Higher priority wins; ties go to the oldest task."""
    queue.enqueue_many([TaskSpec(key="old", payload="")])
    clock.advance(1)
    queue.enqueue_many(
        [TaskSpec(key="new", payload=""), TaskSpec(key="hot", payload="", priority=5)]
    )
    claimed = [queue.claim(WORKER, GENERAL) for _ in range(3)]
    assert [task.key for task in claimed if task] == ["hot", "old", "new"]


def test_claim_filters_by_capability(queue: SQLiteTaskQueue) -> None:
    """Workers only see tasks whose capability they advertise."""
    queue.enqueue_many([TaskSpec(key="gpu-job", payload="", capability="gpu")])
    assert queue.claim(WORKER, GENERAL) is None
    task = queue.claim(WORKER, {"gpu"})
    assert task is not None and task.key == "gpu-job"


def test_task_is_claimed_once(queue: SQLiteTaskQueue) -> None:
    """A claimed task is invisible to other workers."""
    queue.enqueue_many([TaskSpec(key="t1", payload="")])
    assert queue.claim(WORKER, GENERAL) is not None
    assert queue.claim(OTHER_WORKER, GENERAL) is None


def test_unknown_dependency_is_rejected(queue: SQLiteTaskQueue) -> None:
    """A dependency must be enqueued before its dependent."""
    with pytest.raises(UnknownDependencyError):
        queue.enqueue_many([TaskSpec(key="child", payload="", depends_on=("ghost",))])
    assert queue.get_task("child") is None


def test_dependencies_block_until_merged(queue: SQLiteTaskQueue) -> None:
    """A dependent becomes claimable only after its dependency merges."""
    queue.enqueue_many(
        [
            TaskSpec(key="parent", payload=""),
            TaskSpec(key="child", payload="", depends_on=("parent",)),
        ]
    )
    parent = queue.claim(WORKER, GENERAL)
    assert parent is not None and parent.key == "parent"
    assert queue.claim(WORKER, GENERAL) is None
    assert queue.submit(parent.key, parent.lease_token, "done")
    assert queue.claim(WORKER, GENERAL) is None
    queue.merge_submitted(BATCH)
    child = queue.claim(WORKER, GENERAL)
    assert child is not None and child.key == "child"


def test_heartbeat_extends_lease(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """A heartbeating worker keeps its task past the original lease."""
    queue.enqueue_many([TaskSpec(key="t1", payload="")])
    task = queue.claim(WORKER, GENERAL)
    assert task is not None
    clock.advance(TEST_LEASE_SECONDS - 1)
    assert queue.heartbeat(task.key, task.lease_token)
    clock.advance(TEST_LEASE_SECONDS - 1)
    assert queue.reap_expired_leases() == 0
    assert queue.submit(task.key, task.lease_token, "ok")


def test_expired_lease_returns_task_to_pool(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """A crashed worker's task is reaped and can be claimed by someone else."""
    queue.enqueue_many([TaskSpec(key="t1", payload="")])
    stale = queue.claim(WORKER, GENERAL)
    assert stale is not None
    clock.advance(TEST_LEASE_SECONDS + 1)
    assert queue.reap_expired_leases() == 1
    clock.advance(TEST_BACKOFF_SECONDS)
    fresh = queue.claim(OTHER_WORKER, GENERAL)
    assert fresh is not None and fresh.attempt == 2
    assert not queue.submit(stale.key, stale.lease_token, "late result")
    assert queue.submit(fresh.key, fresh.lease_token, "fresh result")


def test_release_retries_then_fails(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """Handler failures are retried with backoff until max attempts, then fail."""
    queue.enqueue_many([TaskSpec(key="t1", payload="")])
    first = queue.claim(WORKER, GENERAL)
    assert first is not None
    assert queue.release(first.key, first.lease_token, "boom")
    assert queue.claim(WORKER, GENERAL) is None
    clock.advance(TEST_BACKOFF_SECONDS)
    second = queue.claim(WORKER, GENERAL)
    assert second is not None
    assert queue.release(second.key, second.lease_token, "boom again")
    record = queue.get_task("t1")
    assert record is not None and record.status is TaskStatus.FAILED
    assert record.last_error == "boom again"


def test_merge_commits_and_bumps_version(queue: SQLiteTaskQueue) -> None:
    """Merging writes the result to the target and increments its version."""
    queue.enqueue_many([TaskSpec(key="t1", payload="", merge_key="doc")])
    task = queue.claim(WORKER, GENERAL)
    assert task is not None and task.base_version == 0
    queue.submit(task.key, task.lease_token, "v1")
    (outcome,) = queue.merge_submitted(BATCH)
    assert outcome.verdict is MergeVerdict.MERGED and outcome.version == 1
    merged = queue.merged_value("doc")
    assert merged is not None and merged.value == "v1" and merged.merged_from == "t1"


def test_merge_conflict_requeues_with_fresh_base(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """Two writers on one target: the second is requeued and re-reads the new version."""
    queue.enqueue_many(
        [
            TaskSpec(key="a", payload="", merge_key="doc"),
            TaskSpec(key="b", payload="", merge_key="doc"),
        ]
    )
    first = queue.claim(WORKER, GENERAL)
    second = queue.claim(OTHER_WORKER, GENERAL)
    assert first is not None and second is not None
    queue.submit(first.key, first.lease_token, "from a")
    queue.submit(second.key, second.lease_token, "from b")
    verdicts = [outcome.verdict for outcome in queue.merge_submitted(BATCH)]
    assert verdicts == [MergeVerdict.MERGED, MergeVerdict.REQUEUED]
    clock.advance(TEST_BACKOFF_SECONDS)
    retry = queue.claim(OTHER_WORKER, GENERAL)
    assert retry is not None and retry.key == "b" and retry.base_version == 1


def test_failed_dependency_cascades(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """Dependents of a failed task fail too instead of waiting forever."""
    queue.enqueue_many(
        [
            TaskSpec(key="root", payload=""),
            TaskSpec(key="mid", payload="", depends_on=("root",)),
            TaskSpec(key="leaf", payload="", depends_on=("mid",)),
        ]
    )
    first = queue.claim(WORKER, GENERAL)
    assert first is not None and first.key == "root"
    queue.release(first.key, first.lease_token, "boom")
    clock.advance(TEST_BACKOFF_SECONDS)
    second = queue.claim(WORKER, GENERAL)
    assert second is not None and second.key == "root"
    queue.release(second.key, second.lease_token, "boom")
    assert queue.fail_blocked_dependents() == 2
    for key in ("root", "mid", "leaf"):
        record = queue.get_task(key)
        assert record is not None and record.status is TaskStatus.FAILED
