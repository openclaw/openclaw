import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listExistingAgentDatabaseTargets,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));

import { createCanonicalRepairFixture } from "./doctor-session-repair-fixture.test-support.js";
import { repairStaleInvalidEntryWindows } from "./doctor-session-stale-windows.js";

const NOW = Date.UTC(2026, 11, 2);
const DAY_MS = 24 * 60 * 60 * 1_000;

describe("doctor stale invalid-entry session windows", () => {
  let state: OpenClawTestState | undefined;

  afterEach(async () => {
    note.mockClear();
    await state?.cleanup();
    state = undefined;
  });

  it("ends only stale running windows of cleared sessions, and only under --fix", async () => {
    state = await createOpenClawTestState({ prefix: "openclaw-doctor-stale-windows-" });
    const fixture = createCanonicalRepairFixture(state.stateDir);
    const keys = {
      cleared: "agent:main:cleared",
      clearedRecent: "agent:main:cleared-recent",
      live: "agent:main:live",
    };
    for (const [name, key] of Object.entries(keys)) {
      fixture.insert(key, { sessionId: name, updatedAt: 1 });
    }
    const database = fixture.database();
    database.db
      .prepare(
        "UPDATE session_nodes SET entry_json = '{}', entry_valid = -1 WHERE session_key IN (?, ?)",
      )
      .run(keys.cleared, keys.clearedRecent);
    const setWindow = database.db.prepare(
      "UPDATE session_windows SET status = 'running', updated_at = ? WHERE session_key = ?",
    );
    setWindow.run(NOW - 2 * DAY_MS, keys.cleared);
    setWindow.run(NOW - 1_000, keys.clearedRecent);
    setWindow.run(NOW - 2 * DAY_MS, keys.live);
    const readStatuses = () =>
      Object.fromEntries(
        database.db
          .prepare("SELECT session_key, status, ended_at FROM session_windows ORDER BY session_key")
          .all()
          .map((row) => [row.session_key, [row.status, row.ended_at]]),
      );
    const before = readStatuses();
    const targets = listExistingAgentDatabaseTargets(fixture.cfg, fixture.env);
    const settle = async () => {
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
    };

    const preview = await repairStaleInvalidEntryWindows({
      apply: false,
      env: fixture.env,
      targets,
      now: NOW,
    });
    await settle();
    expect(preview).toEqual({ found: 1, repaired: 0 });
    expect(note).toHaveBeenCalledWith(expect.stringContaining("Would end 1"), "Session windows");
    expect(
      fixture
        .database()
        .db.prepare(
          "SELECT session_key, status, ended_at FROM session_windows ORDER BY session_key",
        )
        .all().length,
    ).toBe(Object.keys(before).length);

    const fixed = await repairStaleInvalidEntryWindows({
      apply: true,
      env: fixture.env,
      targets,
      now: NOW,
    });
    await settle();
    expect(fixed).toEqual({ found: 1, repaired: 1 });
    const after = Object.fromEntries(
      fixture
        .database()
        .db.prepare(
          "SELECT session_key, status, ended_at FROM session_windows ORDER BY session_key",
        )
        .all()
        .map((row) => [row.session_key, [row.status, row.ended_at]]),
    );
    expect(after).toEqual({
      ...before,
      [keys.cleared]: ["killed", NOW],
    });
    expect(
      fixture
        .database()
        .db.prepare("SELECT entry_valid FROM session_nodes WHERE session_key = ?")
        .get(keys.cleared),
    ).toEqual({ entry_valid: -1 });
  });

  it("ends more stale windows than SQLite allows bound variables in one statement", async () => {
    const windowCount = 33_000;
    state = await createOpenClawTestState({ prefix: "openclaw-doctor-stale-windows-" });
    const fixture = createCanonicalRepairFixture(state.stateDir);
    fixture.insert("agent:main:cleared", { sessionId: "seed", updatedAt: 1 });
    const database = fixture.database();
    database.db
      .prepare("UPDATE session_nodes SET entry_json = '{}', entry_valid = -1 WHERE session_key = ?")
      .run("agent:main:cleared");
    database.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO session_windows (session_id, session_key, created_at, updated_at, status)
         SELECT 'bulk-' || i, 'agent:main:cleared', 1, ?, 'running' FROM n`,
      )
      .run(windowCount, NOW - 2 * DAY_MS);
    const targets = listExistingAgentDatabaseTargets(fixture.cfg, fixture.env);

    const fixed = await repairStaleInvalidEntryWindows({
      apply: true,
      env: fixture.env,
      targets,
      now: NOW,
    });
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();

    expect(fixed.repaired).toBeGreaterThanOrEqual(windowCount);
    expect(
      fixture
        .database()
        .db.prepare("SELECT COUNT(*) AS running FROM session_windows WHERE status = 'running'")
        .get(),
    ).toEqual({ running: 0 });
  });

  it.each([false, true])("leaves a database it opened closed again (apply: %s)", async (apply) => {
    state = await createOpenClawTestState({ prefix: "openclaw-doctor-stale-windows-" });
    const fixture = createCanonicalRepairFixture(state.stateDir);
    fixture.insert("agent:main:cleared", { sessionId: "cleared", updatedAt: 1 });
    const targets = listExistingAgentDatabaseTargets(fixture.cfg, fixture.env);
    const sqlitePath = targets[0]?.sqlitePath ?? "";
    expect(sqlitePath).not.toBe("");
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    expect(isOpenClawAgentDatabaseOpen(sqlitePath)).toBe(false);

    await repairStaleInvalidEntryWindows({ apply, env: fixture.env, targets, now: NOW });

    expect(isOpenClawAgentDatabaseOpen(sqlitePath)).toBe(false);
  });

  it("reports an unusable database as a warning and keeps scanning", async () => {
    const target: ExistingAgentDatabaseTarget = {
      agentId: "main",
      storePath: "/nonexistent/sessions.json",
      sqlitePath: "/nonexistent/openclaw-agent.sqlite",
    };

    await expect(
      repairStaleInvalidEntryWindows({ apply: true, env: {}, targets: [target], now: NOW }),
    ).resolves.toEqual({ found: 0, repaired: 0 });
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining("Agent main database"),
      "Doctor warnings",
    );
  });
});
