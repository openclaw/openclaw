// Subagent list tests cover active/recent formatting, usage summaries, and
// stale-run filtering for the user-visible subagent status command.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../../config/sessions/session-actor-memory-owner.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import {
  buildSubagentListForTests as buildSubagentList,
  expectedSharedCwdPath,
} from "./subagent-list.test-support.js";
import {
  addSubagentRunForTests,
  resetSubagentRegistryForTests,
} from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

let testWorkspaceDir = os.tmpdir();

beforeAll(async () => {
  testWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-subagent-list-"));
});

afterAll(async () => {
  await cleanupSessionStateForTest({ stateDir: testWorkspaceDir });
  await fs.rm(testWorkspaceDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
});

beforeEach(async () => {
  await resetSubagentRegistryForTests();
  setRuntimeConfigSnapshot({});
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

describe("buildSubagentList", () => {
  it("enriches unbound mixed children from memory and recorded durable owners", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const authority = { assertCurrent() {}, authorize() {} };
      const owners = ["main", "research"].map((agentId) =>
        memorySessionActorOwners.get({
          agentId,
          path: resolveIncognitoOpenClawAgentSqlitePath({ agentId, env: state.env }),
        }),
      );
      const now = Date.now();
      const runs: SubagentRunRecord[] = [];
      try {
        for (const owner of owners) {
          for (const incognito of [false, true]) {
            const childSessionKey = incognito
              ? `agent:${owner.agentId}:subagent:incognito-list`
              : "global";
            const runId = `${owner.agentId}-${incognito ? "private" : "durable"}`;
            const entry: SessionEntry = {
              sessionId: runId,
              lifecycleRevision: runId,
              updatedAt: now,
              model: `openai/${runId}`,
              ...(incognito ? { incognito: true } : {}),
            };
            if (incognito) {
              const actor = await owner.acquire(
                { database: owner.identity, sessionKey: childSessionKey },
                { assertCurrent() {}, assertReadable() {} },
              );
              try {
                expect(
                  (
                    await actor.storage!.mutate(
                      { type: "session.entry.create", input: { entry } },
                      authority,
                    )
                  ).kind,
                ).toBe("committed");
              } finally {
                await actor.release();
              }
            } else {
              await replaceSessionEntry(
                { agentId: owner.agentId, sessionKey: childSessionKey },
                entry,
              );
            }
            runs.push({
              runId,
              childSessionKey,
              childAgentId: owner.agentId,
              requesterSessionKey: "agent:main:main",
              requesterDisplayKey: "main",
              task: runId,
              model: "openai/fallback",
              cleanup: "keep",
              createdAt: now,
              execution: { status: "running", startedAt: now },
            });
          }
        }
        runs.push({
          ...runs[0]!,
          runId: "missing-private",
          childAgentId: "missing",
          childSessionKey: "agent:missing:subagent:incognito-list",
          model: "openai/fallback",
        });
        const list = await buildSubagentList({
          cfg: {},
          runs,
          recentMinutes: 30,
          readSnapshot: new Map(),
        });
        expect(new Map(list.active.map((entry) => [entry.runId, entry.model]))).toEqual(
          new Map([
            ["main-durable", "openai/main-durable"],
            ["main-private", "openai/main-private"],
            ["research-durable", "openai/research-durable"],
            ["research-private", "openai/research-private"],
            ["missing-private", "openai/fallback"],
          ]),
        );
        owners[0]!.closeSession("agent:main:subagent:incognito-list");
        const closed = await buildSubagentList({
          cfg: {},
          runs,
          recentMinutes: 30,
          readSnapshot: new Map(),
        });
        expect(closed.active.find((entry) => entry.runId === "main-private")?.model).toBe(
          "openai/fallback",
        );
      } finally {
        for (const owner of owners) {
          memorySessionActorOwners.closeDatabase(owner);
        }
      }
    });
  });

  it("keeps raw child metadata separate by logical owner in custom stores", async () => {
    await withOpenClawTestState({ label: "subagent-list-raw-owners" }, async (state) => {
      const storePath = state.statePath("shared-{agentId}.sqlite");
      const cfg: OpenClawConfig = { session: { store: storePath } };
      const now = Date.now();
      const runs = ["main", "research"].map((childAgentId): SubagentRunRecord => ({
        runId: `run-${childAgentId}`,
        childSessionKey: "global",
        childAgentId,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: childAgentId,
        model: "openai/run-fallback",
        cleanup: "keep",
        createdAt: now,
        execution: { status: "running", startedAt: now },
      }));
      for (const run of runs) {
        await replaceSessionEntry(
          {
            agentId: run.childAgentId,
            storePath: storePath.replace("{agentId}", run.childAgentId!),
            sessionKey: "global",
          },
          { sessionId: run.runId, updatedAt: now, model: `openai/saved-${run.childAgentId}` },
        );
      }

      const list = await buildSubagentList({
        cfg,
        runs,
        recentMinutes: 30,
        readSnapshot: new Map(),
      });
      expect(list.active.map(({ runId, model }) => ({ runId, model }))).toEqual([
        { runId: "run-main", model: "openai/saved-main" },
        { runId: "run-research", model: "openai/saved-research" },
      ]);
    });
  });

  it("reads fresh active and recent metadata from each visible child's store", async () => {
    await withOpenClawTestState({ label: "subagent-list-selection" }, async (state) => {
      const cfg: OpenClawConfig = {
        session: { store: state.statePath("agents/{agentId}/sessions/sessions.json") },
      };
      setRuntimeConfigSnapshot(cfg);
      const now = Date.now();
      const runs = [
        { agentId: "main", name: "active", ended: false },
        { agentId: "main", name: "recent", ended: true },
        { agentId: "research", name: "other-store", ended: false },
        { agentId: "research", name: "missing", ended: false },
        { agentId: "main", name: "main-global", ended: false, raw: true },
        { agentId: "research", name: "research-global", ended: false, raw: true },
      ].map(({ agentId, name, ended, raw }, index): SubagentRunRecord => ({
        runId: `run-${name}`,
        childSessionKey: raw ? "global" : `agent:${agentId}:subagent:${name}`,
        childAgentId: raw ? agentId : undefined,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: name,
        model: "openai/run-fallback",
        cleanup: "keep",
        createdAt: now - 1000 - index,
        execution: ended
          ? { status: "terminal", endedAt: now - 100, outcome: { status: "ok" } }
          : { status: "running", startedAt: now - 1000 - index },
      }));
      for (const run of runs.filter((entry) => entry.task !== "missing")) {
        await replaceSessionEntry(
          { sessionKey: run.childSessionKey, agentId: run.childAgentId },
          {
            sessionId: run.runId,
            updatedAt: now,
            modelProvider: "openai",
            model: `saved-${run.task}`,
          },
        );
      }
      const list = () =>
        buildSubagentList({ cfg, runs, recentMinutes: 30, readSnapshot: new Map() });
      expect((await list()).active.map(({ sessionKey, model }) => ({ sessionKey, model }))).toEqual(
        [
          { sessionKey: runs[0]!.childSessionKey, model: "openai/saved-active" },
          { sessionKey: runs[2]!.childSessionKey, model: "openai/saved-other-store" },
          { sessionKey: runs[3]!.childSessionKey, model: "openai/run-fallback" },
          { sessionKey: "global", model: "openai/saved-main-global" },
          { sessionKey: "global", model: "openai/saved-research-global" },
        ],
      );
      expect((await list()).recent).toMatchObject([{ model: "openai/saved-recent" }]);
      await replaceSessionEntry(
        { sessionKey: runs[0]!.childSessionKey },
        { sessionId: runs[0]!.runId, updatedAt: now + 1, model: "openai/replaced" },
      );
      expect((await list()).active[0]?.model).toBe("openai/replaced");
    });
  });

  it("keeps a yielded child visible with its real wait and independent delivery state", async () => {
    const now = Date.now();
    const parent: SubagentRunRecord = {
      runId: "yielded-parent",
      childSessionKey: "agent:main:subagent:yielded-parent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "Wait for remote evidence",
      cleanup: "keep",
      createdAt: now - 3_600_000,
      pauseReason: "sessions_yield",
      execution: { status: "terminal", endedAt: now - 3_500_000, outcome: { status: "ok" } },
      delivery: { status: "pending" },
    };
    await addSubagentRunForTests(parent);
    const list = () => buildSubagentList({ cfg: {}, runs: [parent], recentMinutes: 30 });
    expect((await list()).active[0]).toMatchObject({
      status: "waiting for external continuation",
      execution: { state: "waiting", wait: { kind: "external" } },
      deliveryStatus: "pending",
    });

    const child: SubagentRunRecord = {
      ...parent,
      runId: "evidence-child",
      childSessionKey: "agent:main:subagent:evidence-child",
      requesterSessionKey: parent.childSessionKey,
      createdAt: now,
      pauseReason: undefined,
      execution: { status: "running", startedAt: now },
      expectsCompletionMessage: true,
    };
    await addSubagentRunForTests(child);
    expect((await list()).active[0]?.execution).toEqual({
      state: "waiting",
      wait: {
        kind: "children",
        pendingCount: 1,
        dependencies: [{ runId: child.runId, sessionKey: child.childSessionKey }],
      },
    });
    await addSubagentRunForTests({ ...child, expectsCompletionMessage: false });
    expect((await list()).active[0]).toMatchObject({
      status: "waiting for external continuation",
      execution: { state: "waiting", wait: { kind: "external" } },
    });
    await resetSubagentRegistryForTests();
    const killed = { ...parent, endedReason: SUBAGENT_ENDED_REASON_KILLED };
    await addSubagentRunForTests(killed);
    expect(
      (await buildSubagentList({ cfg: {}, runs: [killed], recentMinutes: 30 })).active,
    ).toEqual([]);
  });

  it("builds the subagent list without decoding unrelated session metadata or saved prompts", async () => {
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceDir, "metadata-"));
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      try {
        const storePath = path.join(stateDir, "agents/main/sessions/sessions.json");
        const cfg: OpenClawConfig = { session: { store: storePath } };
        setRuntimeConfigSnapshot(cfg);
        const childSessionKey = "agent:main:subagent:target";
        for (let i = 0; i < 20; i++) {
          await replaceSessionEntry(
            { storePath, sessionKey: `agent:main:subagent:other-${i}` },
            {
              sessionId: `other-${i}`,
              updatedAt: 1,
              label: `UNRELATED_PAYLOAD_${i}`,
              skillsSnapshot: { prompt: `UNRELATED_PAYLOAD_${"x".repeat(4096)}`, skills: [] },
            },
          );
        }
        await replaceSessionEntry(
          { storePath, sessionKey: childSessionKey },
          {
            sessionId: "target",
            updatedAt: Date.now(),
            inputTokens: 12,
            outputTokens: 1000,
            totalTokens: 197000,
            totalTokensFresh: true,
            totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
            model: "demo/runtime-model",
          },
        );
        const run = {
          runId: "run-metadata-target",
          childSessionKey,
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "inspect metadata reads",
          cleanup: "keep",
          createdAt: Date.now(),
          execution: { status: "queued" },
        } satisfies SubagentRunRecord;
        await addSubagentRunForTests(run);

        const parse = vi.spyOn(JSON, "parse");
        try {
          const list = await buildSubagentList({
            cfg,
            runs: [run],
            recentMinutes: 30,
            taskMaxChars: 110,
          });
          expect(list.active).toHaveLength(1);
          expect(list.active[0]).toMatchObject({
            runId: run.runId,
            sessionKey: childSessionKey,
            model: "demo/runtime-model",
            status: "queued",
            totalTokens: 197000,
          });
          expect(list.active[0]?.line).toContain("context 197k");
          expect(list.active[0]?.line).toMatch(/tokens 1(\.0)?k \(in 12 \/ out 1(\.0)?k\)/);
          expect(list.active[0]?.line).not.toContain("1k io");
          const unrelatedParses = parse.mock.calls.filter(
            ([value]) => typeof value === "string" && value.includes("UNRELATED_PAYLOAD_"),
          ).length;
          expect(unrelatedParses).toBe(0);
        } finally {
          parse.mockRestore();
        }
      } finally {
        await resetSubagentRegistryForTests();
        await cleanupSessionStateForTest({ stateDir });
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  it("shows taskName in list lines and structured views", async () => {
    const run = {
      runId: "run-task-name",
      childSessionKey: "agent:main:subagent:task-name",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "review the subagent orchestration code",
      taskName: "review_subagents",
      cleanup: "keep",
      label: "Review worker",
      createdAt: 1000,
      execution: { status: "running", startedAt: 1000 },
    } satisfies SubagentRunRecord;
    await addSubagentRunForTests(run);

    const list = await buildSubagentList({
      cfg: {},
      runs: [run],
      recentMinutes: 30,
    });

    expect(list.active[0]?.taskName).toBe("review_subagents");
    expect(list.active[0]?.line).toContain("review_subagents: Review worker");
  });

  it.each(["running", "awaiting delivery", "settled"] as const)(
    "does not list a self-parented plugin run as its own child: %s",
    async (state) => {
      const sessionKey = "agent:main:main";
      const now = Date.now();
      const running = state === "running";
      const run = createSubagentRunRecord({
        runId: "self-parented",
        childSessionKey: sessionKey,
        requesterSessionKey: sessionKey,
        expectsCompletionMessage: state === "awaiting delivery",
        execution: {
          status: running ? "running" : "terminal",
          startedByPluginId: "fixture",
          startedAt: now - 1000,
          endedAt: running ? undefined : now,
        },
      });
      const list = await buildSubagentList({
        cfg: {},
        runs: [run],
        recentMinutes: 30,
        readSnapshot: new Map([[run.runId, run]]),
      });
      expect(running ? list.recent : list.active).toEqual([]);
      const rows = running ? list.active : list.recent;
      expect(rows).toMatchObject([{ status: running ? "running" : "done", pendingDescendants: 0 }]);
      expect(rows[0]?.childSessions).toBeUndefined();
    },
  );

  it("shows finished ancestors as done once child delivery is settled", async () => {
    const now = Date.now();
    const parent = {
      runId: "finished-parent",
      childSessionKey: "agent:main:subagent:finished-parent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "orchestrate child workers",
      cleanup: "keep",
      createdAt: now - 120_000,
      execution: { status: "terminal", endedAt: now - 60_000, outcome: { status: "ok" } },
    } satisfies SubagentRunRecord;
    const child = {
      ...parent,
      runId: "delivered-child",
      childSessionKey: "agent:main:subagent:delivered-child",
      requesterSessionKey: parent.childSessionKey,
      delivery: { status: "delivered" },
    } satisfies SubagentRunRecord;
    await addSubagentRunForTests(parent);
    await addSubagentRunForTests(child);
    const list = () => buildSubagentList({ cfg: {}, runs: [parent, child], recentMinutes: 30 });

    const finished = await list();
    expect(finished.active).toEqual([]);
    expect(finished.recent).toMatchObject([
      { runId: parent.runId, status: "done", pendingDescendants: 0 },
      { runId: child.runId, status: "done", deliveryStatus: "delivered" },
    ]);
    expect(finished.text).not.toContain("waiting on");

    await addSubagentRunForTests({
      ...parent,
      runId: "live-grandchild",
      childSessionKey: "agent:main:subagent:live-grandchild",
      requesterSessionKey: child.childSessionKey,
      createdAt: now,
      execution: { status: "running", startedAt: now },
    });
    const active = await list();
    expect(active.active).toMatchObject([
      { runId: parent.runId, status: "active (waiting on 1 child)", pendingDescendants: 1 },
      { runId: child.runId, status: "active (waiting on 1 child)", pendingDescendants: 1 },
    ]);
    expect(active.recent).toEqual([]);
  });

  it.each([
    {
      name: "a timed-out parent",
      outcome: { status: "timeout" } as const,
      pendingChildren: 2,
      expectedStatus: "timeout (waiting on 2 children)",
    },
  ])(
    "preserves the status of $name while descendants remain pending",
    async ({ outcome, pendingChildren, expectedStatus }) => {
      const now = Date.now();
      const parentRun = {
        runId: `run-parent-${expectedStatus.replaceAll(" ", "-")}`,
        childSessionKey: `agent:main:subagent:parent-${expectedStatus.replaceAll(" ", "-")}`,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "orchestrate child workers",
        cleanup: "keep",
        createdAt: now - 120_000,
        execution: {
          status: "terminal",
          startedAt: now - 120_000,
          endedAt: now - 60_000,
          outcome,
        },
      } satisfies SubagentRunRecord;
      await addSubagentRunForTests(parentRun);
      for (let childIndex = 0; childIndex < pendingChildren; childIndex += 1) {
        await addSubagentRunForTests({
          runId: `${parentRun.runId}-child-${childIndex}`,
          childSessionKey: `${parentRun.childSessionKey}:subagent:child-${childIndex}`,
          requesterSessionKey: parentRun.childSessionKey,
          requesterDisplayKey: "subagent:parent",
          task: "child worker still running",
          cleanup: "keep",
          createdAt: now - 30_000,
          startedAt: now - 30_000,
        });
      }

      const list = await buildSubagentList({
        cfg: {},
        runs: [parentRun],
        recentMinutes: 30,
      });

      expect(list.active).toHaveLength(1);
      expect(list.active[0]).toMatchObject({
        runId: parentRun.runId,
        status: expectedStatus,
        pendingDescendants: pendingChildren,
      });
      expect(list.active[0]?.line).toContain(` ${expectedStatus}`);
      expect(list.active[0]?.childSessions).toEqual(
        Array.from(
          { length: pendingChildren },
          (_, childIndex) => `${parentRun.childSessionKey}:subagent:child-${childIndex}`,
        ),
      );
      expect(list.recent).toStrictEqual([]);
    },
  );

  // The shared-cwd advisory warns when a caller deliberately aimed two live
  // children at one directory. Each directory is emitted once in a bounded
  // summary; individual rows carry only a small group id.
  describe("shared cwd advisory", () => {
    const makeRun = (
      suffix: string,
      now: number,
      options?: { ended?: boolean },
    ): SubagentRunRecord =>
      ({
        runId: `run-${suffix}`,
        childSessionKey: `agent:main:subagent:${suffix}`,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: `work inside ${suffix}`,
        cleanup: "keep",
        createdAt: now - 120_000,
        execution: options?.ended
          ? {
              status: "terminal",
              startedAt: now - 120_000,
              endedAt: now - 60_000,
              outcome: { status: "ok" },
            }
          : { status: "running", startedAt: now - 120_000 },
      }) satisfies SubagentRunRecord;

    const seedSessionEntry = async (storePath: string, sessionKey: string, spawnedCwd?: string) => {
      await replaceSessionEntry(
        { storePath, sessionKey },
        {
          sessionId: `session-${sessionKey}`,
          updatedAt: Date.now(),
          ...(spawnedCwd ? { spawnedCwd } : {}),
        },
      );
    };

    it("reports peers and path for live runs spawned into the same explicit cwd", async () => {
      const now = Date.now();
      const sharedDir = path.join(testWorkspaceDir, "shared-tree");
      const runA = makeRun("shared-cwd-a", now);
      const runB = makeRun("shared-cwd-b", now);
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-pair.json");
      await seedSessionEntry(storePath, runA.childSessionKey, sharedDir);
      await seedSessionEntry(storePath, runB.childSessionKey, sharedDir);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toHaveLength(2);
      const byRunId = new Map(list.active.map((item) => [item.runId, item]));
      expect(list.sharedCwdGroupTotal).toBe(1);
      expect(list.sharedCwdGroups).toEqual([
        {
          id: 1,
          path: expectedSharedCwdPath(sharedDir),
          runCount: 2,
          runIds: [runA.runId, runB.runId],
        },
      ]);
      expect(byRunId.get(runA.runId)?.sharedCwdGroupId).toBe(1);
      expect(byRunId.get(runB.runId)?.sharedCwdGroupId).toBe(1);
      expect(byRunId.get(runA.runId)?.line).toContain("[shared cwd group 1]");
      expect(list.text.split(expectedSharedCwdPath(sharedDir))).toHaveLength(2);
    });

    it("stays silent for live runs that inherited the parent workspace", async () => {
      // Default `collect` swarms pass no `cwd`, so every child has
      // spawnedCwd === undefined and legitimately shares the parent workspace.
      const now = Date.now();
      const runA = makeRun("inherited-a", now);
      const runB = makeRun("inherited-b", now);
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-inherited.json");
      await seedSessionEntry(storePath, runA.childSessionKey);
      await seedSessionEntry(storePath, runB.childSessionKey);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toHaveLength(2);
      for (const item of list.active) {
        expect(item.sharedCwdGroupId).toBeUndefined();
        expect(item.line).not.toContain("shared cwd");
      }
    });

    it("stays silent for live runs pointed at different explicit directories", async () => {
      const now = Date.now();
      const runA = makeRun("distinct-a", now);
      const runB = makeRun("distinct-b", now);
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-distinct.json");
      await seedSessionEntry(
        storePath,
        runA.childSessionKey,
        path.join(testWorkspaceDir, "tree-a"),
      );
      await seedSessionEntry(
        storePath,
        runB.childSessionKey,
        path.join(testWorkspaceDir, "tree-b"),
      );
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toHaveLength(2);
      for (const item of list.active) {
        expect(item.sharedCwdGroupId).toBeUndefined();
        expect(item.line).not.toContain("shared cwd");
      }
    });

    it("groups live runs that reached one directory through a symlink alias", async () => {
      // Two callers can name the same checkout differently; lexical equality
      // alone would leave both concurrent writers unflagged.
      const now = Date.now();
      const realDir = path.join(testWorkspaceDir, "alias-real-tree");
      const linkDir = path.join(testWorkspaceDir, "alias-link-tree");
      await fs.mkdir(realDir, { recursive: true });
      await fs.symlink(realDir, linkDir, "dir");
      const runA = makeRun("alias-real", now);
      const runB = makeRun("alias-link", now);
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-alias.json");
      await seedSessionEntry(storePath, runA.childSessionKey, realDir);
      await seedSessionEntry(storePath, runB.childSessionKey, linkDir);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toHaveLength(2);
      const canonical = await fs.realpath(realDir);
      const byRunId = new Map(list.active.map((item) => [item.runId, item]));
      expect(list.sharedCwdGroups).toEqual([
        {
          id: 1,
          path: expectedSharedCwdPath(canonical),
          // The sample is ordered by run id, not by which alias was seen first.
          runIds: [runA.runId, runB.runId].toSorted(),
          runCount: 2,
        },
      ]);
      expect(byRunId.get(runA.runId)?.sharedCwdGroupId).toBe(1);
      // The alias row reports the canonical directory, not the link it named.
      expect(byRunId.get(runB.runId)?.sharedCwdGroupId).toBe(1);
    });

    it("falls back to lexical comparison when an explicit directory no longer exists", async () => {
      // A deleted directory cannot be canonicalized; grouping must still work
      // off the recorded paths rather than throwing or dropping the advisory.
      const now = Date.now();
      const missingDir = path.join(testWorkspaceDir, "missing-tree");
      const runA = makeRun("missing-a", now);
      const runB = makeRun("missing-b", now);
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-missing.json");
      await seedSessionEntry(storePath, runA.childSessionKey, missingDir);
      await seedSessionEntry(storePath, runB.childSessionKey, missingDir);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toHaveLength(2);
      expect(list.sharedCwdGroups).toEqual([
        {
          id: 1,
          path: expectedSharedCwdPath(missingDir),
          runCount: 2,
          runIds: [runA.runId, runB.runId],
        },
      ]);
      expect(list.active.every((item) => item.sharedCwdGroupId === 1)).toBe(true);
    });

    it("ignores ended runs that shared a directory", async () => {
      const now = Date.now();
      const sharedDir = path.join(testWorkspaceDir, "shared-tree-ended");
      const runA = makeRun("ended-share-a", now, { ended: true });
      const runB = makeRun("ended-share-b", now, { ended: true });
      await addSubagentRunForTests(runA);
      await addSubagentRunForTests(runB);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-ended.json");
      await seedSessionEntry(storePath, runA.childSessionKey, sharedDir);
      await seedSessionEntry(storePath, runB.childSessionKey, sharedDir);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [runA, runB], recentMinutes: 30 });

      expect(list.active).toStrictEqual([]);
      expect(list.recent).toHaveLength(2);
      for (const item of list.recent) {
        expect(item.sharedCwdGroupId).toBeUndefined();
        expect(item.line).not.toContain("shared cwd");
      }
    });

    // Regression for the model-context budget (AGENTS.md): the advisory used to
    // name every peer on every row, so one `subagents list` grew as
    // O(live runs^2) with no cap on either the id list or the directory. At the
    // schema maximum of 20 children for one agent session that measured ~30 KB /
    // ~7.5K tokens of model-visible output. These tests pin the caps, not just
    // the happy path.
    it("bounds group summaries and row references at the per-agent child maximum", async () => {
      const now = Date.now();
      const sharedDir = path.join(testWorkspaceDir, "shared-tree-max-children");
      // 20 == `maxChildrenPerAgent`'s `.max(20)` in zod-schema.agent-defaults.ts.
      const runs = Array.from({ length: 20 }, (_unused, i) =>
        makeRun(`max-children-${String(i).padStart(2, "0")}`, now),
      );
      for (const run of runs) {
        await addSubagentRunForTests(run);
      }
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-max-children.json");
      for (const run of runs) {
        await seedSessionEntry(storePath, run.childSessionKey, sharedDir);
      }
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs, recentMinutes: 30 });

      expect(list.active).toHaveLength(20);
      expect(list.sharedCwdGroupTotal).toBe(1);
      expect(list.sharedCwdGroups).toEqual([
        {
          id: 1,
          path: expectedSharedCwdPath(sharedDir),
          runCount: 20,
          runIds: runs.slice(0, 3).map((run) => run.runId),
        },
      ]);
      for (const [index, item] of list.active.entries()) {
        if (index < 3) {
          expect(item.sharedCwdGroupId).toBe(1);
          expect(item.line).toContain("[shared cwd group 1]");
        } else {
          expect(item.sharedCwdGroupId).toBeUndefined();
          expect(item.line).not.toContain("shared cwd");
        }
      }
      expect(list.text.split(expectedSharedCwdPath(sharedDir))).toHaveLength(2);
    });

    it("caps the reported directory while grouping on the full path", async () => {
      const now = Date.now();
      // Two sibling checkouts under one long prefix: they differ only in the
      // tail, which is exactly what head-preserving truncation would destroy.
      const longPrefix = path.join(
        testWorkspaceDir,
        "a-deliberately-long-checkout-prefix",
        "that-exceeds-the-display-cap-on-its-own",
        "and-keeps-going-for-good-measure",
      );
      const sharedDir = path.join(longPrefix, "openclaw-worktree-alpha");
      const otherDir = path.join(longPrefix, "openclaw-worktree-beta");
      await fs.mkdir(sharedDir, { recursive: true });
      await fs.mkdir(otherDir, { recursive: true });
      expect(sharedDir.length).toBeGreaterThan(72);

      const sharedRuns = ["long-a", "long-b"].map((suffix) => makeRun(suffix, now));
      const otherRuns = ["long-c", "long-d"].map((suffix) => makeRun(suffix, now));
      for (const run of [...sharedRuns, ...otherRuns]) {
        await addSubagentRunForTests(run);
      }
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-long-path.json");
      for (const run of sharedRuns) {
        await seedSessionEntry(storePath, run.childSessionKey, sharedDir);
      }
      for (const run of otherRuns) {
        await seedSessionEntry(storePath, run.childSessionKey, otherDir);
      }
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({
        cfg,
        runs: [...sharedRuns, ...otherRuns],
        recentMinutes: 30,
      });

      expect(list.active).toHaveLength(4);
      const [alpha, beta] = list.sharedCwdGroups;

      for (const advisory of [alpha, beta]) {
        expect(advisory?.path.length).toBeLessThanOrEqual(72);
        expect(advisory?.path.startsWith("...")).toBe(true);
      }
      // The tail survives, so the two groups stay distinguishable — the reason
      // the cap keeps the end of the path rather than the beginning.
      expect(alpha?.path.endsWith("openclaw-worktree-alpha")).toBe(true);
      expect(beta?.path.endsWith("openclaw-worktree-beta")).toBe(true);
      expect(alpha?.path).not.toBe(beta?.path);
      // Grouping still used the full path: neither group absorbed the other
      // despite sharing every character up to the leaf.
      expect(alpha?.runCount).toBe(2);
      expect(beta?.runCount).toBe(2);
      expect(alpha?.runIds).toEqual(sharedRuns.map((run) => run.runId));
      expect(beta?.runIds).toEqual(otherRuns.map((run) => run.runId));
    });

    it("caps directory summaries for a 50-child multi-group swarm", async () => {
      const now = Date.now();
      const groups = Array.from({ length: 25 }, (_unused, groupIndex) => ({
        dir: path.join(testWorkspaceDir, `bounded-group-${String(groupIndex).padStart(2, "0")}`),
        runs: [0, 1].map((runIndex) => makeRun(`bounded-${groupIndex}-${runIndex}`, now)),
      }));
      const runs = groups.flatMap((group) => group.runs);
      for (const run of runs) {
        await addSubagentRunForTests(run);
      }
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-many-groups.json");
      for (const group of groups) {
        for (const run of group.runs) {
          await seedSessionEntry(storePath, run.childSessionKey, group.dir);
        }
      }
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs, recentMinutes: 30 });

      expect(list.active).toHaveLength(50);
      expect(list.sharedCwdGroupTotal).toBe(25);
      expect(list.sharedCwdGroups).toHaveLength(8);
      expect(list.sharedCwdGroups.every((group) => group.runIds.length === 2)).toBe(true);
      expect(list.active.filter((item) => item.sharedCwdGroupId !== undefined)).toHaveLength(16);
      expect(list.text).toContain("shared working directories (8/25 shown):");
      for (const group of groups.slice(0, 8)) {
        expect(list.text.split(expectedSharedCwdPath(group.dir))).toHaveLength(2);
      }
      for (const group of groups.slice(8)) {
        expect(list.text).not.toContain(expectedSharedCwdPath(group.dir));
      }
    });

    // Regression for encounter-order leakage: `sortSubagentRuns` compares start
    // timestamps only, so a same-millisecond cohort reaches the advisory in
    // whatever order the caller's array had. Group ids, samples, and — past the
    // group cap — the reported directories must not move with it.
    it("reports identical shared-cwd groups for permuted equal-timestamp runs", async () => {
      const now = Date.now();
      // Ten groups against a cap of eight forces the report to choose, and the
      // single three-run group outranks the two-run ties on live-run count.
      const groupSpecs = [
        { tag: "zz", runIndexes: [0, 1, 2] },
        ...Array.from({ length: 9 }, (_unused, groupIndex) => ({
          tag: String(groupIndex).padStart(2, "0"),
          runIndexes: [0, 1],
        })),
      ];
      const dirForTag = (tag: string) => path.join(testWorkspaceDir, `perm-group-${tag}`);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-permuted.json");
      const runs: SubagentRunRecord[] = [];
      for (const spec of groupSpecs) {
        for (const runIndex of spec.runIndexes) {
          // Every run carries the identical createdAt/startedAt from `makeRun`.
          const run = makeRun(`perm-${spec.tag}-${runIndex}`, now);
          runs.push(run);
          await addSubagentRunForTests(run);
          await seedSessionEntry(storePath, run.childSessionKey, dirForTag(spec.tag));
        }
      }
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);
      const summarize = async (input: SubagentRunRecord[]) => {
        const list = await buildSubagentList({ cfg, runs: input, recentMinutes: 30 });
        return {
          total: list.sharedCwdGroupTotal,
          groups: list.sharedCwdGroups,
          // Sorted so the comparison isolates group assignment from the row
          // ordering the permutation legitimately changes.
          assignments: list.active
            .map((item) => `${item.runId}=${item.sharedCwdGroupId ?? "none"}`)
            .toSorted(),
        };
      };

      const inOrder = await summarize(runs);
      const reversed = await summarize(runs.toReversed());
      const interleaved = await summarize([
        ...runs.filter((_unused, i) => i % 2 === 1),
        ...runs.filter((_unused, i) => i % 2 === 0),
      ]);

      expect(reversed).toEqual(inOrder);
      expect(interleaved).toEqual(inOrder);
      // Pin the ordering itself, not only its stability across permutations.
      expect(inOrder.total).toBe(10);
      expect(inOrder.groups[0]).toEqual({
        id: 1,
        path: expectedSharedCwdPath(dirForTag("zz")),
        runCount: 3,
        runIds: ["run-perm-zz-0", "run-perm-zz-1", "run-perm-zz-2"],
      });
      expect(inOrder.groups.map((group) => group.path)).toEqual([
        expectedSharedCwdPath(dirForTag("zz")),
        ...Array.from({ length: 7 }, (_unused, groupIndex) =>
          expectedSharedCwdPath(dirForTag(String(groupIndex).padStart(2, "0"))),
        ),
      ]);
      // The two lowest-ranked groups stay unreported under every permutation.
      for (const tag of ["07", "08"]) {
        expect(
          inOrder.groups.some((group) => group.path === expectedSharedCwdPath(dirForTag(tag))),
        ).toBe(false);
      }
      expect(inOrder.assignments.filter((entry) => entry.endsWith("=none"))).toHaveLength(4);
    });

    it("does not flag a live run whose only directory peer has ended", async () => {
      // Exclusivity is only at risk while both runs are live; a settled peer
      // leaves the directory to the survivor.
      const now = Date.now();
      const sharedDir = path.join(testWorkspaceDir, "shared-tree-mixed");
      const liveRun = makeRun("mixed-live", now);
      const endedRun = makeRun("mixed-ended", now, { ended: true });
      await addSubagentRunForTests(liveRun);
      await addSubagentRunForTests(endedRun);
      const storePath = path.join(testWorkspaceDir, "sessions-shared-cwd-mixed.json");
      await seedSessionEntry(storePath, liveRun.childSessionKey, sharedDir);
      await seedSessionEntry(storePath, endedRun.childSessionKey, sharedDir);
      const cfg: OpenClawConfig = { session: { store: storePath } };
      setRuntimeConfigSnapshot(cfg);

      const list = await buildSubagentList({ cfg, runs: [liveRun, endedRun], recentMinutes: 30 });

      expect(list.active).toHaveLength(1);
      expect(list.active[0]?.runId).toBe(liveRun.runId);
      expect(list.active[0]?.sharedCwdGroupId).toBeUndefined();
      expect(list.active[0]?.line).not.toContain("shared cwd");
      expect(list.recent[0]?.sharedCwdGroupId).toBeUndefined();
    });

    // Raw child session keys repeat across agents, so the list reader resolves
    // each run's owner store separately and keys the selection by run id — the
    // separation https://github.com/openclaw/openclaw/pull/166550 introduced so
    // one agent's metadata cannot overwrite another's. Grouping must consume
    // that selection by the same key: reading it by child session key returns
    // undefined for every ordinary child and silently disables the advisory.
    it("groups by each run's own metadata when two agents share one raw session key", async () => {
      await withOpenClawTestState({ label: "subagent-list-shared-cwd-raw-key" }, async (state) => {
        const cfg: OpenClawConfig = {
          session: { store: state.statePath("agents/{agentId}/sessions/sessions.json") },
        };
        setRuntimeConfigSnapshot(cfg);
        const now = Date.now();
        const sharedDir = path.join(testWorkspaceDir, "shared-tree-raw-key");
        const ownDir = path.join(testWorkspaceDir, "raw-key-research-only");
        await fs.mkdir(sharedDir, { recursive: true });
        await fs.mkdir(ownDir, { recursive: true });
        const makeRawRun = (agentId: string, index: number): SubagentRunRecord =>
          Object.assign(makeRun(`raw-${agentId}`, now), {
            runId: `run-raw-${agentId}`,
            childSessionKey: "global",
            childAgentId: agentId,
            createdAt: now - 120_000 - index,
          });
        const runs = [makeRawRun("main", 0), makeRawRun("research", 1)];
        const seedOwnerEntry = async (run: SubagentRunRecord, spawnedCwd: string) => {
          await replaceSessionEntry(
            { sessionKey: run.childSessionKey, agentId: run.childAgentId },
            { sessionId: run.runId, updatedAt: Date.now(), spawnedCwd },
          );
        };
        const list = () =>
          buildSubagentList({ cfg, runs, recentMinutes: 30, readSnapshot: new Map() });

        // Distinct directories under one raw key: each run keeps its own
        // metadata, so there is no collision to report.
        await seedOwnerEntry(runs[0]!, sharedDir);
        await seedOwnerEntry(runs[1]!, ownDir);
        const distinct = await list();
        expect(distinct.active.map((item) => item.sessionKey)).toEqual(["global", "global"]);
        expect(distinct.sharedCwdGroupTotal).toBe(0);
        expect(distinct.active.every((item) => item.sharedCwdGroupId === undefined)).toBe(true);

        // Same directory under one raw key: both runs are found and grouped,
        // which a child-session-key lookup can never report.
        await seedOwnerEntry(runs[1]!, sharedDir);
        const collided = await list();
        expect(collided.sharedCwdGroupTotal).toBe(1);
        expect(collided.sharedCwdGroups).toEqual([
          {
            id: 1,
            path: expectedSharedCwdPath(sharedDir),
            runCount: 2,
            runIds: runs.map((run) => run.runId).toSorted(),
          },
        ]);
        expect(collided.active.every((item) => item.sharedCwdGroupId === 1)).toBe(true);
      });
    });
  });
});
