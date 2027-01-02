"""Scheduler, not dispatcher: sequences work and merges results, never picks a worker."""

from __future__ import annotations

import logging
import threading
from collections.abc import Iterable
from dataclasses import dataclass

from .config import DEFAULT_CONFIG, PoolConfig
from .models import MergeOutcome, MergeVerdict, TaskSpec
from .queue import QueueError, TaskQueue

logger = logging.getLogger(__name__)


class PlanError(QueueError):
    """Raised when a submitted plan cannot be ordered."""


@dataclass(frozen=True, slots=True)
class TickReport:
    """Summary of one scheduler maintenance pass."""

    reaped: int
    cascaded_failures: int
    outcomes: tuple[MergeOutcome, ...]

    def count(self, verdict: MergeVerdict) -> int:
        """Return how many merge outcomes had the given verdict."""
        return sum(1 for outcome in self.outcomes if outcome.verdict is verdict)


def order_by_dependencies(specs: Iterable[TaskSpec]) -> list[TaskSpec]:
    """Return specs so every task follows its in-plan dependencies (stable Kahn sort)."""
    by_key: dict[str, TaskSpec] = {}
    for spec in specs:
        if spec.key in by_key:
            raise PlanError(f"duplicate task key {spec.key!r} in plan")
        by_key[spec.key] = spec
    remaining = {key: _in_plan_dependencies(spec, by_key) for key, spec in by_key.items()}
    ordered: list[TaskSpec] = []
    while remaining:
        ready = [key for key, deps in remaining.items() if not deps]
        if not ready:
            raise PlanError(f"dependency cycle among tasks: {sorted(remaining)}")
        for key in ready:
            ordered.append(by_key[key])
            del remaining[key]
        for deps in remaining.values():
            deps.difference_update(ready)
    return ordered


def _in_plan_dependencies(spec: TaskSpec, by_key: dict[str, TaskSpec]) -> set[str]:
    """Return the dependencies of spec that are part of the same plan."""
    return {dependency for dependency in spec.depends_on if dependency in by_key}


class Scheduler:
    """Enqueues and sequences work, reaps dead leases, and merges results.

    It replaces the lead-dispatcher pattern: the scheduler never calls claim() and
    never decides which worker runs which task. Workers pull their own work.
    """

    def __init__(self, queue: TaskQueue, config: PoolConfig = DEFAULT_CONFIG) -> None:
        """Bind the scheduler to the shared queue."""
        self._queue = queue
        self._config = config
        self._stop_requested = threading.Event()

    def submit_plan(self, specs: Iterable[TaskSpec]) -> list[str]:
        """Enqueue a plan in dependency order; return keys that were newly added."""
        return self._queue.enqueue_many(order_by_dependencies(specs))

    def tick(self) -> TickReport:
        """Run one maintenance pass: reap leases, cascade failures, merge results."""
        reaped = self._queue.reap_expired_leases()
        cascaded = self._queue.fail_blocked_dependents()
        outcomes = tuple(self._queue.merge_submitted(self._config.merge_batch_size))
        report = TickReport(reaped=reaped, cascaded_failures=cascaded, outcomes=outcomes)
        if reaped or cascaded or outcomes:
            logger.info(
                "tick: reaped=%d cascaded=%d merged=%d requeued=%d failed=%d",
                reaped,
                cascaded,
                report.count(MergeVerdict.MERGED),
                report.count(MergeVerdict.REQUEUED),
                report.count(MergeVerdict.FAILED),
            )
        return report

    def stop(self) -> None:
        """Ask run_forever() to exit after the current tick."""
        self._stop_requested.set()

    def run_forever(self) -> None:
        """Tick on a fixed interval until stop() is called."""
        while not self._stop_requested.is_set():
            self.tick()
            self._stop_requested.wait(self._config.scheduler_tick_seconds)
