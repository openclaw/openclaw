import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readBoardHtml } from "../boards/board-store.test-support.js";
import { buildWidgetDocument } from "../canvas/wrap.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.entry.js";
import * as historyReaders from "../config/sessions/session-transcript-worker-readers.js";
import { invalidateRegisteredAgentDatabasesMemo } from "../state/openclaw-agent-db-registry-listing.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { boardStore } from "./board-store.js";
import { progressCardStore } from "./progress-card-store.js";
import { createBoardHarness } from "./server-methods/board.test-support.js";
import { progressCardHandlers } from "./server-methods/progress-card.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

it("keeps global boards and progress under each owner's canonical row across reopen", async () => {
  const stateDir = tempDirs.make("openclaw-gateway-global-boards-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = {
    agents: { ownership: "explicit" as const, entries: { main: {}, work: {} } },
    session: { scope: "global" as const },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  const { invoke, handlers, broadcast } = createBoardHarness(undefined, {}, boardStore, {
    getRuntimeConfig: () => cfg,
  });
  Object.assign(handlers, progressCardHandlers);

  for (const agentId of ["main", "work"]) {
    const database = openOpenClawAgentDatabase({ agentId });
    replaceSessionEntrySync(
      { agentId, sessionKey: "global", storePath: database.path },
      { sessionId: `session-${agentId}`, updatedAt: 1 },
    );
    const written = await invoke("board.widget.put", {
      sessionKey: "global",
      agentId,
      name: "status",
      content: { kind: "html", html: `<p>${agentId}</p>` },
    });
    expect(written).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionKey: `agent:${agentId}:global`,
        revision: 1,
      }),
    );
    expect(database.db.prepare("SELECT session_key FROM board_tabs").all()).toEqual([
      expect.objectContaining({ session_key: "global" }),
    ]);
    const progress = await invoke("progressCard.put", {
      sessionKey: "global",
      agentId,
      plan: [{ step: `${agentId} done`, status: "completed" }],
    });
    expect(progress).toHaveBeenCalledWith(
      true,
      { card: expect.objectContaining({ sessionKey: `agent:${agentId}:global`, revision: 1 }) },
      undefined,
    );
    expect(database.db.prepare("SELECT session_key FROM session_progress_cards").all()).toEqual([
      expect.objectContaining({ session_key: "global" }),
    ]);
    expect(database.db.prepare("SELECT session_key FROM session_nodes").all()).toEqual([
      expect.objectContaining({ session_key: "global" }),
    ]);
  }
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();

  for (const agentId of ["main", "work"]) {
    const target = { sessionKey: "global", agentId };
    for (const params of [target, { sessionKey: `agent:${agentId}:main` }]) {
      expect(await boardStore.getSnapshot(params)).toMatchObject({
        sessionKey: "global",
        widgets: [{ name: "status", revision: 1 }],
      });
      expect((await readBoardHtml(boardStore, params, "status"))?.html).toBe(
        buildWidgetDocument("status", `<p>${agentId}</p>`),
      );
      const snapshot = await invoke("board.get", params);
      expect(snapshot).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          sessionKey: `agent:${agentId}:global`,
          widgets: [expect.objectContaining({ name: "status", revision: 1 })],
        }),
      );
    }
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    const parentSql = observeMainThreadSql();
    try {
      const progress = await invoke("progressCard.get", { sessionKey: "global", agentId });
      expect(progress).toHaveBeenCalledWith(
        true,
        {
          card: expect.objectContaining({
            sessionKey: `agent:${agentId}:global`,
            revision: 1,
            steps: [{ step: `${agentId} done`, status: "completed" }],
          }),
        },
        undefined,
      );
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      parentSql.expectIdle();
    } finally {
      parentSql.restore();
    }
  }
  await invoke("progressCard.put", { sessionKey: "agent:work:main", expectedRevision: 2 });
  expect((await progressCardStore.get("global", "work"))?.revision).toBe(1);
  const cleared = await invoke("progressCard.put", {
    sessionKey: "global",
    agentId: "work",
    expectedRevision: 1,
  });
  expect(cleared).toHaveBeenCalledWith(true, { card: null }, undefined);
  expect(broadcast).toHaveBeenLastCalledWith(
    "progressCard.changed",
    {
      sessionKey: "agent:work:global",
      revision: null,
    },
    { sessionKeys: ["global"], agentId: "work" },
  );
  expect((await progressCardStore.get("global", "main"))?.revision).toBe(1);
});

it("keeps retained global progress separate from an ordinary qualified global row in per-sender mode", async () => {
  const stateDir = tempDirs.make("openclaw-gateway-retained-global-progress-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = {
    agents: {
      ownership: "explicit" as const,
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {}, work: {} },
    },
    session: { scope: "per-sender" as const },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  const { invoke, handlers } = createBoardHarness(undefined, {}, boardStore, {
    getRuntimeConfig: () => cfg,
  });
  Object.assign(handlers, progressCardHandlers);
  const targets = [
    { sessionKey: "global", agentId: "main" },
    { sessionKey: "global", agentId: "work" },
    { sessionKey: "agent:work:global", agentId: "work" },
  ];
  for (const target of targets) {
    const database = openOpenClawAgentDatabase({ agentId: target.agentId });
    replaceSessionEntrySync(
      { ...target, storePath: database.path },
      { sessionId: `${target.agentId}-${target.sessionKey}`, updatedAt: 1 },
    );
    const written = await invoke("progressCard.put", {
      ...target,
      markdown: `${target.agentId}/${target.sessionKey}`,
      plan: [{ step: "Done", status: "completed" }],
    });
    expect(written).toHaveBeenCalledWith(
      true,
      { card: expect.objectContaining({ revision: 1 }) },
      undefined,
    );
  }
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();

  for (const target of targets) {
    const read = await invoke("progressCard.get", target);
    expect(read).toHaveBeenCalledWith(
      true,
      {
        card: expect.objectContaining({
          sessionKey: `agent:${target.agentId}:global`,
          markdown: `${target.agentId}/${target.sessionKey}`,
          revision: 1,
        }),
      },
      undefined,
    );
  }
  const unqualified = await invoke("progressCard.get", { sessionKey: "global" });
  expect(unqualified).toHaveBeenCalledWith(
    true,
    { card: expect.objectContaining({ markdown: "main/global" }) },
    undefined,
  );
  const stale = await invoke("progressCard.put", {
    sessionKey: "global",
    agentId: "work",
    expectedRevision: 2,
  });
  expect(stale).toHaveBeenCalledWith(
    true,
    { card: expect.objectContaining({ markdown: "work/global", revision: 1 }) },
    undefined,
  );
  const cleared = await invoke("progressCard.put", {
    sessionKey: "global",
    agentId: "work",
    expectedRevision: 1,
  });
  expect(cleared).toHaveBeenCalledWith(true, { card: null }, undefined);
  expect(await progressCardStore.get("global", "work")).toBeNull();
  expect((await progressCardStore.get("global", "main"))?.markdown).toBe("main/global");
  expect((await progressCardStore.get("agent:work:global", "work"))?.markdown).toBe(
    "work/agent:work:global",
  );
});

it("prepares custom board targets off-thread and observes a newly registered store owner", async () => {
  const stateDir = tempDirs.make("openclaw-gateway-board-registry-");
  const storePath = path.join(stateDir, "custom", "sessions.json");
  const databasePath = path.join(stateDir, "custom", "openclaw-agent.sqlite");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = {
    agents: { ownership: "explicit" as const, entries: { main: {}, ops: {} } },
    session: { store: storePath },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  const target = { sessionKey: "agent:ops:board" };
  expect(await boardStore.getSnapshot(target)).toMatchObject({ revision: 0, widgets: [] });
  expect(fs.existsSync(databasePath)).toBe(false);

  const database = openOpenClawAgentDatabase({ agentId: "ops", path: databasePath });
  replaceSessionEntrySync(
    { agentId: "ops", sessionKey: target.sessionKey, storePath: database.path },
    { sessionId: "registered-board", updatedAt: 1 },
  );
  registerOpenClawAgentDatabase({ agentId: "ops", path: database.path });
  const host = observeHostDataSql();
  try {
    await boardStore.putWidget({
      ...target,
      name: "status",
      content: { kind: "html", html: "registered owner" },
    });
    expect(await boardStore.getSnapshot(target)).toMatchObject({
      revision: 1,
      widgets: [{ name: "status" }],
    });
    expect((await readBoardHtml(boardStore, target, "status"))?.html).toBe("registered owner");
    expect(host.queries).toEqual([]);
  } finally {
    host.restore();
  }
});

it("reopens separate boards and progress cards in a shared database owned by another agent", async () => {
  const stateDir = tempDirs.make("openclaw-gateway-shared-boards-");
  const storePath = path.join(stateDir, "shared.sqlite");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = {
    agents: {
      ownership: "explicit" as const,
      defaults: { sessionStore: { agentId: "alpha" } },
      entries: { alpha: {}, beta: {} },
    },
    session: { store: storePath },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  openOpenClawAgentDatabase({ agentId: "alpha", path: storePath });
  // An older canonical registration must not replace the configured store's physical owner.
  openOpenClawAgentDatabase({ agentId: "beta" });

  for (const agentId of ["alpha", "beta"]) {
    const sessionKey = `agent:${agentId}:main`;
    replaceSessionEntrySync(
      { agentId, sessionKey, storePath },
      { sessionId: `session-${agentId}`, updatedAt: Date.now() },
    );
    await boardStore.putWidget({
      sessionKey,
      name: agentId,
      content: { kind: "html", html: `<p>${agentId}</p>` },
    });
    await progressCardStore.put(sessionKey, { markdown: `${agentId} progress` });
  }
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();

  const { invoke } = createBoardHarness(undefined, {}, boardStore, { getRuntimeConfig: () => cfg });
  const create = historyReaders.createSessionHistoryWorkerReaders;
  const resolverSql: string[] = [];
  const observations: ReturnType<typeof observeHostDataSql>[] = [];
  let reads = 0;
  const finishObservation = () => {
    for (const host of observations.splice(0)) {
      resolverSql.push(
        ...host.queries.filter((sql) =>
          /\bfrom\s+"?(?:agent_databases|schema_meta)"?\b/iu.test(sql),
        ),
      );
      host.restore();
    }
  };
  const interception = vi
    .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
    .mockImplementation((run) => {
      const readers = create(run);
      return {
        ...readers,
        async readBoardSnapshot(input) {
          reads++;
          invalidateRegisteredAgentDatabasesMemo({});
          observations.push(observeHostDataSql());
          const snapshot = await readers.readBoardSnapshot(input);
          invalidateRegisteredAgentDatabasesMemo({});
          return snapshot;
        },
      };
    });
  try {
    for (const agentId of ["alpha", "beta"]) {
      try {
        const response = await invoke("board.get", { sessionKey: `agent:${agentId}:main` });
        expect(response).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            widgets: [expect.objectContaining({ name: agentId, revision: 1 })],
          }),
        );
      } finally {
        finishObservation();
      }
    }
    expect(reads).toBe(2);
    expect(resolverSql).toEqual([]);
  } finally {
    interception.mockRestore();
  }

  for (const agentId of ["alpha", "beta"]) {
    const sessionKey = `agent:${agentId}:main`;
    expect((await boardStore.getSnapshot({ sessionKey })).widgets).toEqual([
      expect.objectContaining({ name: agentId, revision: 1 }),
    ]);
    expect(await progressCardStore.get(sessionKey)).toMatchObject({
      sessionKey,
      markdown: `${agentId} progress`,
      revision: 1,
    });
  }

  for (const stage of ["before-read", "after-read"] as const) {
    const replacement = { ...cfg, session: { store: path.join(stateDir, "replacement.sqlite") } };
    const revoked = vi
      .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
      .mockImplementation((run) => {
        const readers = create(run);
        return {
          ...readers,
          async readBoardSnapshot(input) {
            if (stage === "before-read") {
              setRuntimeConfigSnapshot(replacement, replacement);
            }
            const snapshot = await readers.readBoardSnapshot(input);
            if (stage === "after-read") {
              setRuntimeConfigSnapshot(replacement, replacement);
            }
            return snapshot;
          },
        };
      });
    try {
      const response = await invoke("board.get", { sessionKey: "agent:beta:main" });
      expect(response).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          retryable: true,
          message: expect.stringContaining("board session changed"),
        }),
      );
      expect(fs.existsSync(replacement.session.store)).toBe(false);
    } finally {
      revoked.mockRestore();
      setRuntimeConfigSnapshot(cfg, cfg);
    }
  }
});

it("keeps missing progress-card storage absent and reports unreadable stored cards", async () => {
  const stateDir = tempDirs.make("openclaw-gateway-progress-reader-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
  setRuntimeConfigSnapshot(cfg, cfg);
  const key = "agent:main:main";
  expect(await progressCardStore.get(key)).toBeNull();
  expect(fs.existsSync(resolveOpenClawAgentSqlitePath({ agentId: "main" }))).toBe(false);
  expect(fs.existsSync(path.join(stateDir, "state", "openclaw.sqlite"))).toBe(false);
  const database = openOpenClawAgentDatabase({ agentId: "main" });
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: key, storePath: database.path },
    { sessionId: "reader-card", updatedAt: 1 },
  );
  expect(await progressCardStore.get(key)).toBeNull();
  await progressCardStore.put(key, { markdown: "card" });
  database.db
    .prepare("UPDATE session_progress_cards SET steps_json = ? WHERE session_key = ?")
    .run("invalid JSON", key);
  await expect(progressCardStore.get(key)).rejects.toThrow(/JSON/);
});
