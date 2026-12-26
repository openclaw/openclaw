"""SQLite-backed shared work queue with atomic claims, leases, and versioned merges."""

from __future__ import annotations

import sqlite3
import time
import uuid
from collections.abc import Collection, Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path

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
from .queue import Clock, UnknownDependencyError

LEASE_EXPIRED_REASON = "lease expired before the worker submitted a result"
MERGE_CONFLICT_REASON = "merge target changed since the task was claimed"
DEPENDENCY_FAILED_REASON = "a dependency failed"
INITIAL_MERGE_VERSION = 0

PENDING = TaskStatus.PENDING.value
CLAIMED = TaskStatus.CLAIMED.value
SUBMITTED = TaskStatus.SUBMITTED.value
MERGED = TaskStatus.MERGED.value
FAILED = TaskStatus.FAILED.value

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    key              TEXT PRIMARY KEY,
    payload          TEXT NOT NULL,
    capability       TEXT NOT NULL,
    priority         INTEGER NOT NULL,
    merge_key        TEXT NOT NULL,
    status           TEXT NOT NULL,
    attempts         INTEGER NOT NULL DEFAULT 0,
    available_at     REAL NOT NULL,
    claimed_by       TEXT,
    lease_token      TEXT,
    lease_expires_at REAL,
    base_version     INTEGER,
    result           TEXT,
    submitted_at     REAL,
    last_error       TEXT,
    created_at       REAL NOT NULL,
    updated_at       REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_claimable
    ON tasks (status, capability, priority DESC, created_at);
CREATE TABLE IF NOT EXISTS task_dependencies (
    task_key   TEXT NOT NULL REFERENCES tasks (key),
    depends_on TEXT NOT NULL REFERENCES tasks (key),
    PRIMARY KEY (task_key, depends_on)
);
CREATE TABLE IF NOT EXISTS merge_targets (
    merge_key   TEXT PRIMARY KEY,
    version     INTEGER NOT NULL,
    value       TEXT NOT NULL,
    merged_from TEXT NOT NULL,
    merged_at   REAL NOT NULL
);
"""

_CLAIM_QUERY_TEMPLATE = """
SELECT t.key, t.payload, t.capability, t.merge_key, t.attempts,
       COALESCE(m.version, {initial_version}) AS base_version
FROM tasks AS t
LEFT JOIN merge_targets AS m ON m.merge_key = t.merge_key
WHERE t.status = ?
  AND t.available_at <= ?
  AND t.capability IN ({placeholders})
  AND NOT EXISTS (
      SELECT 1 FROM task_dependencies AS d
      JOIN tasks AS dep ON dep.key = d.depends_on
      WHERE d.task_key = t.key AND dep.status != ?
  )
ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC
LIMIT 1
"""

_FAIL_BLOCKED_QUERY = """
UPDATE tasks SET status = ?, last_error = ?, updated_at = ?
WHERE status = ?
  AND EXISTS (
      SELECT 1 FROM task_dependencies AS d
      JOIN tasks AS dep ON dep.key = d.depends_on
      WHERE d.task_key = tasks.key AND dep.status = ?
  )
"""


class SQLiteTaskQueue:
    """Shared work queue in one SQLite file; WAL mode lets many workers share it."""

    def __init__(
        self,
        path: str | Path,
        config: PoolConfig = DEFAULT_CONFIG,
        clock: Clock = time.time,
    ) -> None:
        """Open or create the queue database at path."""
        self._path = str(path)
        self._config = config
        self._clock = clock
        self._initialise_schema()

    # -- connection plumbing -------------------------------------------------

    def _initialise_schema(self) -> None:
        """Enable WAL journaling and create tables if they do not exist."""
        with self._connection() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(_SCHEMA)

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        """Yield a short-lived autocommit connection so each call is thread-safe."""
        conn = sqlite3.connect(
            self._path,
            timeout=self._config.sqlite_busy_timeout_seconds,
            isolation_level=None,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        """Yield a connection inside BEGIN IMMEDIATE so writers never interleave."""
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")

    # -- enqueue ---------------------------------------------------------------

    def enqueue_many(self, specs: Sequence[TaskSpec]) -> list[str]:
        """Insert tasks in order, skipping keys that already exist; return new keys."""
        now = self._clock()
        inserted: list[str] = []
        with self._transaction() as conn:
            for spec in specs:
                if self._insert_task(conn, spec, now):
                    inserted.append(spec.key)
        return inserted

    def _insert_task(self, conn: sqlite3.Connection, spec: TaskSpec, now: float) -> bool:
        """Insert one task unless its key exists; return True when it was new."""
        cursor = conn.execute(
            """
            INSERT INTO tasks (key, payload, capability, priority, merge_key, status,
                               available_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (key) DO NOTHING
            """,
            (
                spec.key,
                spec.payload,
                spec.capability,
                spec.priority,
                spec.resolved_merge_key,
                PENDING,
                now,
                now,
                now,
            ),
        )
        if cursor.rowcount == 0:
            return False
        self._insert_dependencies(conn, spec)
        return True

    def _insert_dependencies(self, conn: sqlite3.Connection, spec: TaskSpec) -> None:
        """Link a new task to its dependencies, which must already be enqueued."""
        for dependency in spec.depends_on:
            exists = conn.execute("SELECT 1 FROM tasks WHERE key = ?", (dependency,)).fetchone()
            if exists is None:
                raise UnknownDependencyError(spec.key, dependency)
            conn.execute(
                "INSERT OR IGNORE INTO task_dependencies (task_key, depends_on) VALUES (?, ?)",
                (spec.key, dependency),
            )

    # -- claim / heartbeat / submit / release ---------------------------------------

    def claim(self, worker_id: str, capabilities: Collection[str]) -> ClaimedTask | None:
        """Atomically lease the best eligible task for these capabilities, if any."""
        wanted = tuple(sorted(capabilities))
        if not wanted:
            return None
        now = self._clock()
        query = _CLAIM_QUERY_TEMPLATE.format(
            initial_version=INITIAL_MERGE_VERSION,
            placeholders=", ".join("?" for _ in wanted),
        )
        with self._transaction() as conn:
            row = conn.execute(query, (PENDING, now, *wanted, MERGED)).fetchone()
            if row is None:
                return None
            claimed = ClaimedTask(
                key=str(row["key"]),
                payload=str(row["payload"]),
                capability=str(row["capability"]),
                merge_key=str(row["merge_key"]),
                attempt=int(row["attempts"]) + 1,
                lease_token=uuid.uuid4().hex,
                lease_expires_at=now + self._config.lease_seconds,
                base_version=int(row["base_version"]),
            )
            self._mark_claimed(conn, claimed, worker_id, now)
        return claimed

    def _mark_claimed(
        self, conn: sqlite3.Connection, claimed: ClaimedTask, worker_id: str, now: float
    ) -> None:
        """Write the lease for a task selected inside the current transaction."""
        conn.execute(
            """
            UPDATE tasks
            SET status = ?, claimed_by = ?, lease_token = ?, lease_expires_at = ?,
                attempts = ?, base_version = ?, updated_at = ?
            WHERE key = ? AND status = ?
            """,
            (
                CLAIMED,
                worker_id,
                claimed.lease_token,
                claimed.lease_expires_at,
                claimed.attempt,
                claimed.base_version,
                now,
                claimed.key,
                PENDING,
            ),
        )

    def heartbeat(self, task_key: str, lease_token: str) -> bool:
        """Extend a live lease; return False if the caller no longer owns the task."""
        now = self._clock()
        with self._transaction() as conn:
            cursor = conn.execute(
                """
                UPDATE tasks SET lease_expires_at = ?, updated_at = ?
                WHERE key = ? AND lease_token = ? AND status = ? AND lease_expires_at >= ?
                """,
                (now + self._config.lease_seconds, now, task_key, lease_token, CLAIMED, now),
            )
            return cursor.rowcount == 1

    def submit(self, task_key: str, lease_token: str, result: str) -> bool:
        """Record a result for a live lease; return False if ownership was lost."""
        now = self._clock()
        with self._transaction() as conn:
            cursor = conn.execute(
                """
                UPDATE tasks
                SET status = ?, result = ?, submitted_at = ?, lease_token = NULL,
                    lease_expires_at = NULL, updated_at = ?
                WHERE key = ? AND lease_token = ? AND status = ? AND lease_expires_at >= ?
                """,
                (SUBMITTED, result, now, now, task_key, lease_token, CLAIMED, now),
            )
            return cursor.rowcount == 1

    def release(self, task_key: str, lease_token: str, error: str) -> bool:
        """Give a task back after a handler failure so it can be retried or failed."""
        now = self._clock()
        with self._transaction() as conn:
            row = conn.execute(
                "SELECT attempts FROM tasks WHERE key = ? AND lease_token = ? AND status = ?",
                (task_key, lease_token, CLAIMED),
            ).fetchone()
            if row is None:
                return False
            self._retry_or_fail(conn, task_key, int(row["attempts"]), error, now)
            return True

    def _retry_or_fail(
        self, conn: sqlite3.Connection, task_key: str, attempts: int, reason: str, now: float
    ) -> TaskStatus:
        """Send a task back to pending with backoff, or fail it at the attempt limit."""
        exhausted = attempts >= self._config.max_attempts
        status = TaskStatus.FAILED if exhausted else TaskStatus.PENDING
        available_at = now + self._config.retry_backoff_seconds * attempts
        conn.execute(
            """
            UPDATE tasks
            SET status = ?, available_at = ?, last_error = ?, lease_token = NULL,
                lease_expires_at = NULL, base_version = NULL, result = NULL, updated_at = ?
            WHERE key = ?
            """,
            (status.value, available_at, reason, now, task_key),
        )
        return status

    # -- scheduler-side maintenance ----------------------------------------------

    def reap_expired_leases(self) -> int:
        """Return tasks whose leases expired to the pool; return how many were reaped."""
        now = self._clock()
        with self._transaction() as conn:
            expired = conn.execute(
                "SELECT key, attempts FROM tasks WHERE status = ? AND lease_expires_at < ?",
                (CLAIMED, now),
            ).fetchall()
            for row in expired:
                self._retry_or_fail(
                    conn, str(row["key"]), int(row["attempts"]), LEASE_EXPIRED_REASON, now
                )
        return len(expired)

    def fail_blocked_dependents(self) -> int:
        """Fail pending tasks whose dependencies failed, following whole chains."""
        now = self._clock()
        total = 0
        with self._transaction() as conn:
            while True:
                cursor = conn.execute(
                    _FAIL_BLOCKED_QUERY,
                    (FAILED, DEPENDENCY_FAILED_REASON, now, PENDING, FAILED),
                )
                if cursor.rowcount == 0:
                    break
                total += cursor.rowcount
        return total

    def merge_submitted(self, limit: int) -> list[MergeOutcome]:
        """Commit up to limit submitted results, oldest first, with version checks."""
        now = self._clock()
        with self._transaction() as conn:
            rows = conn.execute(
                """
                SELECT key, merge_key, result, attempts, base_version FROM tasks
                WHERE status = ? ORDER BY submitted_at ASC, rowid ASC LIMIT ?
                """,
                (SUBMITTED, limit),
            ).fetchall()
            return [self._merge_one(conn, row, now) for row in rows]

    def _merge_one(self, conn: sqlite3.Connection, row: sqlite3.Row, now: float) -> MergeOutcome:
        """Merge one result if its base version is still current, else retry it."""
        task_key = str(row["key"])
        merge_key = str(row["merge_key"])
        current_version = self._current_version(conn, merge_key)
        if current_version != int(row["base_version"]):
            status = self._retry_or_fail(
                conn, task_key, int(row["attempts"]), MERGE_CONFLICT_REASON, now
            )
            verdict = MergeVerdict.REQUEUED if status is TaskStatus.PENDING else MergeVerdict.FAILED
            return MergeOutcome(task_key, merge_key, verdict, current_version)
        new_version = current_version + 1
        self._write_merge_target(conn, merge_key, new_version, str(row["result"]), task_key, now)
        conn.execute(
            "UPDATE tasks SET status = ?, updated_at = ? WHERE key = ?",
            (MERGED, now, task_key),
        )
        return MergeOutcome(task_key, merge_key, MergeVerdict.MERGED, new_version)

    def _current_version(self, conn: sqlite3.Connection, merge_key: str) -> int:
        """Return the committed version of a merge target, or the initial version."""
        row = conn.execute(
            "SELECT version FROM merge_targets WHERE merge_key = ?", (merge_key,)
        ).fetchone()
        return INITIAL_MERGE_VERSION if row is None else int(row["version"])

    def _write_merge_target(
        self,
        conn: sqlite3.Connection,
        merge_key: str,
        version: int,
        value: str,
        task_key: str,
        now: float,
    ) -> None:
        """Upsert the committed value and version for a merge target."""
        conn.execute(
            """
            INSERT INTO merge_targets (merge_key, version, value, merged_from, merged_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (merge_key) DO UPDATE SET
                version = excluded.version,
                value = excluded.value,
                merged_from = excluded.merged_from,
                merged_at = excluded.merged_at
            """,
            (merge_key, version, value, task_key, now),
        )

    # -- read-only inspection -------------------------------------------------------

    def get_task(self, task_key: str) -> TaskRecord | None:
        """Return a snapshot of one task, or None if the key is unknown."""
        with self._connection() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE key = ?", (task_key,)).fetchone()
        return None if row is None else _row_to_record(row)

    def merged_value(self, merge_key: str) -> MergedValue | None:
        """Return the committed value for a merge target, or None if never merged."""
        with self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM merge_targets WHERE merge_key = ?", (merge_key,)
            ).fetchone()
        if row is None:
            return None
        return MergedValue(
            merge_key=str(row["merge_key"]),
            version=int(row["version"]),
            value=str(row["value"]),
            merged_from=str(row["merged_from"]),
        )

    def status_counts(self) -> dict[TaskStatus, int]:
        """Return how many tasks are in each lifecycle state."""
        counts = {status: 0 for status in TaskStatus}
        with self._connection() as conn:
            rows = conn.execute("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
            for row in rows:
                counts[TaskStatus(str(row["status"]))] = int(row["n"])
        return counts


def _optional_str(value: object) -> str | None:
    """Convert a nullable SQLite column to str or None."""
    return None if value is None else str(value)


def _row_to_record(row: sqlite3.Row) -> TaskRecord:
    """Build a TaskRecord from a full tasks row."""
    return TaskRecord(
        key=str(row["key"]),
        payload=str(row["payload"]),
        capability=str(row["capability"]),
        priority=int(row["priority"]),
        merge_key=str(row["merge_key"]),
        status=TaskStatus(str(row["status"])),
        attempts=int(row["attempts"]),
        claimed_by=_optional_str(row["claimed_by"]),
        result=_optional_str(row["result"]),
        last_error=_optional_str(row["last_error"]),
    )
