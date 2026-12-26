import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  readOpenClawAgentDatabaseRegistryToken,
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import { applySessionEntryCanonicalReplacements } from "./session-accessor.sqlite-replacement-projection.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import * as transcriptTargets from "./session-accessor.transcript-target.js";
import { setCanonicalSqliteSessionMainKey } from "./session-canonical-key.js";
import { readRetainedSessionEntryFacts } from "./session-entry-read-facts.js";
import { readSessionEntriesFromStoreInWorker } from "./session-entry-read-runtime.js";
import {
  captureSessionStoreReadCandidates,
  prepareSessionStoreTargetInventory,
} from "./session-store-target-inventory.js";
import {
  prepareSessionStoreTargetInventoryRead,
  withSessionStoreTarget,
} from "./session-store-target-runtime.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { useTempSessionsFixture } from "./test-helpers.js";

afterAll(clearRuntimeConfigSnapshot);

describe("transcript turn physical identity", () => {
  const fixture = useTempSessionsFixture("openclaw-transcript-identity-");
  beforeEach(() => setRuntimeConfigSnapshot({}));
  const sessionId = "selected-window";
  const scope = (sessionKey = "global") => ({
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: fixture.storePath(),
  });
  const database = () => openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())));
  const message = { role: "user", content: "Selected conversation" };
  const persist = (sessionKey: string) =>
    persistSessionTranscriptTurn(scope(sessionKey), {
      expectedSessionId: sessionId,
      messages: [{ message }],
      updateMode: "none",
    });
  const resolveTarget = (target: ReturnType<typeof scope>) =>
    transcriptTargets.resolveSessionTranscriptRuntimeTarget(target, undefined, {
      keyFormat: "agent-qualified",
    });
  const retainEntry = (target: ReturnType<typeof scope>) =>
    readSessionEntriesFromStoreInWorker({
      agentId: "main",
      storePath: target.storePath,
      sessionKeys: [target.sessionKey],
    });
  const inventoryReader =
    (...args: Parameters<typeof prepareSessionStoreTargetInventory>) =>
    () =>
      prepareSessionStoreTargetInventoryRead(prepareSessionStoreTargetInventory(...args)).withRead(
        async (inventory) => inventory.agents[0]?.result,
      );
  const agents = { entries: { main: {}, other: {} } };
  const keys = () =>
    database().db.prepare("SELECT session_key FROM session_nodes ORDER BY session_key").all();
  const retainWindowOnly = () => {
    database().db.prepare("UPDATE session_nodes SET entry_json = '{}'").run();
    database().db.prepare("UPDATE session_nodes SET entry_valid = -1").run();
  };

  afterEach(() => vi.restoreAllMocks());

  it("retains locked full entry facts without announcing an unchanged entry, and publishes real changes", async () => {
    const target = scope("agent:main:retained-turn");
    const entry = {
      sessionId,
      updatedAt: 1,
      delivery: { kind: "none" as const },
      skillsSnapshot: { prompt: "Stable synthetic prompt", skills: [] },
    };
    replaceSessionEntrySync(target, entry);
    await retainEntry(target);
    const changes: string[] = [];
    const stop = sessionChanges.subscribe((change) => {
      if ("sessionKey" in change && change.sessionKey === target.sessionKey) {
        changes.push(change.scope ?? "unspecified");
      }
    });
    const retained = () =>
      readRetainedSessionEntryFacts(
        { agentId: "main", path: database().path },
        { sessionKeys: [target.sessionKey], projection: "full" },
      )?.entries[0]?.entry;
    try {
      await persistSessionTranscriptTurn(target, {
        messages: [{ message }],
        touchSessionEntry: false,
      });
      expect(changes).toEqual([]);
      expect(retained()).toEqual(entry);
      await persistSessionTranscriptTurn(target, {
        messages: [{ message: { role: "assistant", content: "Changed entry turn" } }],
        touchSessionEntry: true,
      });
      expect(changes).toEqual(["session-entry"]);
      expect(retained()).toMatchObject({
        sessionId,
        skillsSnapshot: entry.skillsSnapshot,
        updatedAt: expect.any(Number),
      });
      expect(retained()?.updatedAt).toBeGreaterThan(entry.updatedAt);
    } finally {
      stop();
    }
  });

  it("resolves the current transcript and lifecycle revision across entry writes", async () => {
    const selected = scope("agent:main:current");
    replaceSessionEntrySync(selected, { sessionId, updatedAt: 1, lifecycleRevision: "first" });
    await retainEntry(selected);
    expect(await resolveTarget(selected)).toMatchObject({
      sessionId,
      sessionKey: selected.sessionKey,
      selectedLifecycleRevision: "first",
    });
    await replaceSessionEntry(selected, { sessionId, updatedAt: 2, lifecycleRevision: "second" });
    expect(await resolveTarget(selected)).toMatchObject({
      sessionId,
      sessionKey: selected.sessionKey,
      selectedLifecycleRevision: "second",
    });
  });

  it("rejects a stale cron selection even if the transcript owner still matches", async () => {
    const base = scope("agent:main:cron:job");
    const run = scope(`${base.sessionKey}:run:${sessionId}`);
    replaceSessionEntrySync(base, { sessionId, updatedAt: 1, lifecycleRevision: "new-base" });
    replaceSessionEntrySync(run, { sessionId, updatedAt: 2, lifecycleRevision: "run" });
    const before = loadTranscriptEventsSync(run);
    const append = (revision: string, owner: string) =>
      persistSessionTranscriptTurn(base, {
        expectedSessionId: sessionId,
        expectedRequestedRow: { sessionKey: base.sessionKey, lifecycleRevision: revision },
        expectedLifecycleRevision: owner,
        messages: [{ message }],
        updateMode: "none",
      });
    for (const [revision, owner] of [
      ["old-base", "run"],
      ["new-base", "old-run"],
    ] as const) {
      await expect(append(revision, owner)).resolves.toMatchObject({
        rejectedReason: "session-rebound",
      });
      expect(loadTranscriptEventsSync(run)).toEqual(before);
    }
    await expect(append("new-base", "run")).resolves.toMatchObject({
      messages: [{ appended: true }],
    });
  });

  it("resolves a shared session ID to its transcript owner after the requested row's facts are retained", async () => {
    const base = scope("agent:main:cron:job");
    const run = scope(`${base.sessionKey}:run:${sessionId}`);
    replaceSessionEntrySync(base, { sessionId, updatedAt: 1, lifecycleRevision: "base" });
    replaceSessionEntrySync(run, { sessionId, updatedAt: 2, lifecycleRevision: "run" });
    await retainEntry(base);
    expect(await resolveTarget(base)).toMatchObject({
      sessionId,
      sessionKey: run.sessionKey,
      selectedSessionId: sessionId,
      selectedLifecycleRevision: "run",
    });
    const originalBase = loadSessionEntryReadOnly(base);
    for (const content of ["First shared-ID turn", "Second shared-ID turn"]) {
      await expect(
        persistSessionTranscriptTurn(base, {
          messages: [{ message: { role: "user", content } }],
          updateMode: "none",
        }),
      ).resolves.toMatchObject({
        messages: [{ appended: true }],
        sessionEntry: { sessionId, lifecycleRevision: "run" },
      });
    }
    expect(loadSessionEntryReadOnly(base)).toEqual(originalBase);
    expect(
      loadTranscriptEventsSync(run).filter((event) => isRecord(event) && event.type === "message"),
    ).toHaveLength(2);
  });

  it("selects current targets without main-thread stats across registry reassignment", async () => {
    const storePath = `${fixture.storePath()}.custom.json`;
    const databasePath = `${fixture.storePath()}.custom.sqlite`;
    openOpenClawAgentDatabase({ agentId: "main", path: databasePath });
    const select = (agentId = "main") =>
      withSessionStoreTarget(
        {
          agentId,
          storePath,
          env: process.env,
          candidates: captureSessionStoreReadCandidates(storePath),
        },
        async (target, owner) => {
          owner.assertCurrent();
          return target;
        },
      );
    const selected = await select();
    expect(selected.database.path).toBe(databasePath);
    const stat = vi.spyOn(fs, "statSync");
    syncBuiltinESMExports();
    try {
      expect(await select()).toEqual(selected);
      expect(stat.mock.calls.filter(([pathname]) => pathname === databasePath)).toHaveLength(0);
    } finally {
      stat.mockRestore();
      syncBuiltinESMExports();
    }
    expect((await select("other")).database.path).toBe(
      `${fixture.storePath()}.custom.other.sqlite`,
    );
    expect(await select()).toEqual(selected);

    unregisterOpenClawAgentDatabase({ agentId: "main", path: databasePath });
    registerOpenClawAgentDatabase({ agentId: "other", path: databasePath });
    const reassigned = await select();
    expect(reassigned.database.path).toBe(`${fixture.storePath()}.custom.main.sqlite`);
  });

  it("observes fixed-store visibility after its database owner closes", async () => {
    const storePath = `${fixture.storePath()}.shared.sqlite`;
    replaceSessionEntrySync(
      { agentId: "main", storePath, sessionKey: "agent:main:global" },
      { sessionId, updatedAt: 1 },
    );
    await closeOpenClawAgentDatabasesAsync();
    const select = inventoryReader({ agents, session: { store: storePath } }, ["other"]);
    const selected = await select();
    expect(selected).toEqual({ available: true, targets: [] });
    expect(await select()).toEqual(selected);

    replaceSessionEntrySync(
      { agentId: "other", storePath, sessionKey: "agent:other:global" },
      { sessionId: "other-window", updatedAt: 2 },
    );
    await closeOpenClawAgentDatabasesAsync();
    expect(await select()).toEqual({
      available: true,
      targets: [{ agentId: "other", storePath }],
    });
  });

  it("preserves per-agent inventory across ordinary session writes", async () => {
    const storePath = fixture.storePath();
    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: path.resolve(fixture.sessionsDir(), "../../.."),
    };
    const session = { agentId: "main", storePath, sessionKey: "agent:main:global", env };
    replaceSessionEntrySync(session, { sessionId, updatedAt: 1 });
    const select = inventoryReader({ agents: { entries: { main: {} } } }, ["main"], env);
    const expected = { available: true, targets: [{ agentId: "main", storePath }] };
    expect(await select()).toEqual(expected);

    replaceSessionEntrySync(session, { sessionId, updatedAt: 2 });
    expect(await select()).toEqual(expected);
  });

  it("refreshes family inventory after writing an already registered sibling", async () => {
    const storePath = `${fixture.storePath()}.family.json`;
    const request = prepareSessionStoreTargetInventory({ agents, session: { store: storePath } }, [
      "other",
    ]);
    const siblingPath = `${fixture.storePath()}.family.other.sqlite`;
    openOpenClawAgentDatabase({ agentId: "other", path: siblingPath });
    const select = () =>
      prepareSessionStoreTargetInventoryRead(request).withRead(
        async (inventory) => inventory.agents[0]?.result,
      );
    expect(await select()).toEqual({ available: true, targets: [] });
    const registry = readOpenClawAgentDatabaseRegistryToken();

    replaceSessionEntrySync(
      { agentId: "other", storePath: siblingPath, sessionKey: "agent:other:global" },
      { sessionId: "other-window", updatedAt: 1 },
    );
    expect(readOpenClawAgentDatabaseRegistryToken()).toBe(registry);
    expect(await select()).toEqual({
      available: true,
      targets: [{ agentId: "other", storePath }],
    });
  });

  function pauseTargetSelection() {
    const selected = createDeferred();
    const resume = createDeferred();
    const resolve = transcriptTargets.resolveSessionTranscriptRuntimeTarget;
    vi.spyOn(transcriptTargets, "resolveSessionTranscriptRuntimeTarget").mockImplementationOnce(
      async (...args) => {
        const target = await resolve(...args);
        selected.resolve();
        await resume.promise;
        return target;
      },
    );
    return { selected: selected.promise, resume: resume.resolve };
  }

  it.each(["same owner", "state retirement"] as const)(
    "keeps post-selection first registration bound to its %s",
    async (change) => {
      const target = { ...scope(), storePath: `${fixture.storePath()}.custom.json` };
      const databaseOptions = toDatabaseOptions(resolveSqliteScope(target));
      const shared = openOpenClawStateDatabase();
      const run = sessionStoreLane.pool.run.bind(sessionStoreLane.pool);
      const selected = createDeferred();
      const resume = createDeferred();
      let reads = 0;
      vi.spyOn(sessionStoreLane.pool, "run").mockImplementation(async (...args) => {
        const reply = await run(...args);
        if (
          reply.ok &&
          typeof reply.value !== "boolean" &&
          !Array.isArray(reply.value) &&
          reply.value.kind === "session-runtime-target"
        ) {
          reads++;
          openOpenClawAgentDatabase({
            ...databaseOptions,
            agentId: "main",
          });
          if (change === "state retirement") {
            selected.resolve();
            await resume.promise;
          }
        }
        return reply;
      });
      const pending = transcriptTargets.resolveSessionTranscriptRuntimeTarget(target);
      if (change === "same owner") {
        await expect(pending).resolves.toMatchObject(target);
      } else {
        try {
          await awaitGateBeforeSettlement(
            selected.promise,
            pending,
            "Transcript target read settled before its first registration",
          );
          await closeOpenClawStateDatabaseByPathAsync(shared.path);
          openOpenClawStateDatabase();
        } finally {
          resume.resolve();
        }
        await expect(pending).rejects.toMatchObject({
          code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED",
        });
      }
      expect(reads).toBe(1);
    },
  );

  it.each([
    { stored: "unknown", requested: "agent:main:unknown", mainKey: undefined },
    { stored: "agent:main:main", requested: "agent:main:main", mainKey: "custom" },
  ])(
    "preserves the physical row $stored when writing $requested",
    async ({ stored, requested, mainKey }) => {
      setRuntimeConfigSnapshot(mainKey ? { session: { mainKey } } : {});
      replaceSessionEntrySync(scope(stored), { sessionId, updatedAt: 1 });
      if (mainKey) {
        setCanonicalSqliteSessionMainKey(database(), mainKey);
      }
      await expect(
        persistSessionTranscriptTurn(scope(requested), {
          ...(mainKey ? { config: { session: { mainKey } } } : {}),
          expectedSessionId: sessionId,
          messages: [{ message }],
          updateMode: "none",
        }),
      ).resolves.toMatchObject({ messages: [{ appended: true }] });
      expect(keys()).toEqual([{ session_key: stored }]);
      expect(loadTranscriptEventsSync(scope(stored))).toContainEqual(
        expect.objectContaining({ type: "message", message }),
      );
      if (!mainKey) {
        expect(loadSessionEntryReadOnly(scope(stored))?.sessionId).toBe(sessionId);
        expect(loadSessionEntryReadOnly(scope(requested))).toBeUndefined();
      }
    },
  );

  it.each(["entry", "retained window"])(
    "refuses a competing qualified %s before appending through the selected SID",
    async (kind) => {
      replaceSessionEntrySync(scope(), { sessionId, updatedAt: 1 });
      replaceSessionEntrySync(scope("agent:main:global"), {
        sessionId: "competing-window",
        updatedAt: 1,
      });
      if (kind === "retained window") {
        database()
          .db.prepare("UPDATE session_nodes SET entry_json = '{}' WHERE session_key = ?")
          .run("agent:main:global");
        database()
          .db.prepare("UPDATE session_nodes SET entry_valid = -1 WHERE session_key = ?")
          .run("agent:main:global");
      }
      expect(loadSessionEntryReadOnly(scope())?.sessionId).toBe(sessionId);
      await expect(persist("agent:main:global")).rejects.toMatchObject({
        code: "SESSION_CANONICAL_KEY_MIGRATION_REQUIRED",
      });
      expect(loadTranscriptEventsSync(scope())).toEqual([]);
      expect(keys()).toEqual([{ session_key: "agent:main:global" }, { session_key: "global" }]);
    },
  );

  it.each<{
    change: "revision" | "delete" | "appears" | "disappears";
    revision?: string;
    expected?: string;
  }>([
    { change: "revision", revision: "original" },
    { change: "revision" },
    { change: "revision", revision: "original", expected: "successor" },
    { change: "delete" },
    { change: "appears" },
    { change: "disappears" },
  ])(
    "rejects a changed $change precondition (revision=$revision, fence=$expected)",
    async ({ change, revision, expected }) => {
      const entry = { sessionId, updatedAt: 1, lifecycleRevision: revision };
      if (change !== "appears") {
        replaceSessionEntrySync(scope(), entry);
      }
      const creation = change === "appears" || change === "disappears";
      const selection = pauseTargetSelection();
      const pending = persistSessionTranscriptTurn(
        scope(creation ? "global" : "agent:main:global"),
        {
          ...(change === "delete" ? {} : { expectedSessionId: sessionId }),
          ...(creation ? { initialSessionEntry: entry } : {}),
          expectedLifecycleRevision: expected,
          messages: [{ message }],
          updateMode: "none",
        },
      );
      try {
        await awaitGateBeforeSettlement(
          selection.selected,
          pending,
          "Transcript turn settled before selecting its target",
        );
        if (change === "revision") {
          replaceSessionEntrySync(scope(), {
            sessionId,
            updatedAt: 2,
            lifecycleRevision: "successor",
          });
        } else if (change === "appears") {
          replaceSessionEntrySync(scope(), entry);
        } else {
          retainWindowOnly();
        }
      } finally {
        selection.resume();
      }
      await expect(pending).resolves.toMatchObject({
        rejectedReason: "session-rebound",
        messages: [],
      });
      if (change === "revision") {
        expect(loadSessionEntryReadOnly(scope())?.lifecycleRevision).toBe("successor");
      } else if (change === "delete") {
        expect(loadSessionEntryReadOnly(scope())).toBeUndefined();
      }
      expect(loadTranscriptEventsSync(scope())).toEqual([]);
    },
  );

  it("does not retarget the selected spelling even when SID and revision survive a move", async () => {
    const entry = { sessionId, updatedAt: 1, lifecycleRevision: "unchanged" };
    replaceSessionEntrySync(scope(), entry);
    const selection = pauseTargetSelection();
    const outcome = persist("agent:main:global").then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    try {
      await awaitGateBeforeSettlement(
        selection.selected,
        outcome,
        "Transcript turn settled before selecting its target",
      );
      await applySessionEntryCanonicalReplacements({
        agentId: "main",
        storePath: fixture.storePath(),
        sessionKeys: ["global", "agent:main:global"],
        skipMaintenance: true,
        update: () => ({
          result: undefined,
          replacements: [
            { sessionKey: "agent:main:global", previousSessionKeys: ["global"], entry },
          ],
        }),
      });
    } finally {
      selection.resume();
      await outcome;
    }
    expect(await outcome).toMatchObject({
      error: { code: "SESSION_CANONICAL_KEY_MIGRATION_REQUIRED" },
    });
    expect(keys()).toEqual([{ session_key: "agent:main:global" }]);
    expect(loadTranscriptEventsSync(scope("agent:main:global"))).toEqual([]);
  });
});
