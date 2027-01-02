import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { persistSubagentSessionTiming } from "../agents/subagents/registry/subagent-registry-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { buildSubagentRunReadIndexFromRuns } from "../agents/subagents/registry/subagent-registry-queries.js";
import {
  persistRegistryFixture,
  saveSubagentRegistryToSqlite,
} from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { canonicalSubagentRunFixtures } from "../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import type { SubagentRunFixture } from "../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import {
  addSubagentRunForTests,
  resetSubagentRegistryForTests,
  seedSubagentRunForReadTest,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { resolveSubagentSessionCompletion } from "../agents/subagents/registry/subagent-session-reconciliation.js";
import type { OpenClawConfig } from "../config/config.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  resolveSessionStorePathCore,
  type InternalSessionEntry as SessionEntry,
} from "../config/sessions.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { resetAgentEventsForTest } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { withStateDirEnv as withRawStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withEnvAsync } from "../test-utils/env.js";
import { listSessionFixture } from "./session-list.test-support.js";
import { createResidentSessionRowReader } from "./session-row-projection.test-support.js";
import {
  sessionEntryChildOwnersChanged,
  shouldPropagateChildActivity,
} from "./session-utils-core.js";
import { registerSubagentSessionStatusTests } from "./session-utils.subagent-status.test-harness.js";
import { useSessionStoreFixture } from "./session-utils.test-support.js";
const rowReader = createResidentSessionRowReader();
async function withRegistry<T>(fn: () => Promise<T>, resetRuntimeConfig = false) {
  return withRawStateDirEnv("openclaw-session-subagent-", () =>
    withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
      try {
        return await fn();
      } finally {
        await rowReader.dispose();
        if (resetRuntimeConfig) {
          resetConfigRuntimeState();
        }
        await closeOpenClawStateDatabaseAsync();
      }
    }),
  );
}
const fixtureStorePath = useSessionStoreFixture("openclaw-session-subagent-list-");

function childEntry(
  sessionId: string,
  updatedAt: number,
  overrides: Partial<SessionEntry> = {},
): SessionEntry {
  return { sessionId, updatedAt, spawnedBy: "agent:main:main", ...overrides };
}

function runFixture(
  runId: string,
  childSessionKey: string,
  createdAt: number,
  startedAt: number,
  overrides: Partial<SubagentRunFixture> = {},
): SubagentRunFixture {
  return {
    runId,
    childSessionKey,
    requesterSessionKey: "agent:main:main",
    createdAt,
    startedAt,
    requesterDisplayKey: "tree",
    task: "synthetic task",
    cleanup: "keep",
    ...overrides,
  };
}
function registerRun(...args: Parameters<typeof runFixture>) {
  return addSubagentRunForTests({
    controllerSessionKey: "agent:main:main",
    ...runFixture(...args),
  });
}

describe("session list subagent metadata", () => {
  afterEach(async () => {
    resetAgentEventsForTest({ preserveListeners: true });
    await closeOpenClawStateDatabaseAsync();
    await resetSubagentRegistryForTests({ persist: false });
    resetConfigRuntimeState();
  });
  beforeEach(async () => {
    resetAgentEventsForTest({ preserveListeners: true });
    await resetSubagentRegistryForTests({ persist: false });
    setRuntimeConfigSnapshot(cfg, cfg);
  });

  const cfg: OpenClawConfig = { session: { mainKey: "main" }, agents: { entries: { main: {} } } };

  function listSubagentSessions(
    store: Record<string, SessionEntry>,
    opts: Parameters<typeof listSessionFixture>[0]["opts"] = {},
  ) {
    return listSessionFixture({ cfg, storePath: fixtureStorePath(), store, opts });
  }

  test("keeps exact rows equivalent through descendant retention, moves, generations, and deletion", () =>
    withRegistry(async () => {
      const now = Date.now();
      setRuntimeConfigSnapshot(cfg, cfg);
      const key = (name: string) => `agent:main:subagent:${name}`;
      const root = key("root");
      const movedRoot = key("moved-root");
      const navigation = key("navigation");
      const child = key("child");
      const grandchild = key("grandchild");
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      for (const sessionKey of [root, movedRoot, navigation, child, grandchild]) {
        const links = sessionKey === child ? { spawnedBy: root, parentSessionKey: navigation } : {};
        await replaceSessionEntry(
          { storePath, sessionKey },
          { sessionId: sessionKey.split(":").at(-1)!, updatedAt: now, ...links },
        );
      }
      const makeRun = (runId: string, childSessionKey: string, requesterSessionKey: string) =>
        runFixture(runId, childSessionKey, now - 10_000, now - 9_000, { requesterSessionKey });
      const records: SubagentRunFixture[] = [
        {
          ...makeRun("child", child, key("other")),
          controllerSessionKey: root,
          endedAt: now - 3 * 60 * 60_000,
        },
        { ...makeRun("grandchild", grandchild, child), generation: 1 },
        makeRun("collision", key("old-collision"), root),
        {
          ...makeRun(" collision ", key("new-collision"), key("other")),
          createdAt: now - 5_000,
        },
        {
          ...makeRun("deleted-collector", key("deleted"), key("other")),
          controllerSessionKey: root,
          collect: true,
          groupId: "group",
          swarmRequesterSessionKey: root,
          requesterAgentId: "main",
          collectorCompletion: { status: "done" },
          endedAt: now - 1_000,
        },
      ];
      const runs = canonicalSubagentRunFixtures(new Map(records.map((run) => [run.runId, run])));
      saveSubagentRegistryToSqlite(runs);
      const read = async (sessionKey: string, at = now) =>
        expectDefined(await rowReader.row(sessionKey, { now: at }), "resident row");
      expect((await read(root)).childSessions).toBeUndefined();
      expect((await read(navigation)).childSessions).toEqual([child]);
      expect((await read(child)).hasActiveSubagentRun).toBe(true);
      expect((await read(root)).swarm?.groups).toMatchObject([{ groupId: "group", done: 1 }]);

      const childRun = expectDefined(runs.get("child"), "child run");
      const moved = { ...childRun, controllerSessionKey: movedRoot };
      subagentRuns.set(moved.runId, moved);
      subagentRuns.commitOwnership(moved);
      expect((await read(root)).childSessions).toBeUndefined();
      expect((await read(movedRoot)).childSessions).toBeUndefined();
      expect((await read(navigation)).childSessions).toEqual([child]);

      const replacement = {
        ...expectDefined(runs.get("grandchild"), "grandchild run"),
        runId: "replacement",
        generation: 2,
        requesterSessionKey: key("unrelated"),
      };
      persistRegistryFixture(new Map([[replacement.runId, replacement]]), [replacement.runId]);
      expect((await read(child)).hasActiveSubagentRun).toBe(false);
      expect((await read(movedRoot)).childSessions).toBeUndefined();
      expect((await read(navigation)).childSessions).toEqual([child]);

      const recent = { ...moved, execution: { ...moved.execution, endedAt: now - 29 * 60_000 } };
      subagentRuns.set(recent.runId, recent);
      subagentRuns.commitOwnership(recent);
      expect((await read(movedRoot)).childSessions).toBeUndefined();
      expect((await read(movedRoot, now + 2 * 60_000)).childSessions).toBeUndefined();
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath,
        archiveTranscript: false,
        target: { canonicalKey: child, storeKeys: [child] },
      });
      expect((await read(movedRoot)).childSessions).toBeUndefined();
      expect((await read(navigation)).childSessions).toBeUndefined();
    }, true));

  const pausedChildRun = (
    childSessionKey: string,
    requesterSessionKey: string,
    now: number,
    overrides: Partial<SubagentRunFixture> = {},
  ) =>
    runFixture("paused-run", childSessionKey, now - 10_000, now - 9_000, {
      requesterSessionKey,
      controllerSessionKey: requesterSessionKey,
      expectsCompletionMessage: true,
      pauseReason: "sessions_yield",
      endedAt: now - 1_000,
      outcome: { status: "ok" },
      ...overrides,
    });

  test("projects work under a moved chat when only its destination is on the page", async () => {
    const now = Date.now(),
      origin = "agent:main:dashboard:original",
      dest = "agent:main:dashboard:destination",
      chat = "agent:main:dashboard:chat",
      worker = "agent:main:subagent:task";
    await addSubagentRunForTests(
      pausedChildRun(worker, chat, now, { endedAt: undefined, outcome: undefined }),
    );
    const store = {
      [dest]: { sessionId: "destination", updatedAt: now },
      [origin]: { sessionId: "original", updatedAt: now - 1 },
      [chat]: {
        sessionId: "chat",
        updatedAt: now - 2,
        parentSessionKey: origin,
        $sidebarParentKey: dest,
      },
      [worker]: childEntry("task", now - 3, { spawnedBy: chat }),
    };
    const all = await listSubagentSessions(store);
    expect(all.sessions.find((row) => row.key === chat)?.hasActiveSubagentRun).toBe(true);
    expect(all.sessions.find((row) => row.key === origin)?.hasActiveSubagentRun).not.toBe(true);
    const page = await listSubagentSessions(store, {
      limit: 1,
      source: "sidebar",
      rowMode: "sidebar",
      excludeSubagents: true,
    });
    expect(page.sessions.map((row) => row.key)).toEqual([dest]);
    expect(page.sessions[0]?.sidebarMoves?.added).toEqual([chat]);
    expect(page.sessions[0]?.hasActiveSubagentRun).toBe(true);
    const middle = "agent:main:dashboard:middle";
    const deep = await listSubagentSessions(
      {
        ...store,
        [chat]: { ...store[chat], $sidebarParentKey: middle },
        [middle]: { sessionId: "middle", updatedAt: now - 4, $sidebarParentKey: dest },
      },
      { limit: 1, source: "sidebar", rowMode: "sidebar", excludeSubagents: true },
    );
    expect(deep.sessions.map((row) => row.key)).toEqual([dest]);
    expect(deep.sessions[0]?.sidebarMoves?.added).toEqual([middle]);
    expect(deep.sessions[0]?.hasActiveSubagentRun).toBe(true);
    const mixed = await listSubagentSessions(
      {
        ...store,
        [chat]: { ...store[chat], $sidebarParentKey: middle },
        [middle]: { sessionId: "middle", updatedAt: now - 4, parentSessionKey: dest },
      },
      { limit: 1, source: "sidebar", rowMode: "sidebar", excludeSubagents: true },
    );
    expect(mixed.sessions.map((row) => row.key)).toEqual([dest]);
    expect(mixed.sessions[0]?.childSessions).toContain(middle);
    expect(mixed.sessions[0]?.hasActiveSubagentRun).toBe(true);
  });

  test("keeps the parent of a paused child working on the resident row path", () =>
    withRegistry(async () => {
      const now = Date.now();
      setRuntimeConfigSnapshot(cfg, cfg);
      const parentKey = "agent:main:yield-parent";
      const childKey = "agent:main:subagent:yield-child";
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      await replaceSessionEntry(
        { storePath, sessionKey: parentKey },
        { sessionId: "p", updatedAt: now },
      );
      await replaceSessionEntry(
        { storePath, sessionKey: childKey },
        { sessionId: "c", updatedAt: now, spawnedBy: parentKey },
      );
      const run = pausedChildRun(childKey, parentKey, now);
      saveSubagentRegistryToSqlite(canonicalSubagentRunFixtures(new Map([[run.runId, run]])));
      const read = async (sessionKey: string) =>
        expectDefined(await rowReader.row(sessionKey, { now }), "resident row");
      expect(await read(childKey)).toMatchObject({
        subagentRunState: "paused",
        hasActiveSubagentRun: false,
      });
      expect(await read(parentKey)).toMatchObject({
        childSessions: [childKey],
        hasActiveSubagentRun: true,
      });
    }, true));

  test.each([
    { name: "paused", overrides: {}, parentActive: true },
    { name: "woken", overrides: { endedAt: undefined, outcome: undefined }, parentActive: true },
    { name: "killed", overrides: { endedReason: "subagent-killed" }, parentActive: false },
    { name: "failed", overrides: { outcome: { status: "error" } }, parentActive: false },
    { name: "timed out", overrides: { outcome: { status: "timeout" } }, parentActive: false },
  ] satisfies { name: string; overrides: Partial<SubagentRunFixture>; parentActive: boolean }[])(
    "rolls a $name yielded child up to its parent",
    async ({ overrides, parentActive }) => {
      const now = Date.now();
      const parentKey = "agent:main:yield-parent";
      const childKey = "agent:main:subagent:yield-child";
      await addSubagentRunForTests(pausedChildRun(childKey, parentKey, now, overrides));
      const { sessions } = await listSubagentSessions({
        [parentKey]: { sessionId: "p", updatedAt: now },
        [childKey]: childEntry("c", now, { spawnedBy: parentKey }),
      });
      const parent = sessions.find((row) => row.key === parentKey);
      expect(parent?.childSessions).toEqual([childKey]);
      expect(parent?.hasActiveSubagentRun === true).toBe(parentActive);
    },
  );

  registerSubagentSessionStatusTests(listSubagentSessions);

  test("keeps collector display separate from stored and recovered worker outcomes", () =>
    withRegistry(async () => {
      const now = Date.now();
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      for (const status of ["failed", "done"] as const) {
        const childSessionKey = `agent:main:subagent:collector-${status}`;
        const target = { storePath, sessionKey: childSessionKey };
        const run = runFixture(`collector-${status}`, childSessionKey, now - 3_000, now - 2_000, {
          taskRunId: `public-collector-${status}`,
          swarmRunId: `public-collector-${status}`,
          endedAt: now - 1_000,
          outcome: { status: "ok" },
          collect: true,
          collectorCompletion: { status },
        });
        const runs = canonicalSubagentRunFixtures(new Map([[run.runId, run]]));
        saveSubagentRegistryToSqlite(runs);
        for (const retained of [false, true]) {
          await replaceSessionEntry(
            target,
            childEntry(`session-${status}`, now, {
              status: retained ? "done" : undefined,
              lifecycleRunId: retained ? undefined : run.runId,
              lastRunId: retained ? run.swarmRunId : undefined,
              startedAt: now - 2_000,
              endedAt: retained ? now - 1_000 : undefined,
            }),
          );
          if (!retained) {
            await persistSubagentSessionTiming(expectDefined(runs.get(run.runId), "collector"));
          }
          expect.soft(loadSessionEntry(target)?.status).toBe("done");
          expect
            .soft(
              await resolveSubagentSessionCompletion({
                runId: run.runId,
                childSessionKey,
                cfg,
                fallbackEndedAt: now,
              }),
            )
            .toMatchObject({ outcome: { status: "ok" } });
          expect.soft((await rowReader.row(childSessionKey, { now }))?.status).toBe(status);
        }
        await replaceSessionEntry(
          target,
          childEntry(`session-${status}`, now + 2, {
            lastRunId: "later-follow-up",
            status: "done",
            startedAt: now + 1,
            endedAt: now + 2,
          }),
        );
        expect((await rowReader.row(childSessionKey, { now: now + 2 }))?.status).toBe("done");
        const original = expectDefined(runs.get(run.runId), "original collector");
        const followup = {
          ...original,
          runId: "later-follow-up",
          taskRunId: "later-follow-up",
          generation: (original.generation ?? 0) + 1,
          createdAt: now + 1,
          execution: { ...original.execution, startedAt: now + 1, endedAt: now + 2 },
        };
        runs.set(followup.runId, followup);
        persistRegistryFixture(runs, [followup.runId]);
        expect((await rowReader.row(childSessionKey, { now: now + 2 }))?.status).toBe("done");
      }
    }, true));

  test("uses the newest child-session row for stale/current replacement pairs", async () => {
    const now = Date.now();
    const childSessionKey = "agent:main:subagent:stale-current";
    const store = { [childSessionKey]: childEntry("sess-stale-current", now) };

    await registerRun("run-stale-active", childSessionKey, now - 5_000, now - 4_500);
    await registerRun("run-current-ended", childSessionKey, now - 1_000, now - 900, {
      endedAt: now - 200,
      outcome: { status: "ok" },
    });

    const result = await listSubagentSessions(store);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      key: childSessionKey,
      status: "done",
      startedAt: now - 900,
      endedAt: now - 200,
    });
  });

  test.each([
    ["Gateway stopped", "subagent-error", "interrupted"],
    ["Gateway stopped", "subagent-killed", "killed"],
    ["Model unavailable", "subagent-error", "failed"],
  ] as const)(
    "lists a helper that ended with %j (%s) as %s",
    async (error, endedReason, status) => {
      const now = Date.now();
      const childSessionKey = "agent:main:subagent:shutdown";
      await registerRun("run-shutdown", childSessionKey, now - 5_000, now - 4_000, {
        endedAt: now - 1_000,
        endedReason,
        outcome: { status: "error", error },
      });
      const { sessions } = await listSubagentSessions({
        [childSessionKey]: childEntry("sess-shutdown", now),
      });
      expect(sessions).toMatchObject([{ key: childSessionKey, status }]);
    },
  );

  test("keeps follow-up status and timing instead of the failed spawn run", async () => {
    const now = Date.now();
    const childSessionKey = "agent:main:subagent:follow-up";
    await registerRun("run-spawn", childSessionKey, now - 60_000, now - 59_000, {
      endedAt: now - 55_787,
      outcome: { status: "error" },
    });
    const list = (entry: Partial<SessionEntry>) =>
      listSubagentSessions({
        [childSessionKey]: childEntry("sess-follow-up", now, entry),
      }).then((result) => result.sessions.find((session) => session.key === childSessionKey));

    const beforeFollowUp = await list({ startedAt: now - 59_000 });
    expect([beforeFollowUp?.status, beforeFollowUp?.endedAt, beforeFollowUp?.runtimeMs]).toEqual([
      "failed",
      now - 55_787,
      3_213,
    ]);

    for (const fields of [
      { endedAt: undefined, runtimeMs: undefined },
      { endedAt: now - 1_000, runtimeMs: 29_000 },
      { endedAt: now - 1_000, runtimeMs: 29_000, status: "done" as const },
    ]) {
      const row = await list({ startedAt: now - 30_000, ...fields });
      expect([row?.status, row?.startedAt, row?.endedAt, row?.runtimeMs]).toEqual([
        fields.status,
        now - 30_000,
        fields.endedAt,
        fields.runtimeMs,
      ]);
    }
  });

  test("prefers persisted terminal session state when only stale active subagent snapshots remain", async () => {
    await withRegistry(async () => {
      const now = Date.now();
      const childSessionKey = "agent:main:subagent:disk-live";
      const records = [
        runFixture("run-complete", childSessionKey, now - 2_000, now - 1_900, {
          endedAt: now - 1_800,
          outcome: { status: "ok" },
        }),
        runFixture("run-live", childSessionKey, now - 10_000, now - 9_000),
      ];
      saveSubagentRegistryToSqlite(
        canonicalSubagentRunFixtures(new Map(records.map((run) => [run.runId, run]))),
      );
      const result = await listSubagentSessions({
        [childSessionKey]: childEntry("sess-disk-live", now, {
          status: "done",
          endedAt: now - 1_800,
          runtimeMs: 100,
        }),
      });
      expect(result.sessions.find((session) => session.key === childSessionKey)).toMatchObject({
        status: "done",
        subagentRunState: "historical",
        hasActiveSubagentRun: false,
        startedAt: now - 9_000,
        endedAt: now - 1_800,
        runtimeMs: 100,
      });
    });
  });

  test("compares effective store-only child owners at one clock on entry replacement", () => {
    const now = Date.UTC(2026, 0, 1);
    const boundary = now - 60 * 60_000;
    const key = "agent:main:acp:child";
    const stale = childEntry("child", boundary - 1);
    const eligible = { ...stale, updatedAt: boundary };
    const runs = buildSubagentRunReadIndexFromRuns({ runs: new Map(), now });
    const read = vi.fn((clock: number) => runs.atTime(clock));
    const changed = (before: SessionEntry, after: SessionEntry, rowKey = key) =>
      sessionEntryChildOwnersChanged(rowKey, before, after, now, read);

    expect(changed(stale, eligible)).toBe(true);
    expect(read.mock.calls).toEqual([[now]]);
    expect(changed(eligible, stale)).toBe(true);
    expect(sessionEntryChildOwnersChanged(key, stale, eligible, now, () => undefined)).toBe(true);
    expect(
      sessionEntryChildOwnersChanged(
        key,
        eligible,
        { ...eligible, updatedAt: now },
        now,
        () => undefined,
      ),
    ).toBe(false);
    expect(changed(eligible, { ...eligible, updatedAt: now })).toBe(false);
    expect(changed(stale, { ...stale, updatedAt: boundary - 2 })).toBe(false);
    const ended = { ...stale, status: "done" as const, endedAt: stale.updatedAt };
    expect(changed(ended, { ...ended, updatedAt: now })).toBe(false);

    read.mockClear();
    expect(changed(stale, eligible, "agent:main:subagent:child")).toBe(false);
    const root = { sessionId: "root", updatedAt: boundary - 1 };
    expect(changed(root, { ...root, updatedAt: now }, "agent:main:main")).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  test("both recent and expired retained runs take precedence over store-only timestamps", () => {
    const now = Date.UTC(2026, 0, 1);
    const old = now - 2 * 60 * 60_000;
    const before = childEntry("child", old);
    const after = { ...before, updatedAt: now };
    const key = "agent:main:acp:child";
    for (const endedAt of [now - 1, old]) {
      const run = runFixture("retained", key, old - 2, old - 1, { endedAt });
      const runs = buildSubagentRunReadIndexFromRuns({
        runs: canonicalSubagentRunFixtures(new Map([[run.runId, run]])),
        now,
      });
      const changed = (a: SessionEntry, b: SessionEntry) =>
        sessionEntryChildOwnersChanged(key, a, b, now, (at) => runs.atTime(at));
      expect(changed(before, after)).toBe(false);
      expect(changed(after, { ...after, spawnedBy: "agent:main:other" })).toBe(endedAt !== old);
    }
  });

  test("propagates moved chat activity to the displayed parent and a live controller, not a displaced origin", () => {
    const key = "agent:main:dashboard:moved",
      origin = "agent:main:dashboard:origin",
      parent = "agent:main:dashboard:parent";
    const now = Date.now();
    const childSessionIdentity = { sessionId: "moved", lifecycleRevision: "moved-life" };
    const entry = {
      ...childSessionIdentity,
      updatedAt: now,
      parentSessionKey: origin,
      $sidebarParentKey: parent,
    };
    expect(shouldPropagateChildActivity(key, entry, parent)).toBe(true);
    expect(shouldPropagateChildActivity(key, entry, origin)).toBe(false);
    const runId = "controlled-move";
    seedSubagentRunForReadTest({
      runId,
      childSessionKey: key,
      controllerSessionKey: origin,
      childSessionIdentity,
      createdAt: now,
      startedAt: now,
    });
    const claim = expectDefined(
      claimAgentRunContext(runId, { sessionKey: key }, { trackOwner: true, ownsContext: true }),
      "controller claim",
    );
    try {
      expect(shouldPropagateChildActivity(key, entry, origin)).toBe(true);
    } finally {
      releaseAgentRunContext(runId, claim);
    }
    expect(shouldPropagateChildActivity(key, entry, origin)).toBe(false);
  });

  test("compares explicit and spawner-only lineage under the current controller", () => {
    const key = "agent:main:subagent:controlled";
    const now = Date.UTC(2026, 0, 1);
    const childSessionIdentity = { sessionId: "controlled", lifecycleRevision: "child-life" };
    const spawner = childEntry(childSessionIdentity.sessionId, now, childSessionIdentity);
    const explicit = { ...spawner, parentSessionKey: spawner.spawnedBy };
    const runId = "controlled-run";
    seedSubagentRunForReadTest({
      runId,
      childSessionKey: key,
      controllerSessionKey: "agent:main:controller",
      childSessionIdentity,
      createdAt: now,
      startedAt: now,
    });
    const claim = expectDefined(
      claimAgentRunContext(runId, { sessionKey: key }, { trackOwner: true, ownsContext: true }),
      "synthetic controller claim",
    );
    const runs = buildSubagentRunReadIndexFromRuns({ runs: subagentRuns, now });
    const changed = () =>
      sessionEntryChildOwnersChanged(key, spawner, explicit, now, (at) => runs.atTime(at));
    try {
      expect(changed()).toBe(true);
    } finally {
      releaseAgentRunContext(runId, claim);
    }
    expect(changed()).toBe(false);
  });

  test("does not reattach stale terminal store-only child links", async () => {
    const now = Date.now();
    const staleAt = now - 2 * 60 * 60_000;
    const store: Record<string, SessionEntry> = {
      "agent:main:main": { sessionId: "sess-main", updatedAt: now },
      "agent:claude:acp:done-child": childEntry("sess-done-child", staleAt, {
        status: "done",
        endedAt: staleAt,
      }),
    };

    const all = await listSubagentSessions(store);
    const main = all.sessions.find((session) => session.key === "agent:main:main");
    expect(main?.childSessions).toBeUndefined();

    const filtered = await listSubagentSessions(store, { spawnedBy: "agent:main:main" });
    expect(filtered.sessions.map((session) => session.key)).toStrictEqual([]);
  });

  test("omits deleted child sessions while retaining collector runs", async () => {
    const now = Date.now();
    const parentKey = "agent:main:parent";
    const childKey = "agent:main:subagent:deleted";
    const store: Record<string, SessionEntry> = {
      [parentKey]: { sessionId: "parent", updatedAt: now },
      [childKey]: { sessionId: "child", updatedAt: now - 1 },
    };
    await addSubagentRunForTests(
      runFixture("retained-child", childKey, now - 5_000, now - 4_000, {
        requesterSessionKey: parentKey,
        cleanup: "delete",
        collect: true,
        endedAt: now - 1_000,
        outcome: { status: "ok" },
        cleanupCompletedAt: now - 500,
      }),
    );
    const list = (spawnedBy?: string) => listSubagentSessions(store, { spawnedBy });
    expect((await list(parentKey)).sessions).toEqual([]);
    store[childKey]!.spawnedBy = parentKey;
    const before = await list();
    expect(before.sessions.find((row) => row.key === parentKey)?.childSessions).toEqual([childKey]);
    expect((await list(parentKey)).sessions.map((row) => row.key)).toEqual([childKey]);

    delete store[childKey];
    const after = await list();
    expect((await list(parentKey)).sessions).toEqual([]);
    expect(after.sessions.find((row) => row.key === parentKey)?.childSessions).toBeUndefined();
  });
});
