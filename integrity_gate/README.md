# Integrity gate: claim-and-merge task pool

A self-contained Python 3.11+ package (`claim_merge_pool`) that replaces the
**lead-dispatcher orchestrator** pattern with a **claim-and-merge task pool**: a shared work
queue, worker agents that assign work to themselves, and a scheduler that sequences and merges
work but never hands a task to a particular worker.

It has no runtime dependencies beyond the Python standard library (`sqlite3`). It does not touch
the TypeScript Gateway; it is a reference implementation that multi-agent setups (for example
[parallel specialist lanes](../docs/concepts/parallel-specialist-lanes.md)) can adopt or port.

## Architecture change

### Before: lead dispatcher

```mermaid
flowchart LR
    Lead["Lead agent<br/>(orchestrator)"] -->|assigns task 1| W1[Worker A]
    Lead -->|assigns task 2| W2[Worker B]
    Lead -->|assigns task 3| W3[Worker C]
    W1 -->|result| Lead
    W2 -->|result| Lead
    W3 -->|result| Lead
```

One lead agent decides who does what, tracks every in-flight task in its own context, and
accepts results on trust. That makes it:

- a **single point of failure**: if the lead crashes or loses context, in-flight work is orphaned;
- a **single point of authority**: whatever the lead accepts becomes truth, with no check that the
  result was built on current state;
- a **bottleneck**: every assignment and every result passes through one context window.

### After: claim-and-merge pool

```mermaid
flowchart LR
    S["Scheduler<br/>(enqueue, reap, merge)"] -->|enqueue plan| Q[(Shared queue<br/>SQLite WAL)]
    W1[Worker A] -->|claim / heartbeat / submit| Q
    W2[Worker B] -->|claim / heartbeat / submit| Q
    W3[Worker C] -->|claim / heartbeat / submit| Q
    S -->|reap expired leases<br/>merge with version check| Q
```

| Role          | Does                                                                              | Never does                          |
| ------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| **Queue**     | Stores tasks, leases, dependencies and merged results; every write is atomic       | Run work                            |
| **Worker**    | Claims the best eligible task for its capability tags, heartbeats, runs a handler | Pick work for anyone else           |
| **Scheduler** | Enqueues plans in dependency order, reaps dead leases, merges submitted results   | Call `claim()` or assign a worker      |

**Scheduler, not dispatcher.** The scheduler only shapes *what* is eligible and *when*
(dependencies, priorities, retries). *Who* runs a task is decided by whichever worker claims it
first. A test (`tests/test_scheduler.py::test_scheduler_never_dispatches`) pins this down with
a queue whose `claim()` raises.

## Task lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue (idempotent by key)
    pending --> claimed: worker claim (atomic, lease + token)
    claimed --> claimed: heartbeat extends lease
    claimed --> submitted: submit(result) with live lease
    claimed --> pending: handler error or lease expired (attempts left)
    claimed --> failed: handler error or lease expired (attempts exhausted)
    submitted --> merged: scheduler merge, base version still current
    submitted --> pending: merge conflict (attempts left)
    submitted --> failed: merge conflict (attempts exhausted)
    pending --> failed: a dependency failed (cascade)
    merged --> [*]
    failed --> [*]
```

1. **Enqueue.** `TaskSpec.key` is the task's identity, so re-enqueueing the same key is a no-op.
   Dependencies must already exist (the scheduler sorts a plan so they do; cycles are rejected).
2. **Claim.** Inside `BEGIN IMMEDIATE`, a worker selects the highest-priority, oldest pending task
   whose capability it advertises, whose backoff has elapsed, and whose dependencies are all
   merged, then writes a lease (random token + expiry). Two workers can never hold the same task.
   The claim also records the merge target's current version as the task's **base version**.
3. **Work.** The worker runs an injected handler while a background thread heartbeats the lease.
4. **Submit.** The result is accepted only if the token still matches and the lease is live.
5. **Merge.** The scheduler commits submitted results oldest first. If the merge target's version
   still equals the task's base version, the result is written and the version goes up by one;
   otherwise the task is sent back to be redone against the newer state.

## Failure handling

| Failure                               | What happens                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Worker crashes or hangs               | Heartbeats stop, the lease expires, `reap_expired_leases()` returns the task to `pending`       |
| Late result from a reaped worker      | Rejected: its lease token was cleared, so `submit()` returns `False`                                 |
| Handler raises                        | Worker calls `release()`; the task retries after linear backoff (`retry_backoff_seconds × attempt`) |
| Retries exhausted (`max_attempts`)       | Task becomes `failed` with `last_error` recorded                                                     |
| Dependency failed                     | `fail_blocked_dependents()` fails the whole downstream chain instead of leaving it stuck       |
| Two workers wrote the same target     | First merge wins; the second is a version conflict and is redone against the new version          |
| Scheduler crashes                     | Workers keep claiming and submitting; a restarted scheduler resumes reaping and merging from the queue |

All timings and limits live in one frozen `PoolConfig` (lease, heartbeat interval, max attempts,
backoff, idle poll, tick interval, merge batch size, SQLite busy timeout). The config refuses a
heartbeat interval that is not shorter than the lease.

## Why integrity-first

- **No single authority.** Truth lives in the queue, not in one agent's context. Any number of
  workers or a restarted scheduler can pick up exactly where things stand.
- **Proof of ownership.** Every heartbeat, submit and release must present the lease token.
- **Results are checked, not trusted.** A result merges only if it was built on the version that
  is still current (optimistic concurrency), so stale work cannot overwrite newer work.
- **Auditable.** Each task row keeps `claimed_by`, `attempts` and `last_error`; each merge target keeps
  `version` and `merged_from`.

## Layout

| File                                  | Purpose                                                       |
| ------------------------------------- | ------------------------------------------------------------- |
| `claim_merge_pool/config.py`          | Named constants and the frozen `PoolConfig`                        |
| `claim_merge_pool/models.py`          | `TaskStatus`, `TaskSpec`, `ClaimedTask`, merge outcome types                  |
| `claim_merge_pool/queue.py`           | `TaskQueue` protocol, so a Redis backend can be added later        |
| `claim_merge_pool/sqlite_queue.py`    | SQLite (WAL) backend: atomic claim, leases, retries, merges   |
| `claim_merge_pool/worker.py`          | Self-assigning `Worker` loop and `LeaseKeeper` heartbeat thread      |
| `claim_merge_pool/scheduler.py`       | `Scheduler` and `order_by_dependencies`                                |
| `tests/`                             | pytest suite using a temp SQLite file and a fake clock        |

## Usage sketch

```python
from claim_merge_pool import ClaimedTask, Scheduler, SQLiteTaskQueue, TaskSpec, Worker

queue = SQLiteTaskQueue("pool.sqlite3")
scheduler = Scheduler(queue)
scheduler.submit_plan(
    [
        TaskSpec(key="fetch", payload='{"url": "..."}', capability="network"),
        TaskSpec(key="summarise", payload="{}", depends_on=("fetch",), merge_key="report"),
    ]
)


def handle(task: ClaimedTask) -> str:
    """Do the work for one task and return its result as text (JSON recommended)."""
    return "..."


worker = Worker(queue, worker_id="worker-1", capabilities={"network", "general"}, handler=handle)
# Run worker.run_forever() and scheduler.run_forever() in their own threads or processes;
# call .stop() on each for a graceful shutdown after the current task or tick.
```

## Development

```bash
cd integrity_gate
python -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
ruff check . && ruff format --check . && mypy --strict claim_merge_pool tests
pytest
```

## Extending

- **Redis backend:** implement `TaskQueue` (for example, a sorted set per capability for claims,
  `SET NX PX` style leases, and a Lua script or `WATCH`/`MULTI` for the version-checked merge).
  No Redis dependency is added here.
- **Custom merge:** merging currently replaces the target value with the result. A merge function
  (for example, a JSON patch or a three-way merge) can be added to `_merge_one` without changing the
  lifecycle.
