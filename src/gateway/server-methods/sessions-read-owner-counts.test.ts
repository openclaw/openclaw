import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionsListParams } from "../../../packages/gateway-protocol/src/index.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  assignSessionOwner,
  patchSessionEntryCore,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../../config/sessions/session-accessor.sqlite-participants.native.js";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.js";
import { registerAgentRunCapacityWait } from "../../infra/agent-run-capacity-wait.js";
import {
  clearAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import {
  createReplyOperation,
  markReplyOperationExecutionStarted,
} from "../../sessions/session-controller.js";
import { mergeProfiles } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { appendProjectionMessages } from "../session-row-projection.test-support.js";
import { listProjectedSessions } from "../session-utils-list.js";
import {
  identifiedClient,
  listSessions as readList,
  profileSessionEntry as profileEntry,
  requestContext,
} from "./sessions-read-cache.test-support.js";

const listSessions = (params: Parameters<typeof readList>[0]) =>
  readList({ ...params, acceptsSerializedJson: true });
const actor = (id: string) => ({ type: "human", source: "profile", id }) as const;
const mainScope = (name: string) => ({ agentId: "main", sessionKey: `agent:main:${name}` });
const count = (profileId: string, open: number, running = 0) => ({ profileId, open, running });
const byProfile = (a: { profileId: string }, b: { profileId: string }) =>
  a.profileId.localeCompare(b.profileId);
function retainRun(run: ReturnType<typeof createSubagentRunRecord>) {
  subagentRuns.set(run.runId, run);
  subagentRuns.commitOwnership(run);
}

afterEach(() => vi.restoreAllMocks());

function startRun(runId: string, sessionKey: string, agentId = "main") {
  registerAgentRunContext(runId, { sessionKey, agentId, projectSessionActive: true });
}
function finishRun(run: ReturnType<typeof createSubagentRunRecord>) {
  const completed = createSubagentRunRecord({
    ...run,
    execution: { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } },
  });
  retainRun(completed);
}

it("counts caller-visible conversations once through direct and delegated work before pagination", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const ada = ensureProfileForEmail("counts-ada@example.test").id;
    const bob = ensureProfileForEmail("counts-bob@example.test").id;
    const context = requestContext({ agents: { entries: { main: {}, work: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const client = identifiedClient(ada);
    const now = Date.now();
    const seed = (name: string, agentId = "main", fields: Partial<SessionEntry> = {}) => {
      const sessionKey = "agent:" + agentId + ":" + name;
      const scope = { agentId, sessionKey };
      const { owner, participants, ...entry } = fields;
      replaceSessionEntrySync(scope, { ...profileEntry(name, now, ada), ...entry });
      const ownerId = owner?.actor.id;
      if (owner && ownerId) {
        assignSessionOwner(scope, {
          owner: { type: owner.actor.type, id: ownerId },
          assignedBy: actor(ada),
        });
      }
      for (const participant of participants ?? []) {
        recordSessionParticipant(scope, { identity: participant.identity, promptedAt: now });
      }
      return sessionKey;
    };
    const idle = seed("idle");
    const running = seed("running", "main", {
      createdActor: actor(bob),
      owner: { actor: actor(ada) },
    });
    const remote = seed("remote", "work");
    const queued = seed("queued", "work");
    seed("stale", "main", { status: "interrupted" });
    seed("reassigned-to-ada", "main", { createdActor: actor(bob), owner: { actor: actor(ada) } });
    seed("reassigned-to-bob", "work", { owner: { actor: actor(bob) } });
    seed("own-draft", "main", { visibility: "draft" });
    const visibleChild = seed("dashboard:visible-child", "work", { spawnedBy: idle });
    seed("archive", "main", { archivedAt: now, status: "done" });
    const privateKey = seed("private", "work", { createdActor: actor(bob), visibility: "draft" });
    seed("incognito", "main", { incognito: true });
    const child = seed("subagent:hidden", "main", { spawnedBy: idle });
    const grandchild = seed("subagent:nested", "work", { spawnedBy: child });
    seed("cron:hidden");
    seed("system", "main", { createdActor: { type: "system" }, owner: { actor: actor(ada) } });
    seed("agent-owned", "main", {
      owner: { actor: { type: "agent", id: "main" } },
      participants: [{ identity: { type: "profile", id: ada } }],
    });
    const runIds = [
      "counts-running",
      "counts-duplicate",
      "counts-remote",
      "counts-queued",
      "counts-private",
    ] as const;
    for (const [runId, key, agentId] of [
      [runIds[0], running, "main"],
      [runIds[1], running, "main"],
      [runIds[2], remote, "work"],
      [runIds[3], queued, "work"],
      [runIds[4], privateKey, "work"],
    ] as const) {
      startRun(runId, key, agentId);
    }
    const releaseWait = registerAgentRunCapacityWait(runIds[3]!, getAgentRunLifecycleGeneration());
    const request: SessionsListParams = {
      includeOwnerSessionCounts: true,
      includeGlobal: false,
      includeUnknown: false,
      configuredAgentsOnly: true,
      excludeSubagents: true,
      excludeCron: true,
      excludeSystem: true,
      limit: 1,
    };
    const expected = (open: number, active: number) =>
      [count(ada, open, active), count(bob, 1)].toSorted(byProfile);
    const read = (overrides: Partial<SessionsListParams> = {}) =>
      listSessions({ client, context, request: { ...request, ...overrides } });
    const expectCounts = async (
      open: number,
      active: number,
      overrides: Partial<SessionsListParams> = {},
    ) => {
      expect(await read(overrides)).toMatchObject({ ownerSessionCounts: expected(open, active) });
    };
    try {
      await read();
      const projection = getSessionRowProjection(context)!;
      const prepares = vi.spyOn(DatabaseSync.prototype, "prepare");
      for (const offset of [0, 3, 100]) {
        expect((await read({ offset })).ownerSessionCounts).toEqual(expected(8, 2));
      }
      expect(prepares).not.toHaveBeenCalled();
      prepares.mockRestore();
      await expectCounts(8, 2, { archived: "all" });
      expect(await read({ archived: true })).toMatchObject({ ownerSessionCounts: [] });
      await expectCounts(3, 1, { agentId: "work" });
      expect(await read({ includeOwnerSessionCounts: false })).not.toHaveProperty(
        "ownerSessionCounts",
      );

      clearAgentRunContext(runIds[0]!);
      clearAgentRunContext(runIds[1]!);
      releaseWait?.();
      await expectCounts(8, 2);
      clearAgentRunContext(runIds[2]!);
      clearAgentRunContext(runIds[3]!);
      await expectCounts(8, 0);

      startRun(runIds[0], visibleChild, "work");
      await expectCounts(8, 2, { excludeSubagents: false });
      await expectCounts(3, 1, { agentId: "work", excludeSubagents: false });
      const releaseChildWait = registerAgentRunCapacityWait(
        runIds[0],
        getAgentRunLifecycleGeneration(),
      );
      try {
        await expectCounts(8, 0);
      } finally {
        releaseChildWait?.();
        clearAgentRunContext(runIds[0]);
      }

      const childRun = createSubagentRunRecord({
        runId: "counts-child",
        childSessionKey: child,
        requesterSessionKey: idle,
        controllerSessionKey: "agent:work:delegated-controller",
        startedAt: Date.now(),
      });
      const grandchildRun = createSubagentRunRecord({
        runId: "counts-grandchild",
        childSessionKey: grandchild,
        requesterSessionKey: child,
        startedAt: Date.now(),
      });
      retainRun(childRun);
      const delegated = await read({ limit: 100 });
      expect(delegated.sessions.find((row) => row.key === idle)).toMatchObject({
        hasActiveRun: false,
        hasActiveSubagentRun: true,
      });
      expect(delegated.ownerSessionCounts).toEqual(expected(8, 1));
      const withWorkers = { excludeSubagents: false };
      await expectCounts(8, 1, withWorkers);
      retainRun(grandchildRun);
      const workersOnly = await read({ ...withWorkers, spawnedBy: child });
      expect(workersOnly.sessions.map((row) => row.key)).toEqual([grandchild]);
      expect(workersOnly.ownerSessionCounts).toEqual([]);
      startRun(runIds[0], idle, "main");
      await expectCounts(8, 1);
      await expectCounts(8, 1, withWorkers);
      clearAgentRunContext(runIds[0]);
      finishRun(childRun);
      await expectCounts(8, 1);
      finishRun(grandchildRun);
      await expectCounts(8, 0, withWorkers);
      const selections = vi.spyOn(projection, "selectEntries");
      await expectCounts(8, 0);
      expect(
        selections.mock.calls.filter(
          ([query]) =>
            query?.candidateSessionIdsOrKeys?.has(idle) ||
            query?.candidateSessionIdsOrKeys?.has(child),
        ),
      ).toEqual([]);
      selections.mockRestore();
      startRun(runIds[0], grandchild, "work");
      await expectCounts(8, 1);
      clearAgentRunContext(runIds[0]);
      await expectCounts(8, 0);

      const ensure = projection.prepareSelection;
      vi.spyOn(projection, "prepareSelection").mockImplementationOnce(async () => {
        assignSessionOwner(
          { agentId: "main", sessionKey: running },
          { owner: actor(bob), assignedBy: actor(ada) },
        );
        await patchSessionEntryCore(
          { agentId: "main", sessionKey: running },
          () => ({ visibility: "draft" }),
          { skipMaintenance: true },
        );
        await ensure();
      });
      await expectCounts(7, 0);
    } finally {
      subagentRuns.delete("counts-child");
      subagentRuns.delete("counts-grandchild");
      releaseWait?.();
      for (const runId of runIds) {
        clearAgentRunContext(runId);
      }
    }
  }));

it("counts visible delegated execution, excludes paused work, and expires retained runs", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const owner = ensureProfileForEmail("count-owner@example.test").id;
    const other = ensureProfileForEmail("private-worker@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const parent = mainScope("dashboard:parent").sessionKey;
    const coordinator = mainScope("dashboard:coordinator");
    const worker = mainScope("subagent:private");
    const now = Date.now();
    replaceSessionEntrySync(coordinator, {
      ...profileEntry("coordinator", now, owner),
      parentSessionKey: parent,
    });
    replaceSessionEntrySync(worker, {
      ...profileEntry("worker", now, other),
      spawnedBy: coordinator.sessionKey,
      visibility: "draft",
    });
    const run = createSubagentRunRecord({
      runId: "private-count-run",
      childSessionKey: worker.sessionKey,
      requesterSessionKey: coordinator.sessionKey,
      startedAt: now,
    });
    try {
      const read = (viewer: string) =>
        listSessions({
          context,
          client: identifiedClient(viewer),
          request: { spawnedBy: parent, includeOwnerSessionCounts: true },
        });
      await read(owner);
      const projection = getSessionRowProjection(context)!;
      const scans = vi.spyOn(projection, "readLinkedWorkParents");
      expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
      expect(scans).not.toHaveBeenCalled();
      const unrelated = mainScope("dashboard:ordinary");
      replaceSessionEntrySync(unrelated, profileEntry("ordinary", now, owner));
      const topLevel = createReplyOperation({
        ...unrelated,
        sessionId: "ordinary",
        resetTriggered: false,
      });
      try {
        markReplyOperationExecutionStarted(topLevel);
        expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
        expect(scans).not.toHaveBeenCalled();
      } finally {
        topLevel.complete();
        scans.mockRestore();
      }
      retainRun(run);
      expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
      expect((await read(other)).ownerSessionCounts).toEqual([count(owner, 1, 1)]);
      const grace = now + 2 * 60 * 60 * 1_000;
      expect((await read(other)).activityExpiresAt).toBe(grace);
      expect((await read(owner)).activityExpiresAt).toBeUndefined();
      const clock = vi.spyOn(Date, "now").mockReturnValue(grace + 1);
      expect((await read(other)).ownerSessionCounts).toEqual([count(owner, 1)]);
      clock.mockRestore();
      subagentRuns.delete(run.runId);
      const visible = mainScope("subagent:visible");
      replaceSessionEntrySync(visible, {
        ...profileEntry("visible", now, owner),
        spawnedBy: coordinator.sessionKey,
      });
      const pause = createSubagentRunRecord({
        runId: "paused-sibling",
        childSessionKey: visible.sessionKey,
        requesterSessionKey: coordinator.sessionKey,
        pauseReason: "sessions_yield",
        execution: { status: "terminal", endedAt: now },
      });
      try {
        retainRun(pause);
        expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
        retainRun(run);
        expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
        subagentRuns.delete(run.runId);
        subagentRuns.delete(pause.runId);
        startRun("visible-followup", visible.sessionKey);
        expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1, 1)]);
        const admin = identifiedClient(owner);
        admin.connect.scopes = ["operator.admin"];
        const result = await listSessions({
          context,
          client: admin,
          request: { spawnedBy: parent, includeOwnerSessionCounts: true },
        });
        expect(result.ownerSessionCounts).toEqual([count(owner, 1, 1)]);
        clearAgentRunContext("visible-followup");

        const reply = createReplyOperation({
          agentId: "main",
          sessionKey: visible.sessionKey,
          sessionId: "visible",
          resetTriggered: false,
        });
        try {
          markReplyOperationExecutionStarted(reply);
          expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1, 1)]);
        } finally {
          reply.complete();
        }
        expect((await read(owner)).ownerSessionCounts).toEqual([count(owner, 1)]);
      } finally {
        clearAgentRunContext("visible-followup");
        subagentRuns.delete(pause.runId);
      }
    } finally {
      subagentRuns.delete(run.runId);
    }
  }));

it("counts only executing, readable work in the affected family across caller scopes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const owner = ensureProfileForEmail("follow-up-owner@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const reader = identifiedClient(owner);
    const admin = identifiedClient(owner);
    admin.connect.scopes = ["operator.admin"];
    const now = Date.now();
    const root = mainScope("dashboard:roster").sessionKey;
    const parent = mainScope("dashboard:family-31").sessionKey;
    for (let n = 0; n < 32; n++) {
      const family = mainScope(`dashboard:family-${n}`);
      replaceSessionEntrySync(family, { ...profileEntry(`p${n}`, now, owner), spawnedBy: root });
      replaceSessionEntrySync(mainScope(`subagent:history-${n}`), {
        ...profileEntry(`h${n}`, now, owner),
        spawnedBy: family.sessionKey,
        status: "done",
      });
    }
    const child = mainScope("dashboard:follow-up");
    replaceSessionEntrySync(child, {
      ...profileEntry("follow-up", now, owner),
      spawnedBy: parent,
      spawnDepth: 1,
    });
    const registered = createSubagentRunRecord({
      runId: "original-spawn",
      requesterSessionKey: parent,
      childSessionKey: child.sessionKey,
      startedAt: now,
    });
    const request = { spawnedBy: root, includeOwnerSessionCounts: true, limit: 1, offset: 32 };
    const check = async (running: number) => {
      for (const client of [reader, admin]) {
        const result = await readList({ client, context, request });
        expect(result.ownerSessionCounts).toEqual([count(owner, 32, running)]);
      }
    };
    let releaseWait: (() => void) | undefined;
    try {
      finishRun(registered);
      await check(0);
      const idle = await readList({ client: reader, context, request });
      idle.ownerSessionCounts![0]!.running = 42;
      await check(0);
      const projection = getSessionRowProjection(context)!;
      const parents = vi.spyOn(projection, "readLinkedWorkParents");
      startRun("dashboard-follow-up", child.sessionKey);
      await check(1);
      const embedded = await listProjectedSessions({ projection, opts: request, client: reader });
      expect(embedded.ownerSessionCounts).toEqual([count(owner, 32, 1)]);
      releaseWait = registerAgentRunCapacityWait(
        "dashboard-follow-up",
        getAgentRunLifecycleGeneration(),
      );
      await check(0);
      retainRun(registered);
      await check(0);
      releaseWait?.();
      await check(1);
      expect(new Set(parents.mock.calls.map(([row]) => row.key))).toEqual(
        new Set([child.sessionKey, parent]),
      );
    } finally {
      releaseWait?.();
      clearAgentRunContext("dashboard-follow-up");
      subagentRuns.delete(registered.runId);
    }
  }));

it("keeps independent and forked work with its owner, including embedded search and activity", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const context = requestContext(cfg);
    const creator = ensureProfileForEmail("source@example.test").id;
    const owner = ensureProfileForEmail("independent@example.test").id;
    const client = identifiedClient(owner);
    const now = Date.now();
    const source = mainScope("dashboard:source");
    const independent = mainScope("dashboard:independent");
    const fork = mainScope("dashboard:fork");
    const leaf = mainScope("subagent:fork-worker");
    replaceSessionEntrySync(source, profileEntry("source", now, creator));
    replaceSessionEntrySync(independent, {
      ...profileEntry("independent", now, owner),
      spawnedBy: source.sessionKey,
      spawnDepth: 1,
      createdIndependently: true,
    });
    replaceSessionEntrySync(fork, {
      ...profileEntry("fork", now, owner),
      parentSessionKey: source.sessionKey,
      forkedFromParent: true,
    });
    replaceSessionEntrySync(leaf, {
      ...profileEntry("leaf", now, owner),
      spawnedBy: fork.sessionKey,
    });
    const request = { includeOwnerSessionCounts: true, excludeSubagents: true };
    const expected = [count(creator, 1, 0), count(owner, 2, 1)].toSorted(byProfile);
    startRun("independent-run", independent.sessionKey);
    try {
      const listed = await listSessions({ client, context, request });
      expect.soft(listed.ownerSessionCounts).toEqual(expected);
      const projection = getSessionRowProjection(context)!;
      const embedded = await listProjectedSessions({
        projection,
        client,
        opts: {
          ...request,
          activityPulseBoundaries: [now - 60_000, now + 60_000],
          search: "live running",
        },
      });
      expect.soft(embedded.sessions.map((row) => row.key)).toEqual([independent.sessionKey]);
      expect.soft(embedded.activityPulse?.running).toBe(1);
      expect.soft(embedded.ownerSessionCounts).toEqual([count(owner, 1, 1)]);
    } finally {
      clearAgentRunContext("independent-run");
    }
    startRun("fork-child-run", leaf.sessionKey);
    try {
      expect((await listSessions({ client, context, request })).ownerSessionCounts).toEqual(
        expected,
      );
    } finally {
      clearAgentRunContext("fork-child-run");
    }
  }));

it("credits only the current registered requester across controllers, agents and transcript rollovers", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, work: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const context = requestContext(cfg);
    const owner = ensureProfileForEmail("plugin-owner@example.test").id;
    const controllerOwner = ensureProfileForEmail("plugin-controller@example.test").id;
    const now = Date.now();
    const requester = mainScope("telegram:direct:123");
    const controller = { agentId: "work", sessionKey: "agent:work:main" };
    const child = { agentId: "work", sessionKey: "agent:work:subagent:plugin-completion" };
    replaceSessionEntrySync(requester, profileEntry("requester", now, owner));
    replaceSessionEntrySync(controller, profileEntry("controller", now, controllerOwner));
    replaceSessionEntrySync(child, {
      ...profileEntry("plugin-child", now, owner),
      lifecycleRevision: "first-transcript",
      visibility: "draft",
    });
    const run = createSubagentRunRecord({
      runId: "plugin-spawn",
      childAgentId: "work",
      childSessionKey: child.sessionKey,
      childSessionIdentity: { sessionId: "plugin-child", lifecycleRevision: "first-transcript" },
      requesterSessionKey: requester.sessionKey,
      requesterAgentId: "main",
      requesterStorePath: resolvePhysicalSessionStorePath({ agentId: "main" }, cfg),
      controllerSessionKey: controller.sessionKey,
      startedAt: now,
    });
    const assertCounts = async (
      viewer: string,
      requesterRunning: number,
      controllerRunning = 0,
    ) => {
      const result = await listSessions({
        client: identifiedClient(viewer),
        context,
        request: { includeOwnerSessionCounts: true, excludeSubagents: true },
      });
      expect
        .soft(result.ownerSessionCounts)
        .toEqual(
          [
            count(owner, 1, requesterRunning),
            count(controllerOwner, 1, controllerRunning),
          ].toSorted(byProfile),
        );
    };
    try {
      retainRun(run);
      startRun(run.runId, child.sessionKey, "work");
      await assertCounts(owner, 1);
      await assertCounts(controllerOwner, 0);
      clearAgentRunContext(run.runId);
      finishRun(run);
      await assertCounts(owner, 0);
      startRun("plugin-follow-up", child.sessionKey, "work");
      await assertCounts(owner, 1);
      await assertCounts(controllerOwner, 0);
      clearAgentRunContext("plugin-follow-up");
      replaceSessionEntrySync(child, {
        ...profileEntry("rolled-transcript", now + 1, owner),
        lifecycleRevision: "next-transcript",
        visibility: "draft",
      });
      startRun("rolled-follow-up", child.sessionKey, "work");
      await assertCounts(owner, 1);
      retainRun(
        createSubagentRunRecord({
          runId: "reassigned-plugin",
          generation: 2,
          createdAt: now + 2,
          childAgentId: "work",
          childSessionKey: child.sessionKey,
          requesterAgentId: "work",
          requesterSessionKey: controller.sessionKey,
          requesterStorePath: resolvePhysicalSessionStorePath({ agentId: "work" }, cfg),
          controllerSessionKey: controller.sessionKey,
        }),
      );
      await assertCounts(owner, 0, 1);
    } finally {
      clearAgentRunContext(run.runId);
      clearAgentRunContext("rolled-follow-up");
      clearAgentRunContext("plugin-follow-up");
      subagentRuns.delete("reassigned-plugin");
      subagentRuns.delete(run.runId);
    }
  }));

it("keeps owner-count goldens through deep descendant termination and re-parenting", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const ada = ensureProfileForEmail("deep-ada@example.test").id;
    const bob = ensureProfileForEmail("deep-bob@example.test").id;
    const client = identifiedClient(ada);
    const now = Date.now();
    for (const [name, owner] of [
      ["deep-ada", ada],
      ["deep-bob", bob],
    ] as const) {
      replaceSessionEntrySync(mainScope(name), profileEntry(name, now, owner));
    }
    const chain = Array.from({ length: 100 }, (_, level) =>
      createSubagentRunRecord({
        runId: `deep-${level}`,
        childSessionKey: `agent:main:subagent:deep-${level}`,
        requesterSessionKey:
          level === 0 ? mainScope("deep-ada").sessionKey : `agent:main:subagent:deep-${level - 1}`,
        createdAt: now,
        execution: level === 99 ? { status: "running" } : { status: "terminal", endedAt: now },
      }),
    );
    const read = async (adaRunning: number, bobRunning: number, bobOpen = true) => {
      for (let pass = 0; pass < 2; pass++) {
        const result = await listSessions({
          client,
          context,
          request: { includeOwnerSessionCounts: true, excludeSubagents: true, archived: "all" },
        });
        expect(result.sessions.map((row) => row.key).toSorted()).toEqual([
          mainScope("deep-ada").sessionKey,
          mainScope("deep-bob").sessionKey,
        ]);
        expect(result.ownerSessionCounts).toEqual(
          [count(ada, 1, adaRunning), ...(bobOpen ? [count(bob, 1, bobRunning)] : [])].toSorted(
            byProfile,
          ),
        );
      }
    };
    const publishLink = (run: (typeof chain)[number]) => {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: run.childSessionKey },
        { ...profileEntry(run.runId, now, ada), spawnedBy: run.requesterSessionKey },
      );
      retainRun(run);
    };
    try {
      chain.forEach(retainRun);
      await read(0, 0);
      chain.forEach(publishLink);
      await read(1, 0);
      publishLink({ ...chain[50]!, requesterSessionKey: mainScope("deep-bob").sessionKey });
      await read(0, 1);
      await patchSessionEntryCore(mainScope("deep-bob"), () => ({ archivedAt: now }));
      await read(0, 0, false);
      const archived = await listSessions({
        client,
        context,
        request: { includeOwnerSessionCounts: true, archived: true },
      });
      expect(archived.sessions.map((row) => row.key)).toEqual([mainScope("deep-bob").sessionKey]);
      expect(archived.ownerSessionCounts).toEqual([]);
      await patchSessionEntryCore(mainScope("deep-bob"), () => ({ archivedAt: undefined }));
      await read(0, 1);
      finishRun(chain[99]!);
      await read(0, 0);
      retainRun(chain[99]!);
      await read(0, 1);
      publishLink(chain[50]!);
      await read(1, 0);
    } finally {
      for (const run of chain) {
        subagentRuns.delete(run.runId);
      }
    }
  }));

it("keeps the owner summary complete beyond the people facet cap and resolves merged owners", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const profiles = Array.from(
      { length: 61 },
      (_, i) => ensureProfileForEmail("count-owner-" + i + "@example.test").id,
    );
    for (const [index, profileId] of profiles.entries()) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: "agent:main:owner-" + index },
        profileEntry("owner-session-" + index, 100, profileId),
      );
    }
    const client = identifiedClient(profiles[1]!);
    const request = { includeOwnerSessionCounts: true, includePeople: true, limit: 1 };
    const read = (involvingMe = false) =>
      listSessions({ client, context, request: { ...request, involvingMe } });
    const counts = profiles.map((profileId) => count(profileId, 1));
    expect(await read()).toMatchObject({
      ownerSessionCounts: counts.toSorted(byProfile),
      peopleIncomplete: true,
      count: 1,
    });
    expect(await read(true)).toMatchObject({ ownerSessionCounts: [count(profiles[1]!, 1)] });
    mergeProfiles(profiles[0]!, profiles[1]!);
    expect(await read()).toMatchObject({
      ownerSessionCounts: counts
        .slice(1)
        .map((row, i) => count(row.profileId, i === 0 ? 2 : 1))
        .toSorted(byProfile),
    });
    expect(await read(true)).toMatchObject({ ownerSessionCounts: [count(profiles[1]!, 2)] });
  }));

it("updates personal membership after owner, participant, and archive publications while retaining owner facets", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const ada = ensureProfileForEmail("membership-ada@example.test").id;
    const bob = ensureProfileForEmail("membership-bob@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const client = identifiedClient(ada);
    for (const [name, profileId] of [
      ["owned", ada],
      ["reassigned", bob],
      ["participant", bob],
    ] as const) {
      replaceSessionEntrySync(mainScope(name), profileEntry(name, 1, profileId));
    }
    const request = { involvingMe: true, includeOwnerSessionCounts: true, limit: 100 };
    const expectMembership = async (names: string[], counts: ReturnType<typeof count>[]) => {
      const result = await listSessions({ client, context, request });
      expect(result.sessions.map((row) => row.key).toSorted()).toEqual(
        names.map((name) => mainScope(name).sessionKey),
      );
      expect(result.ownerSessionCounts).toEqual(counts.toSorted(byProfile));
      return result;
    };
    const initial = await expectMembership(["owned"], [count(ada, 1)]);
    expect(initial.owners?.map((owner) => owner.identity?.id).toSorted()).toEqual(
      [ada, bob].toSorted(),
    );
    assignSessionOwner(mainScope("reassigned"), { owner: actor(ada), assignedBy: actor(bob) });
    recordSessionParticipant(mainScope("participant"), {
      identity: { type: "profile", id: ada },
      promptedAt: 10,
    });
    await expectMembership(["owned", "participant", "reassigned"], [count(ada, 2), count(bob, 1)]);
    await patchSessionEntryCore(mainScope("participant"), () => ({ archivedAt: 20 }));
    await expectMembership(["owned", "reassigned"], [count(ada, 2)]);
  }));

it("summarizes caller-visible unread, working and reply facts before pagination", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const ada = ensureProfileForEmail("unread-ada@example.test").id;
    const bob = ensureProfileForEmail("unread-bob@example.test").id;
    const context = requestContext({ agents: { entries: { main: {}, work: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const seed = (
      agentId: string,
      name: string,
      updatedAt: number,
      extra: Partial<SessionEntry>,
    ) => {
      const scope = { agentId, sessionKey: `agent:${agentId}:${name}` };
      replaceSessionEntrySync(scope, { ...profileEntry(name, updatedAt, ada), ...extra });
      return { ...scope, sessionId: name };
    };
    const old = seed("work", "old", 10, { markedUnreadAt: 10 });
    const second = seed("work", "second", 20, { markedUnreadAt: 20 });
    seed("main", "new", 50, {});
    seed("main", "archived", 40, { archivedAt: 40, markedUnreadAt: 40 });
    const hidden = seed("main", "private", 30, {
      visibility: "draft",
      createdActor: actor(bob),
      markedUnreadAt: 30,
    });
    const reply = (scope: typeof second, text: string, timestamp: number) =>
      appendProjectionMessages(scope, { role: "assistant", content: text, timestamp });
    await reply(second, "First", 10);
    await reply(hidden, "Private", 30);
    const client = identifiedClient(ada);
    const read = (overrides: Partial<SessionsListParams> = {}) =>
      listSessions({
        client,
        context,
        request: {
          unreadAgentsOnly: true,
          limit: 1,
          rowMode: "sidebar",
          configuredAgentsOnly: true,
          excludeDock: true,
          ...overrides,
        },
      });
    expect(await read()).toMatchObject({ sessions: [], unreadAgentIds: ["work"], hasMore: false });
    const aggregates = {
      includeOwnerSessionCounts: true,
      activityPulseBoundaries: [0, Date.now() + 1],
    };
    const { ownerSessionCounts, activityPulse } = await read({
      ...aggregates,
      unreadAgentsOnly: false,
    });
    expect(ownerSessionCounts?.length).toBeGreaterThan(0);
    expect(activityPulse?.sessions).toBeGreaterThan(0);
    expect(await read(aggregates)).toMatchObject({
      sessions: [],
      unreadAgentIds: ["work"],
      ownerSessionCounts,
      activityPulse,
    });
    const options = {
      includeAgentActivity: true,
      archived: "all",
      unreadAgentsOnly: false,
    } as const;
    const work = async () =>
      (await read(options)).agentActivity?.find((item) => item.agentId === "work");
    startRun("work-run", second.sessionKey, "work");
    try {
      const page = await read(options);
      expect(page.sessions.map((row) => row.key)).toEqual(["agent:main:new"]);
      expect(page.agentActivity?.find((item) => item.agentId === "main")?.reply).toBeUndefined();
      expect(await work()).toEqual({
        agentId: "work",
        activeKeys: [second.sessionKey],
        reply: { key: second.sessionKey, text: "First", timestamp: 10 },
      });
      expect((await read({ ...options, archived: true })).agentActivity).toEqual([]);
      expect((await read({ ...options, archived: false })).agentActivity).toEqual(
        page.agentActivity,
      );
      const combined = await read({ includeAgentActivity: true, archived: "all" });
      expect(combined).toMatchObject({
        sessions: [],
        unreadAgentIds: ["work"],
        agentActivity: page.agentActivity,
      });
      const personal = await listSessions({
        client: identifiedClient(bob),
        context,
        request: { ...options, involvingMe: true },
      });
      expect(personal.agentActivity?.some((item) => item.agentId === "work")).toBe(false);
      const projection = getSessionRowProjection(context)!;
      const before = projection.materializedCount;
      using sql = vi.spyOn(DatabaseSync.prototype, "prepare");
      expect((await work())?.reply?.text).toBe("First");
      expect(sql).not.toHaveBeenCalled();
      expect(projection.materializedCount).toBe(before);
    } finally {
      clearAgentRunContext("work-run");
    }
    expect((await work())?.activeKeys).toBeUndefined();
    await reply(second, "Second", 20);
    expect((await work())?.reply?.text).toBe("Second");
    const prepares = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect((await read()).unreadAgentIds).toEqual(["work"]);
    expect(prepares).not.toHaveBeenCalled();
    prepares.mockRestore();
    await patchSessionEntryCore(second, () => ({ archivedAt: 55 }));
    expect((await work())?.reply).toBeUndefined();
    expect((await read()).unreadAgentIds).toEqual(["work"]);
    await patchSessionEntryCore(old, () => ({ markedUnreadAt: undefined, lastReadAt: 60 }));
    expect((await read()).unreadAgentIds).toEqual([]);
    await patchSessionEntryCore(old, () => ({ lastActivityAt: 70 }));
    expect((await read()).unreadAgentIds).toEqual(["work"]);
  }));

it("revokes a source-bound audience before the next cached list without using Draft", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const creator = ensureProfileForEmail("acl-creator@example.test").id;
    const selected = ensureProfileForEmail("acl-selected@example.test").id;
    const outsider = ensureProfileForEmail("acl-outsider@example.test").id;
    const rule = {
      agentId: "main",
      channel: "telegram",
      peerId: "-100123",
      profileIds: [selected],
    };
    const config = {
      agents: { entries: { main: {} } },
      gateway: {
        roles: {
          default: "staff",
          definitions: {
            staff: {
              agents: ["main"],
              scopes: ["operator.read", "operator.write"],
              sessions: { others: "write" as const },
            },
          },
        },
      },
      session: { sharing: { accessPolicy: { default: "creator", groups: [rule] } } },
    } satisfies OpenClawConfig;
    setRuntimeConfigSnapshot(config);
    const context = requestContext(config);
    const sessionKey = "agent:main:telegram:group:-100123:topic:7";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey },
      {
        ...profileEntry("confidential", Date.now(), creator),
        visibility: "shared",
        access: { mode: "source" },
      },
    );
    const member = identifiedClient(selected);
    const other = identifiedClient(outsider);
    const own = identifiedClient(creator);
    const read = (client: typeof member) =>
      listSessions({ client, context, request: { archived: "all", limit: 100 } });
    expect((await read(member)).sessions.map((row) => row.key)).toEqual([sessionKey]);
    expect((await read(other)).sessions).toEqual([]);
    // Publish the same-object policy edit through its owner before reusing the list cache.
    rule.profileIds = [];
    setRuntimeConfigSnapshot(config);
    expect((await read(member)).sessions).toEqual([]);
    expect((await read(other)).sessions).toEqual([]);
    expect((await read(own)).sessions.map((row) => row.key)).toEqual([sessionKey]);
    rule.profileIds = [selected];
    setRuntimeConfigSnapshot(config);
    expect((await read(member)).sessions.map((row) => row.key)).toEqual([sessionKey]);
  }));
