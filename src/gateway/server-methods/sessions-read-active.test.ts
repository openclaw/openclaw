import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionsListParams } from "../../../packages/gateway-protocol/src/index.js";
import { withinTest } from "../../../test/helpers/promise.js";
import type { EmbeddedAgentQueueHandle } from "../../agents/embedded-agent-runner/run-state.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import { resetSubagentRegistryForTests } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { SqliteBoardStore } from "../../boards/sqlite-board-store.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { emitAgentEventForRunContext, resetAgentEventsForTest } from "../../infra/agent-events.js";
import { registerAgentRunCapacityWait } from "../../infra/agent-run-capacity-wait.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  releaseAgentRunContext,
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import {
  createReplyOperation,
  markReplyOperationExecutionStarted,
} from "../../sessions/session-controller.js";
import * as controllerState from "../../sessions/session-controller.state.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import { observeSessionRowBackfill } from "../session-row-backfill.test-support.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import * as rowInputs from "../session-utils-row.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import {
  captureRpcTargetForTest,
  createActiveRpcSourceForTest,
} from "./rpc-source-fixtures.test-support.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  listSessions,
  requestContext,
  seedSessions,
  seedSessionsWithActivityTimes,
} from "./sessions-read-cache.test-support.js";
import { addReadSubagent, sessionReader } from "./sessions-read-fixture.test-support.js";

function sourceRegistrar(
  config: OpenClawConfig,
  storePathFor = (agentId: string) => resolvePhysicalSessionStorePath({ agentId }, config),
) {
  return async (
    runId: string,
    sessionKey: string,
    sessionId: string,
    agentId = "main",
    options: Parameters<typeof createActiveRpcSourceForTest>[0] = {},
  ) => {
    const storeScope = storePathFor(agentId);
    const source = await createActiveRpcSourceForTest(options, {
      agentId,
      sessionKey,
      sessionId,
      storeScope,
    });
    rpcSourceTesting.set(runId, source);
    return source;
  };
}

async function changeDuringReadiness(
  context: ReturnType<typeof requestContext>,
  change: () => void | Promise<void>,
) {
  await initializeSessionReadContext(context);
  const projection = getSessionRowProjection(context)!;
  const ensure = projection.prepareSelection.bind(projection);
  return vi.spyOn(projection, "prepareSelection").mockImplementationOnce(async (...args) => {
    await change();
    await ensure(...args);
  });
}

async function startModelRun(runId: string, sessionKey: string, sessionId: string) {
  registerChatAbortController({
    target: captureRpcTargetForTest({ sessionKey, sessionId, agentId: "main" }),
    runId,
    agentId: "main",
    sessionKey,
    sessionId,
    timeoutMs: 60_000,
  });
  await claimRpcSourceForTest(expectDefined(rpcSourceTesting.get(runId), "model source"));
}

function publishActiveModel(
  runId: string,
  sessionKey: string,
  sessionId: string,
  provider: string,
  model: string,
) {
  registerAgentRunContext(runId, {
    agentId: "main",
    sessionKey,
    sessionId,
    projectSessionActive: true,
  });
  emitAgentEventForRunContext(
    { runId, stream: "lifecycle", data: { phase: "model", provider, model } },
    getAgentRunContext(runId)!,
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await resetSubagentRegistryForTests({ persist: false });
  resetAgentEventsForTest();
});

it("restores a channel CLI slot wait without an RPC source against the attached run", () => {
  const sessionKey = "agent:main:channel:slot";
  const sessionId = "channel-session";
  const runId = "channel-run";
  const identity = { agentId: "main", sessionKey, sessionId };
  const reply = createReplyOperation({ ...identity, resetTriggered: false });
  const read = () =>
    resolveVisibleActiveSessionRunState({
      requestedKey: sessionKey,
      canonicalKey: sessionKey,
      agentId: "main",
      sessionId,
    });
  registerAgentRunContext(runId, identity);
  const handle = { kind: "cli" as const, runId, cancel() {} };
  reply.attachBackend(handle);
  const release = registerAgentRunCapacityWait(runId, getAgentRunLifecycleGeneration());
  try {
    expect(read()).toMatchObject({ active: true, status: "queued" });
    reply.detachBackend(handle);
    reply.attachBackend({ ...handle, runId: "other-run" });
    expect(read().status).toBeUndefined();
    reply.attachBackend(handle);
    release?.();
    expect(read()).toEqual({ active: true });
  } finally {
    release?.();
    reply.complete();
    clearAgentRunContext(runId);
  }
});

it("selects current work before pagination and represents an isolated cron run once", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {}, work: {} } },
    };
    setRuntimeConfigSnapshot(config);
    const activate = sourceRegistrar(config);
    const context = requestContext(config);
    const { list } = sessionReader(config, "viewer@example.test", context);
    const childKey = "agent:main:subagent:child";
    const cronKey = "agent:main:cron:daily";
    const runKey = `${cronKey}:run:cron-session`;
    const recent = Date.now() - 1_000;
    for (const [agentId, sessionKey, sessionId, updatedAt] of [
      ["main", "agent:main:local", "local-session", 40],
      ["work", "agent:work:remote", "remote-session", 30],
      ["main", childKey, "child-session", 20],
      ["main", cronKey, "cron-session", 10],
      ["main", runKey, "cron-session", 10],
      ["main", "agent:main:parent", "parent-session", 100],
      ["main", "agent:main:hidden", "hidden-session", 101],
      ["main", "agent:main:settled", "settled-session", 102],
      ["main", "agent:main:stale-status", "stale-session", 103],
    ] as const) {
      const scope = { agentId, sessionKey };
      const entry = await upsertSessionEntryCore(scope, {
        sessionId,
        updatedAt: recent + updatedAt,
        visibility: "shared",
      });
      await replaceSessionEntry(scope, { ...entry!, updatedAt: recent + updatedAt });
    }
    for (const [name, sessionId, options] of [
      ["local", "local-session", {}],
      ["hidden", "hidden-session", { controlUiVisible: false }],
      ["settled", "settled-session", { projectSessionActive: false }],
    ] as const) {
      await activate(`${name}-run`, `agent:main:${name}`, sessionId, "main", options);
    }
    registerAgentRunContext("remote-run", {
      agentId: "work",
      sessionKey: "agent:work:remote",
      sessionId: "remote-session",
      projectSessionActive: true,
      isControlUiVisible: false,
    });
    registerAgentRunContext("cron-run", {
      agentId: "main",
      sessionKey: runKey,
      sessionId: "cron-session",
      projectSessionActive: true,
    });
    await addReadSubagent("child-run", childKey, "agent:main:parent", {
      requesterDisplayKey: "parent",
    });
    const childClaim = claimAgentRunContext(
      "child-run",
      { sessionKey: childKey, agentId: "main" },
      { trackOwner: true, ownsContext: true },
    );
    const releaseWait = registerAgentRunCapacityWait("child-run", getAgentRunLifecycleGeneration());
    try {
      expect(childClaim).toBeDefined();
      const normal = await list({ limit: 2 });
      expect(normal.sessions.map((row) => row.key)).toEqual([
        "agent:main:stale-status",
        "agent:main:settled",
      ]);
      const unchanged = await list({ activeOnly: false, limit: 2 });
      expect(unchanged.sessions.map((row) => row.key)).toEqual(
        normal.sessions.map((row) => row.key),
      );

      const request = { activeOnly: true, limit: 2 };
      const first = await list(request);
      expect(first).toMatchObject({ count: 2, totalCount: 4, nextOffset: 2 });
      expect(first.sessions).toMatchObject([
        {
          key: "agent:main:local",
          hasActiveRun: true,
          status: "running",
          activeRunIds: ["local-run"],
        },
        { key: "agent:work:remote", hasActiveRun: true, status: "running" },
      ]);
      expect(first.sessions[1]).not.toHaveProperty("activeRunIds");
      const second = await list({ ...request, offset: 2 });
      expect(second).toMatchObject({ count: 2, totalCount: 4, nextOffset: null });
      expect(second.sessions).toMatchObject([
        { key: childKey, hasActiveRun: true, status: "queued" },
        { key: cronKey, hasActiveRun: true, status: "running" },
      ]);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: "agent:main:subagent:nested" },
        {
          sessionId: "nested",
          updatedAt: recent,
          visibility: "shared",
          spawnedBy: childKey,
        },
      );
      const projection = getSessionRowProjection(context)!;
      const descendants = vi.spyOn(projection, "readLinkedSubagentWork");
      const beyond = await list({
        spawnedBy: "agent:main:parent",
        subagentView: "working",
        offset: 1,
        limit: 1,
      });
      expect(beyond.totalCount).toBe(1);
      expect(beyond.sessions).toEqual([]);
      expect(descendants).not.toHaveBeenCalled();
    } finally {
      releaseWait?.();
      releaseAgentRunContext("child-run", childClaim);
      for (const runId of ["remote-run", "cron-run", "child-run"]) {
        clearAgentRunContext(runId);
      }
    }
  });
});

it("lists a legacy global helper under the unambiguous requester without a recorded agent", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = {
      agents: { entries: { research: {} } },
      session: { scope: "global" },
    };
    setRuntimeConfigSnapshot(config);
    const { list } = sessionReader(config);
    const key = "agent:research:subagent:retained";
    await upsertSessionEntryCore(
      {
        agentId: "research",
        sessionKey: key,
        storePath: resolvePhysicalSessionStorePath({ agentId: "research" }, config),
      },
      {
        sessionId: "legacy-helper",
        updatedAt: 1,
        visibility: "shared",
        spawnedBy: "global",
        status: "done",
      },
    );
    const retained = await list({
      spawnedBy: "global",
      subagentView: "finished",
      subagentRequesterAgentId: "research",
    });
    expect(retained.sessions.map((row) => row.key)).toEqual([key]);
    await addReadSubagent("legacy-run", key, "global", {
      pauseReason: "sessions_yield",
      endedAt: 3,
      endedReason: "subagent-complete",
    });
    const result = await list({
      spawnedBy: "global",
      agentId: "research",
      subagentView: "working",
    });
    expect(result.sessions.map((row) => row.key)).toEqual([key]);
  });
});

it("does not infer the requester of a retained global helper from its worker", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { research: {}, worker: {} } },
      session: { scope: "global" },
    };
    setRuntimeConfigSnapshot(config);
    const { list } = sessionReader(config);
    const save = (agentId: string, sessionKey: string, sessionId: string, parentId?: string) =>
      upsertSessionEntryCore(
        { agentId, sessionKey, storePath: resolvePhysicalSessionStorePath({ agentId }, config) },
        {
          sessionId,
          updatedAt: 1,
          visibility: "shared",
          status: "done",
          ...(sessionKey !== "global" ? { spawnedBy: "global", spawnedBySessionId: parentId } : {}),
        },
      );
    await save("research", "global", "research-parent");
    await save("worker", "global", "worker-parent");
    const retained = "agent:worker:subagent:retained";
    const unknown = "agent:worker:subagent:unknown";
    await save("worker", retained, "helper", "research-parent");
    await save("worker", unknown, "unknown-helper");
    const query = { spawnedBy: "global", subagentView: "finished" } as const;
    expect(
      (await list({ ...query, agentId: "worker" })).sessions.map((row) => row.key).toSorted(),
    ).toEqual([retained, unknown]);
    expect((await list({ ...query, subagentRequesterAgentId: "worker" })).sessions).toEqual([]);
    expect(
      (await list({ ...query, subagentRequesterAgentId: "research" })).sessions.map(
        (row) => row.key,
      ),
    ).toEqual([retained]);
  });
});

it("keeps worker and requester filters independent across global pages", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = {
      agents: { entries: { research: {}, worker: {} } },
      session: { scope: "global" },
    };
    setRuntimeConfigSnapshot(config);
    const { list } = sessionReader(config);
    const query = { spawnedBy: "global", subagentView: "working", limit: 1 } as const;
    const add = async (
      agentId: string,
      requesterAgentId: string,
      updatedAt: number,
      hidden = false,
    ) => {
      const key = `agent:${agentId}:subagent:helper-${updatedAt}`;
      await upsertSessionEntryCore(
        {
          agentId,
          sessionKey: key,
          storePath: resolvePhysicalSessionStorePath({ agentId }, config),
        },
        {
          sessionId: key,
          updatedAt,
          spawnedBy: "global",
          status: "done",
          visibility: hidden ? "draft" : "shared",
          createdActor: { type: "human", source: "profile", id: "other@example.test" },
        },
      );
      await addReadSubagent(key, key, "global", {
        requesterAgentId,
        childAgentId: agentId,
        pauseReason: "sessions_yield",
        endedAt: 3,
        endedReason: "subagent-complete",
      });
      return key;
    };
    const local = await add("research", "research", 1);
    const delegated = await add("worker", "research", 2);
    const other = await add("worker", "worker", 3);
    await add("worker", "research", 4, true);
    const requester = { ...query, subagentRequesterAgentId: "research" };
    const first = await list(requester);
    expect(first).toMatchObject({
      count: 1,
      totalCount: 2,
      nextOffset: 1,
      sessions: [{ key: delegated }],
    });
    const workers = await list({ ...query, agentId: "worker", limit: 4 });
    expect(workers.sessions.map((row) => row.key)).toEqual([other, delegated]);
    expect(await list({ ...requester, offset: 1 })).toMatchObject({
      count: 1,
      totalCount: 2,
      nextOffset: null,
      sessions: [{ key: local }],
    });
    expect(await list({ ...requester, agentId: "worker" })).toMatchObject({
      totalCount: 1,
      sessions: [{ key: delegated }],
    });
    expect((await list({ ...query, limit: 4 })).sessions.map((row) => row.key)).toEqual([
      other,
      delegated,
      local,
    ]);
  });
});

it("pages working child agents ahead of newer finished sessions within the parent scope", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = { agents: { entries: { main: {}, work: {} } } };
    setRuntimeConfigSnapshot(config);
    const { context, list } = sessionReader(config);
    const parent = "agent:main:dashboard:parent";
    const other = "agent:main:dashboard:other";
    const unrelated = "agent:main:subagent:unrelated";
    const coordinator = "agent:work:subagent:coordinator";
    const leaf = "agent:work:subagent:leaf";
    const paused = "agent:main:subagent:paused";
    const finished = "agent:main:subagent:finished";
    const failed = "agent:main:subagent:failed";
    for (const [key, owner, updatedAt, status] of [
      [coordinator, parent, 3, "done"],
      [leaf, coordinator, 2, "done"],
      [paused, parent, 1, "done"],
      [finished, parent, 100, "done"],
      [failed, parent, 101, "failed"],
      ["agent:main:dashboard:persistent", parent, 102, "done"],
      [unrelated, other, 103, "done"],
      ["agent:main:subagent:idle-leaf", unrelated, 103, "done"],
    ] as const) {
      const agentId = key.startsWith("agent:work:") ? "work" : "main";
      await upsertSessionEntryCore(
        {
          agentId,
          sessionKey: key,
          storePath: resolvePhysicalSessionStorePath({ agentId }, config),
        },
        {
          sessionId: key === leaf ? "native-child-id" : key,
          updatedAt,
          visibility: "shared",
          spawnedBy: owner,
          status,
        },
      );
    }
    await addReadSubagent("paused-run", paused, parent, {
      pauseReason: "sessions_yield",
      endedAt: 3,
      endedReason: "subagent-complete",
    });
    const query = { spawnedBy: parent, limit: 1 };
    const reply = createReplyOperation({
      agentId: "work",
      sessionKey: leaf,
      sessionId: "native-child-id",
      resetTriggered: false,
    });
    try {
      markReplyOperationExecutionStarted(reply);
      using lookups = vi.spyOn(controllerState, "findSessionControllerEntries");
      const open = await list({ ...query, subagentView: "working", limit: 5 });
      expect(lookups.mock.calls.map(([key]) => key)).not.toContain(finished);
      using walks = vi.spyOn(getSessionRowProjection(context)!, "readLinkedSubagentWork");
      const idle = await list({ spawnedBy: other, rowMode: "sidebar", limit: 1 });
      expect(idle.sessions.map((row) => row.key)).toEqual([unrelated]);
      expect(walks.mock.calls.map(([root]) => root.key)).not.toContain(unrelated);
      expect(open.sessions.find((row) => row.key === coordinator)?.hasActiveSubagentRun).toBe(true);
      const plain = await list({ ...query, limit: 5 });
      expect(plain.sessions.find((row) => row.key === coordinator)?.hasActiveSubagentRun).toBe(
        true,
      );
      const closed = await list({ ...query, subagentView: "finished", limit: 5 });
      expect(closed.sessions.some((row) => row.key === coordinator)).toBe(false);
    } finally {
      reply.complete();
    }
    const completed = await list({ ...query, subagentView: "finished", limit: 5 });
    expect(completed.sessions.some((row) => row.key === coordinator)).toBe(true);
    await addReadSubagent("leaf-run", leaf, coordinator);
    const working = await list({ ...query, subagentView: "working" });
    expect(working).toMatchObject({ totalCount: 2, nextOffset: 1, count: 1 });
    const last = await list({ ...query, subagentView: "working", offset: 1 });
    expect(last).toMatchObject({ totalCount: 2, hasMore: false, count: 1 });
    const rows = [...working.sessions, ...last.sessions];
    expect(rows.find((row) => row.key === coordinator)?.hasActiveSubagentRun).toBe(true);
    expect(rows.find((row) => row.key === paused)?.subagentRunState).toBe("paused");
    const history = await list({ ...query, subagentView: "finished", limit: 10 });
    expect(history.sessions.map((row) => row.key).toSorted()).toEqual([failed, finished]);
    expect(history.totalCount).toBe(2);
  });
});

it("derives archived coordinator work only from visible descendants at every depth", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(config);
    const parent = "agent:main:dashboard:parent";
    const now = Date.now();
    for (const family of ["shared", "draft"] as const) {
      const root = `agent:main:subagent:${family}`;
      const middle = `${root}-middle`;
      const leaf = `${root}-leaf`;
      for (const [sessionKey, spawnedBy] of [
        [root, parent],
        [middle, root],
        [leaf, middle],
      ] as const) {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: sessionKey,
            updatedAt: now,
            archivedAt: now,
            spawnedBy,
            visibility: sessionKey === leaf ? family : "shared",
            createdActor: { type: "human", source: "profile", id: "other@example.test" },
          },
        );
      }
      await addReadSubagent(middle, middle, root, {
        endedAt: now,
        endedReason: "subagent-complete",
      });
      const startedAt = family === "draft" ? now - 60_000 : now;
      await addReadSubagent(leaf, leaf, middle, { startedAt, createdAt: startedAt });
    }
    const { list, context } = sessionReader(config);
    const query = { spawnedBy: parent, archived: true, limit: 1 };
    for (const [subagentView, expected] of [
      ["finished", "draft"],
      ["working", "shared"],
    ] as const) {
      const result = await list({ ...query, subagentView });
      expect(result.totalCount).toBe(1);
      expect(result.activityExpiresAt).toBe(now + 2 * 60 * 60 * 1_000);
      expect(result.sessions.map((row) => row.key)).toEqual([`agent:main:subagent:${expected}`]);
      expect(Boolean(result.sessions[0]?.hasActiveSubagentRun)).toBe(subagentView === "working");
    }
    const plain = await list({ ...query, limit: 5 });
    expect(
      plain.sessions.find((row) => row.key.endsWith(":draft"))?.hasActiveSubagentRun === true,
    ).toBe(false);
    const creator = sessionReader(config, "other@example.test", context);
    const all = await creator.list({ ...query, subagentView: "working", limit: 5 });
    expect(all.totalCount).toBe(2);
    expect(all.activityExpiresAt).toBe(now - 60_000 + 2 * 60 * 60 * 1_000);
  });
});

it("wakes both filtered child windows at a visible descendant's registration deadline", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(config);
    const started = Date.now();
    const expires = started + 2 * 60 * 60 * 1000;
    const parent = "agent:main:parent";
    const root = "agent:main:subagent:coordinator";
    const leaf = "agent:main:subagent:orphan";
    for (const [sessionKey, spawnedBy] of [
      [root, parent],
      [leaf, root],
    ] as const) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: started, spawnedBy, visibility: "shared" },
      );
    }
    await addReadSubagent("orphan-run", leaf, root, { createdAt: started, startedAt: started });
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires);
    const { list } = sessionReader(config);
    const query = { spawnedBy: parent, limit: 1 };
    const live = await list({ ...query, subagentView: "working" });
    const history = await list({ ...query, subagentView: "finished" });
    expect(live.totalCount).toBe(1);
    expect(history.totalCount).toBe(0);
    expect([live.activityExpiresAt, history.activityExpiresAt]).toEqual([expires, expires]);
    clock.mockReturnValue(expires + 1);
    expect((await list({ ...query, subagentView: "working" })).totalCount).toBe(0);
    expect((await list({ ...query, subagentView: "finished" })).totalCount).toBe(1);
    await addReadSubagent("paused-coordinator", root, parent, {
      createdAt: started,
      startedAt: started,
      endedAt: started,
      endedReason: "subagent-complete",
      pauseReason: "sessions_yield",
    });
    clock.mockReturnValue(expires);
    const paused = await list({ ...query, subagentView: "working" });
    expect(paused.sessions[0]).toMatchObject({
      key: root,
      subagentRunState: "paused",
      hasActiveSubagentRun: true,
    });
    expect(paused.activityExpiresAt).toBe(expires);
    clock.mockReturnValue(expires + 1);
    const after = await list({ ...query, subagentView: "working" });
    expect(after.sessions[0]).toMatchObject({
      key: root,
      subagentRunState: "paused",
      hasActiveSubagentRun: false,
    });
  });
});

it.each(["global", "unknown"] as const)(
  "keeps %s activity with its agent when physical stores share a session ID",
  async (sessionKey) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const config: OpenClawConfig = {
        agents: { entries: { main: {}, ops: {} } },
        session: { scope: "global", store: state.statePath("{agentId}.sqlite") },
      };
      setRuntimeConfigSnapshot(config);
      const sessionId = `restored-${sessionKey}`;
      const runId = `ops-${sessionKey}-run`;
      for (const agentId of ["main", "ops"]) {
        await upsertSessionEntryCore(
          { agentId, sessionKey, storePath: state.statePath(`${agentId}.sqlite`) },
          { sessionId, updatedAt: 1, visibility: "shared" },
        );
      }
      const context = requestContext(config);
      const { list } = sessionReader(config, "viewer@example.test", context);
      const request = { activeOnly: true, includeGlobal: true, includeUnknown: true, limit: 100 };
      const activeOwners = async () => (await list(request)).sessions.map((row) => row.agentId);
      const handle: EmbeddedAgentQueueHandle = {
        runId,
        abort: () => undefined,
        isAborted: () => false,
        isCompacting: () => false,
        isStreaming: () => true,
        queueMessage: async () => undefined,
      };
      let reply: ReturnType<typeof createReplyOperation> | undefined;
      registerAgentRunContext(runId, {
        agentId: "ops",
        sessionId,
        sessionKey,
        projectSessionActive: true,
      });
      try {
        await expect(activeOwners()).resolves.toEqual(["ops"]);
        setActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, "ops");
        await expect(activeOwners()).resolves.toEqual(["ops"]);
        clearAgentRunContext(runId);
        await expect(activeOwners()).resolves.toEqual(["ops"]);
        clearActiveEmbeddedRun(sessionId, handle, sessionKey);

        reply = createReplyOperation({
          agentId: "ops",
          sessionId,
          sessionKey,
          resetTriggered: false,
        });
        await expect(activeOwners()).resolves.toEqual(["ops"]);
        markReplyOperationExecutionStarted(reply);
        await expect(activeOwners()).resolves.toEqual(["ops"]);
        reply.complete();
        await expect(activeOwners()).resolves.toEqual([]);
      } finally {
        reply?.complete();
        clearActiveEmbeddedRun(sessionId, handle, sessionKey);
        clearAgentRunContext(runId);
      }
    });
  },
);

it.for(["global", "unknown"] as const)(
  "keeps active %s owners and their physical transcript, board, and sharing rows distinct",
  async (sentinel, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const now = Date.now();
      const agents = ["main", "ops", "research", "private"] as const;
      const config: OpenClawConfig = {
        session: { scope: "global", store: state.statePath("{agentId}.sqlite") },
        agents: { entries: Object.fromEntries(agents.map((id) => [id, {}])) },
      };
      setRuntimeConfigSnapshot(config);
      const context = requestContext(config);
      const { list } = sessionReader(config, "viewer@example.test", context);
      const storePathFor = (agentId: string) => state.statePath(`${agentId}.sqlite`);
      const boardFace = "chat" as const;
      const activate = sourceRegistrar(config, storePathFor);
      for (const [index, agentId] of agents.entries()) {
        const sessionId = `${sentinel}-${agentId}`;
        const storePath = storePathFor(agentId);
        openOpenClawAgentDatabase({ agentId, path: storePath });
        const scope = { agentId, storePath, sessionKey: sentinel };
        const entry = await upsertSessionEntryCore(scope, {
          sessionId,
          boardFace,
          updatedAt: now - index,
          displayName: `${agentId.charAt(0).toUpperCase()}${agentId.slice(1)} task`,
          visibility: agentId === "private" ? "draft" : "shared",
          createdActor: { type: "human", source: "profile", id: "owner@example.test" },
        });
        await replaceSessionEntry(scope, { ...entry!, updatedAt: now - index });
        await persistSessionTranscriptTurn(
          { agentId, storePath, sessionKey: sentinel, sessionId },
          {
            messages: [
              { message: { role: "user", content: `${agentId} task` } },
              { message: { role: "assistant", content: `${agentId} progress` } },
            ],
            touchSessionEntry: false,
          },
        );
        if (agentId !== "main") {
          await activate(`sentinel-run-${agentId}`, sentinel, sessionId, agentId);
        }
      }
      const childKey = `agent:ops:subagent:${sentinel}-child`;
      await upsertSessionEntryCore(
        { agentId: "ops", storePath: storePathFor("ops"), sessionKey: childKey },
        {
          sessionId: "sentinel-child",
          updatedAt: now - 100,
          parentSessionKey: sentinel,
          spawnedBy: sentinel,
          visibility: "shared",
        },
      );
      await addReadSubagent("sentinel-child-run", childKey, sentinel, {
        requesterAgentId: "ops",
        requesterDisplayKey: sentinel,
        swarmRequesterSessionKey: sentinel,
        collect: true,
        groupId: "ops-group",
      });
      registerAgentRunContext("sentinel-child-run", { sessionKey: childKey, agentId: "ops" });
      const literalKey = `agent:ops:${sentinel}`;
      const literalSessionId = `literal-${sentinel}`;
      const literalScope = {
        agentId: "ops",
        storePath: storePathFor("ops"),
        sessionKey: literalKey,
      };
      const literalEntry = await upsertSessionEntryCore(literalScope, {
        sessionId: literalSessionId,
        boardFace,
        updatedAt: now - 100,
        visibility: "shared",
      });
      await replaceSessionEntry(literalScope, { ...literalEntry!, updatedAt: 1 });
      await activate("literal-sentinel-run", literalKey, literalSessionId, "ops");

      await new SqliteBoardStore({
        resolveSession: () => ({ agentId: "ops", path: storePathFor("ops"), sessionKey: sentinel }),
      }).applyOps({ sessionKey: sentinel }, [{ kind: "tab_create", tabId: "main", title: "Ops" }]);
      const backfilled = observeSessionRowBackfill(
        ["ops", "research"].map((agentId) =>
          JSON.stringify([agentId, storePathFor(agentId), sentinel]),
        ),
        undefined,
        (row) => JSON.stringify([row.agentId, row.storeTarget.storePath, row.key]),
      );
      const normal = await list({ boardFace, includeGlobal: true, includeUnknown: true });
      expect(normal.sessions).toMatchObject([
        { key: sentinel, agentId: "main", hasActiveRun: false },
        { key: literalKey, agentId: "ops", kind: "direct", hasActiveRun: true },
      ]);
      expect(normal.count).toBe(2);

      const request = {
        activeOnly: true,
        boardFace,
        includeGlobal: true,
        includeUnknown: true,
        includeDerivedTitles: true,
        includeLastMessage: true,
        archived: "all" as const,
        limit: 10,
      };
      await list(request);
      await withinTest(backfilled, signal);
      for (const agentId of ["ops", "research"]) {
        expect(
          getSessionRowProjection(context)?.snapshot(
            { agentId, key: sentinel, storePath: storePathFor(agentId) },
            { includeLastMessage: true },
          ).row?.lastMessagePreview,
        ).toBe(`${agentId} progress`);
      }
      const active = await list({ ...request, includeAgentActivity: true });
      expect(active.agentActivity).toMatchObject([
        { agentId: "ops", activeKeys: [sentinel, literalKey] },
        { agentId: "research", activeKeys: [sentinel] },
      ]);
      expect(active).toMatchObject({ count: 3, totalCount: 3, nextOffset: null });
      expect(active.sessions).toMatchObject([
        {
          key: sentinel,
          agentId: "ops",
          kind: sentinel,
          boardFace,
          hasActiveRun: true,
          derivedTitle: "Ops task",
          lastMessagePreview: "ops progress",
        },
        {
          key: sentinel,
          agentId: "research",
          kind: sentinel,
          boardFace,
          hasActiveRun: true,
          derivedTitle: "Research task",
          lastMessagePreview: "research progress",
        },
        {
          key: literalKey,
          agentId: "ops",
          kind: "direct",
          sessionId: literalSessionId,
          hasActiveRun: true,
        },
      ]);
      expect(JSON.stringify(active)).not.toContain(`${sentinel}-private`);
      for (const row of active.sessions.filter((candidate) => candidate.key === sentinel)) {
        const wireJson = JSON.stringify(row);
        const wireRow: unknown = JSON.parse(wireJson);
        expect(wireRow).not.toHaveProperty("childSessions");
        expect(wireRow).not.toHaveProperty("hasActiveSubagentRun");
      }
      expect(active.sessions[0]?.swarm?.groups).toMatchObject([
        { groupId: "ops-group", running: 1 },
      ]);
      expect(active.sessions[1]?.swarm).toBeUndefined();
      const scoped = await list({ ...request, agentId: "ops" });
      expect(scoped.sessions.map((row) => [row.key, row.agentId])).toEqual([
        [sentinel, "ops"],
        [literalKey, "ops"],
      ]);
      const excluded = sentinel === "global" ? { includeGlobal: false } : { includeUnknown: false };
      for (const filter of [{ search: "direct" }, excluded]) {
        const literalOnly = await list({ ...request, ...filter });
        expect(literalOnly.sessions).toMatchObject([
          { key: literalKey, agentId: "ops", kind: "direct", sessionId: literalSessionId },
        ]);
        expect(literalOnly.count).toBe(1);
      }
      for (const hasBoard of [true, false]) {
        const listed = await list({ ...request, hasBoard });
        expect(listed.sessions.map((row) => [row.key, row.agentId])).toEqual(
          hasBoard
            ? [[sentinel, "ops"]]
            : [
                [sentinel, "research"],
                [literalKey, "ops"],
              ],
        );
      }

      const readiness = await changeDuringReadiness(context, async () => {
        await upsertSessionEntryCore(
          { agentId: "ops", storePath: storePathFor("ops"), sessionKey: sentinel },
          { visibility: "draft" },
        );
      });
      const restricted = await list(request);
      expect(readiness).toHaveBeenCalled();
      expect(restricted.sessions.map((row) => [row.key, row.agentId])).toEqual([
        [sentinel, "research"],
        [literalKey, "ops"],
      ]);
      expect(restricted).toMatchObject({ count: 2, totalCount: 2 });
      clearAgentRunContext("sentinel-child-run");
    });
  },
);

it.each([{ activeMinutes: 1 }, { activeOnly: true }])(
  "reuses resident rows across concurrent filtered requests: %j",
  async (filter: SessionsListParams) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { clock, config } = await seedSessionsWithActivityTimes();
      const context = requestContext(config);
      await sourceRegistrar(config)("active-run", "agent:main:active", "main-active");
      const { list } = sessionReader(config, "owner@example.com", context);
      clock.mockReturnValue(60_400);
      const request = { ...filter, agentId: "main", limit: 100 };

      await initializeSessionReadContext(context);
      await list(request);
      const reads = vi.spyOn(rowInputs, "readSessionRowInputs");
      const results = await Promise.all(Array.from({ length: 8 }, () => list(request)));

      expect(results[0]?.sessions.map((session) => session.key)).toEqual(["agent:main:active"]);
      for (const result of results) {
        expect(result).toEqual(results[0]);
      }
      expect(reads).not.toHaveBeenCalled();
    });
  },
);

it.each(["settled", "replaced"] as const)(
  "refills active work after the selected run is %s during projection",
  async (transition) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config = await seedSessions();
      const context = requestContext(config);
      const { list } = sessionReader(config, "viewer@example.com", context);
      const activeSources = new Map<
        string,
        Awaited<ReturnType<typeof createActiveRpcSourceForTest>>
      >();
      const activate = sourceRegistrar(config);
      for (const agentId of ["main", "work"]) {
        const scope = { agentId, sessionKey: `agent:${agentId}:active` };
        const entry = loadSessionEntry(scope);
        if (!entry) {
          throw new Error("Missing seeded active session");
        }
        await replaceSessionEntry(scope, { ...entry, updatedAt: agentId === "main" ? 400 : 100 });
        const source = await activate(
          `run-${agentId}`,
          `agent:${agentId}:active`,
          `${agentId}-active`,
          agentId,
        );
        activeSources.set(agentId, source);
      }
      const readiness = await changeDuringReadiness(context, async () => {
        expectDefined(activeSources.get("main"), "main source").release();
        rpcSourceTesting.delete("run-main");

        if (transition === "replaced") {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: "agent:main:active" },
            { sessionId: "replacement-session" },
          );
          await activate("run-replacement", "agent:main:active", "replacement-session");
        }
      });
      const request = { activeOnly: true, limit: 1 };
      const result = await list(request);
      expect(readiness).toHaveBeenCalled();
      expect(result.sessions).toMatchObject([
        transition === "replaced"
          ? { key: "agent:main:active", sessionId: "replacement-session", hasActiveRun: true }
          : { key: "agent:work:active", sessionId: "work-active", hasActiveRun: true },
      ]);
      expect(result).toMatchObject({
        count: 1,
        totalCount: transition === "replaced" ? 2 : 1,
        nextOffset: transition === "replaced" ? 1 : null,
      });
    });
  },
);

it.each([false, true])(
  "refreshes the active model across aliased keys after list projection yields (known=%s)",
  async (known) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config = await seedSessions();
      const context = requestContext(config);
      const sessionKey = "agent:main:active";
      const sessionId = "main-active";
      const runId = "new-model-run";
      const readiness = await changeDuringReadiness(context, async () => {
        await startModelRun(runId, sessionKey, sessionId);
        if (known) {
          publishActiveModel(
            runId,
            "agent:main:requested",
            sessionId,
            "current-provider",
            "current-model",
          );
        }
      });
      const result = await listSessions({
        client: identifiedClient("viewer@example.com"),
        context,
        request: { agentId: "main", activeOnly: true, limit: 100 },
      });
      expect(readiness).toHaveBeenCalled();
      const row = result.sessions.find((session) => session.key === sessionKey);
      expect(row).toMatchObject({ hasActiveRun: true });
      expect(row?.activeModelProvider).toBe(known ? "current-provider" : undefined);
      expect(row?.activeModel).toBe(known ? "current-model" : undefined);
    });
  },
);

it.each(
  (["configured", "inherited"] as const).flatMap((selection) =>
    (["done", undefined] as const).map((storedStatus) => ({ selection, storedStatus })),
  ),
)(
  "reconciles a completed fallback during projection ($selection selection, $storedStatus status)",
  async ({ selection, storedStatus }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config = await seedSessions();
      config.agents = {
        ...config.agents,
        defaults: {
          model: {
            primary:
              selection === "inherited"
                ? "default-provider/default-model"
                : "selected-provider/selected-model",
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      const context = requestContext(config);
      const sessionKey = "agent:main:active";
      const sessionId = "main-active";
      const runId = "settling-model-run";
      if (selection === "inherited") {
        config.session = { ...config.session, scope: "global" };
        await upsertSessionEntryCore(
          { agentId: "work", sessionKey: "agent:work:main" },
          {
            sessionId: "work-parent",
            providerOverride: "selected-provider",
            modelOverride: "selected-model",
            modelOverrideSource: "user",
            modelOverrideRouteResolution: "resolved",
          },
        );
        const scope = { agentId: "main", sessionKey };
        const entry = expectDefined(loadSessionEntry(scope), "child session");
        await replaceSessionEntry(scope, { ...entry, parentSessionKey: "agent:work:main" });
      }
      await startModelRun(runId, sessionKey, sessionId);
      publishActiveModel(runId, sessionKey, sessionId, "attempt-provider", "attempt-model");

      const readiness = await changeDuringReadiness(context, async () => {
        rpcSourceTesting.get(runId)?.input.claim?.operation?.complete();
        rpcSourceTesting.delete(runId);

        clearAgentRunContext(runId);
        const scope = { agentId: "main", sessionKey };
        const entry = expectDefined(loadSessionEntry(scope), "settling session");
        await replaceSessionEntry(scope, {
          ...entry,
          status: storedStatus,
          lastRunId: runId,
          modelProvider: "fallback-provider",
          model: "fallback-model",
          fallbackNotice: {
            kind: "active",
            selectedModel: "selected-provider/selected-model",
            activeModel: "fallback-provider/fallback-model",
          },
        });
      });

      const result = await listSessions({
        client: identifiedClient("viewer@example.com"),
        context,
        request: { agentId: "main", limit: 100 },
      });
      expect(readiness).toHaveBeenCalled();
      expect(result.sessions.find((session) => session.key === sessionKey)).toMatchObject({
        hasActiveRun: false,
        activeModelProvider: "fallback-provider",
        activeModel: "fallback-model",
      });
    });
  },
);
