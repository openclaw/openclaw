"""Self-assigning worker agents: each one claims its own next task from the shared queue."""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable, Collection
from enum import StrEnum
from types import TracebackType

from .config import DEFAULT_CONFIG, PoolConfig
from .models import ClaimedTask
from .queue import TaskQueue

logger = logging.getLogger(__name__)

TaskHandler = Callable[[ClaimedTask], str]


class WorkOutcome(StrEnum):
    """What a single pass of the worker loop ended up doing."""

    IDLE = "idle"
    SUBMITTED = "submitted"
    RELEASED = "released"
    LEASE_LOST = "lease_lost"


class LeaseKeeper:
    """Background heartbeat that keeps one claimed task's lease alive while it runs."""

    def __init__(self, queue: TaskQueue, task: ClaimedTask, interval_seconds: float) -> None:
        """Prepare a heartbeat thread for the given task without starting it."""
        self._queue = queue
        self._task = task
        self._interval_seconds = interval_seconds
        self._done = threading.Event()
        self._lost = threading.Event()
        self._thread = threading.Thread(target=self._beat, name=f"lease-{task.key}", daemon=True)

    @property
    def lost(self) -> bool:
        """Return True if a heartbeat was rejected, meaning another worker may own the task."""
        return self._lost.is_set()

    def __enter__(self) -> LeaseKeeper:
        """Start heartbeating."""
        self._thread.start()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Stop heartbeating and wait for the thread to finish."""
        self._done.set()
        self._thread.join()

    def _beat(self) -> None:
        """Renew the lease every interval until stopped or ownership is lost."""
        while not self._done.wait(self._interval_seconds):
            if not self._queue.heartbeat(self._task.key, self._task.lease_token):
                logger.warning("lease lost for task %s", self._task.key)
                self._lost.set()
                return


class Worker:
    """Agent loop that claims, executes, and submits tasks matching its capabilities."""

    def __init__(
        self,
        queue: TaskQueue,
        worker_id: str,
        capabilities: Collection[str],
        handler: TaskHandler,
        config: PoolConfig = DEFAULT_CONFIG,
    ) -> None:
        """Bind the worker to a queue, an identity, its capability tags, and a handler."""
        if not capabilities:
            raise ValueError("a worker needs at least one capability tag")
        self._queue = queue
        self._worker_id = worker_id
        self._capabilities = frozenset(capabilities)
        self._handler = handler
        self._config = config
        self._stop_requested = threading.Event()

    @property
    def worker_id(self) -> str:
        """Return this worker's identity as recorded on claimed tasks."""
        return self._worker_id

    def stop(self) -> None:
        """Ask the loop to exit after the current task; never interrupts work midway."""
        self._stop_requested.set()

    def run_forever(self) -> None:
        """Claim and process tasks until stop() is called, idling when the pool is empty."""
        while not self._stop_requested.is_set():
            if self.run_once() is WorkOutcome.IDLE:
                self._stop_requested.wait(self._config.idle_poll_seconds)

    def run_once(self) -> WorkOutcome:
        """Claim at most one task and carry it through to submit or release."""
        task = self._queue.claim(self._worker_id, self._capabilities)
        if task is None:
            return WorkOutcome.IDLE
        return self._execute(task)

    def _execute(self, task: ClaimedTask) -> WorkOutcome:
        """Run the handler under a live lease and report the result to the queue."""
        with LeaseKeeper(self._queue, task, self._config.heartbeat_interval_seconds) as keeper:
            result, error = self._run_handler(task)
        if keeper.lost:
            return WorkOutcome.LEASE_LOST
        if error is not None:
            self._queue.release(task.key, task.lease_token, error)
            return WorkOutcome.RELEASED
        if self._queue.submit(task.key, task.lease_token, result):
            return WorkOutcome.SUBMITTED
        return WorkOutcome.LEASE_LOST

    def _run_handler(self, task: ClaimedTask) -> tuple[str, str | None]:
        """Call the handler, turning any exception into an error message."""
        try:
            return self._handler(task), None
        except Exception as error:  # a bad task must never kill the worker
            logger.exception("handler failed for task %s", task.key)
            return "", f"{type(error).__name__}: {error}"
