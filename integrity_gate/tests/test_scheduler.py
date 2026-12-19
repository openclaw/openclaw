"""Behaviour of the scheduler: plan ordering, maintenance ticks, and no dispatching."""

from __future__ import annotations

from collections.abc import Collection
from pathlib import Path

import pytest

from claim_merge_pool import (
    ClaimedTask,
    MergeVerdict,
    PlanError,
    PoolConfig,
    Scheduler,
    SQLiteTaskQueue,
    TaskSpec,
    TaskStatus,
    order_by_dependencies,
)

from .conftest import TEST_LEASE_SECONDS, FakeClock


class NoClaimQueue(SQLiteTaskQueue):
    """Queue that fails loudly if anything other than a worker tries to claim."""

    def claim(self, worker_id: str, capabilities: Collection[str]) -> ClaimedTask | None:
        """Refuse claims so the test proves the scheduler never dispatches."""
        raise AssertionError("the scheduler must never claim or assign tasks")


def test_plan_is_ordered_by_dependencies() -> None:
    """Dependencies come before dependents regardless of input order."""
    plan = [
        TaskSpec(key="deploy", payload="", depends_on=("build", "test")),
        TaskSpec(key="test", payload="", depends_on=("build",)),
        TaskSpec(key="build", payload=""),
    ]
    assert [spec.key for spec in order_by_dependencies(plan)] == ["build", "test", "deploy"]


def test_cycle_is_rejected() -> None:
    """A dependency cycle cannot be scheduled."""
    plan = [
        TaskSpec(key="a", payload="", depends_on=("b",)),
        TaskSpec(key="b", payload="", depends_on=("a",)),
    ]
    with pytest.raises(PlanError):
        order_by_dependencies(plan)


def test_duplicate_keys_are_rejected() -> None:
    """A plan may not contain the same key twice."""
    with pytest.raises(PlanError):
        order_by_dependencies([TaskSpec(key="a", payload=""), TaskSpec(key="a", payload="")])


def test_tick_reaps_and_merges_without_claiming(queue: SQLiteTaskQueue, clock: FakeClock) -> None:
    """A tick reaps expired leases and merges submissions, but never claims."""
    Scheduler(queue).submit_plan(
        [TaskSpec(key="done", payload=""), TaskSpec(key="crashed", payload="")]
    )
    done = queue.claim("w1", {"general"})
    crashed = queue.claim("w2", {"general"})
    assert done is not None and crashed is not None
    queue.submit(done.key, done.lease_token, "result")
    clock.advance(TEST_LEASE_SECONDS + 1)
    report = Scheduler(queue).tick()
    assert report.reaped == 1
    assert report.count(MergeVerdict.MERGED) == 1
    crashed_record = queue.get_task(crashed.key)
    assert crashed_record is not None and crashed_record.status is TaskStatus.PENDING


def test_scheduler_never_dispatches(tmp_path: Path, config: PoolConfig, clock: FakeClock) -> None:
    """Submitting a plan and ticking work even when claim() is forbidden."""
    guarded = NoClaimQueue(tmp_path / "guarded.sqlite3", config=config, clock=clock)
    scheduler = Scheduler(guarded, config)
    scheduler.submit_plan([TaskSpec(key="t1", payload="")])
    scheduler.tick()
    assert guarded.status_counts()[TaskStatus.PENDING] == 1
