// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import {
  createQueueSettings,
  createQueueTestRun,
} from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { getExistingFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import * as sqliteEntry from "../../config/sessions/session-accessor.sqlite-entry.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import * as sessionWorker from "../../config/sessions/session-transcript-worker-resources.js";
import { withExecRequestTurn } from "../../infra/exec-request-context.js";
import { enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
import {
  beginSessionEffect,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  beginSessionControllerSourceInjection,
  claimSessionControllerTask,
  isSessionControllerSourceQueued,
  retireSessionControllerInput,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  trackSessionControllerSourceWork,
} from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
  registerRpcSource,
} from "../../sessions/session-controller.rpc-sources.js";
import { onSessionRunStopped } from "../../sessions/session-run-stopped.js";
import type { OperatorScope } from "../operator-scopes.js";
import { isInputPaused } from "../queued-chat-input-admission.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "../server/ws-connection/authenticated-request-dispatch.test-support.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import {
  roleClient,
  rolePolicyConfig,
  sharingPolicyClient,
} from "../session-sharing.test-utils.js";
import { captureChatAbortAuthority } from "./chat-abort-authorization.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { createActiveRun } from "./chat.abort.test-helpers.js";
import { sessionAbortHandlers } from "./sessions-abort.js";
import { revocableAuthority } from "./sessions.abort-lifecycle.test-support.js";

useChatAbortRegistryFixture();
const key = "agent:main:queued-stop";
const sessionId = "original-stop-session";
const ownedFollowups: ReturnType<typeof createQueueTestRun>[] = [];
const readQueue = () =>
  getExistingFollowupQueue(key, ownedFollowups[0]?.controllerInput?.mailbox.owner.target);
const aborted = (run: ReturnType<typeof createActiveRun>) => run.input.abortSignal.aborted;
afterEach(async () => {
  const inputs = ownedFollowups.splice(0).flatMap((run) => run.controllerInput ?? []);
  for (const input of inputs) {
    retireSessionControllerInput(input);
  }
  await Promise.allSettled(inputs.map((input) => input.settlement.promise));
});

async function setup(
  params: { clearQueued?: true; pauseQueued?: true; runId?: string } = { clearQueued: true },
  options: {
    roleScopes?: readonly OperatorScope[];
    activeState?: "running" | "preparing";
    startedBy?: string;
  } = {},
) {
  const { roleScopes, activeState = "running" } = options;
  const client = roleClient("view", "queued-stop-owner");
  client.connId = "queued-stop-connection";
  client.connect.scopes = ["operator.sessions.write"];
  const cfg = { ...getRuntimeConfig(), ...rolePolicyConfig() };
  if (roleScopes) {
    cfg.gateway!.roles!.definitions.view!.scopes = [...roleScopes];
  }
  setRuntimeConfigSnapshot(cfg);
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: key },
    {
      sessionId,
      updatedAt: 1,
      createdActor: {
        type: "human",
        source: "profile",
        id: client.authenticatedUserProfile!.profileId,
      },
    },
  );
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  const source = (runId: string, queued = false) => {
    const run = createActiveRun(key, {
      runId,
      queued,
      agentId: "main",
      sessionId,
      owner: { connId: options.startedBy ?? client.connId },
    });
    registerRpcSource(runId, run);
    return run;
  };
  const active = source("active", activeState === "preparing");
  if (activeState === "preparing") {
    active.adapter.kind = "agent";
  }
  active.input.abortSignal.addEventListener(
    "abort",
    () => {
      const claim = active.input.claim;
      claim?.operation?.complete();
      if (claim) {
        releaseSessionControllerClaim(claim);
      }
    },
    { once: true },
  );
  const queued = source("queued", true);
  const authority = revocableAuthority("original queue authority revoked");
  const respond = vi.fn();
  const stop = () =>
    handleGatewayRequest({
      req: gatewayRequest("ui-stop", "sessions.abort", { key, ...params }),
      client,
      context,
      respond,
      isWebchatConnect: () => false,
      sessionMutationCommitGuard: authority.assertCurrent,
      extraHandlers: { "sessions.abort": sessionAbortHandlers["sessions.abort"]! },
    });
  return {
    client,
    context,
    active,
    queued,
    respond,
    stop,
    revocationError: authority.error,
    revoke: authority.revoke,
  };
}

async function expectAuthorityRevocation(fixture: Awaited<ReturnType<typeof setup>>) {
  const failure = await fixture.stop().catch((error: unknown) => error);
  if (!(failure instanceof AggregateError)) {
    throw new Error("Expected cancellation and persistence failures", { cause: failure });
  }
  expect(failure.errors).toContain(fixture.revocationError);
}

function followup(
  prompt: string,
  targetSessionId = sessionId,
  agentId = "main",
  sessionKey = key,
  admissionSessionId?: string,
) {
  const run = createQueueTestRun({ prompt });
  ownedFollowups.push(run);
  Object.assign(run.run, { agentId, sessionKey, sessionId: targetSessionId });
  run.admissionSessionId = admissionSessionId;
  const settled = vi.fn();
  run.turnAdoptionLifecycle = { admission: "cancel-only", onAdopted: () => {}, onSettled: settled };
  enqueueFollowupRun(sessionKey, run, createQueueSettings(), "none", undefined, false);
  return { run, settled };
}

it("Stop all (clearQueued) clears owned lane entries through their signals and preserves foreign work", async () => {
  const fixture = await setup();
  const foreign = createActiveRun(key, {
    runId: "foreign",
    queued: true,
    agentId: "main",
    sessionId: "previous-incarnation",
    owner: { connId: fixture.client.connId },
  });
  registerRpcSource("foreign", foreign);
  const ownFollowup = followup("owned");
  const foreignFollowup = followup("foreign", "previous-incarnation");
  const queue = readQueue();
  const lane = "test:sessions-abort-queue-authority";
  const enteredGate = createEnteredGate();
  const blocker = enqueueCommandInLane(lane, enteredGate.wait);
  await enteredGate.entered;
  const activeTask = vi.fn(async () => "active");
  const queuedTask = vi.fn(async () => "queued");
  const foreignTask = vi.fn(async () => "foreign");
  const maintenanceTask = vi.fn(async () => "maintenance");
  const queuedTasks = [
    enqueueCommandInLane(lane, activeTask, { abortSignal: fixture.active.input.abortSignal }),
    enqueueCommandInLane(lane, queuedTask, { abortSignal: fixture.queued.input.abortSignal }),
    enqueueCommandInLane(lane, foreignTask, { abortSignal: foreign.input.abortSignal }),
    enqueueCommandInLane(lane, maintenanceTask),
  ];
  const settled = Promise.allSettled(queuedTasks);
  try {
    await fixture.stop();
    expect(fixture.respond.mock.calls[0]?.slice(0, 3)).toEqual([
      true,
      { ok: true, abortedRunId: "queued", status: "aborted" },
      undefined,
    ]);
    expect([fixture.active, fixture.queued, foreign].map(aborted)).toEqual([true, true, false]);
    expect(getRpcSource("foreign")).toBe(foreign);
    expect(ownFollowup.settled).toHaveBeenCalledOnce();
    expect(foreignFollowup.settled).not.toHaveBeenCalled();
    expect(readQueue()).toBe(queue);
    expect(queue?.items).toEqual([foreignFollowup.run]);
    expect(queue?.abortController.signal.aborted).toBe(false);
    expect(getQueueSize(lane)).toBe(3);
    expect(activeTask).not.toHaveBeenCalled();
    expect(queuedTask).not.toHaveBeenCalled();
    enteredGate.release();
    await blocker;
    expect((await settled).map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(foreignTask).toHaveBeenCalledOnce();
    expect(maintenanceTask).toHaveBeenCalledOnce();
  } finally {
    enteredGate.release();
    await Promise.allSettled([blocker, ...queuedTasks]);
  }
});

it.each([
  { activeState: "running", queuedAgent: false },
  { activeState: "preparing", queuedAgent: false },
  { activeState: "running", queuedAgent: true },
  { activeState: "preparing", queuedAgent: true },
] as const)(
  "Stop without clearQueued ends $activeState work and keeps queued input (agent RPC: $queuedAgent)",
  async ({ activeState, queuedAgent }) => {
    const fixture = await setup({}, { activeState });
    if (queuedAgent) {
      fixture.queued.adapter.kind = "agent";
    }
    const admission =
      activeState === "preparing"
        ? await beginSessionEffect({
            target: expectDefined(fixture.active.input.target, "preparing target"),
            sourceInput: fixture.active.input,
            producer: "agent-rpc",
          })
        : undefined;
    const ownFollowup = followup("owned");
    const gate = activeState === "preparing" ? createEnteredGate() : undefined;
    const preparation = gate?.wait();
    if (gate && preparation) {
      trackSessionControllerSourceWork(fixture.active.input, preparation);
      fixture.active.input.abortSignal.addEventListener("abort", () => gate.release(), {
        once: true,
      });
      await gate.entered;
    }
    const stops: unknown[] = [];
    const unsubscribe = onSessionRunStopped((event) => stops.push(event));
    try {
      await fixture.stop();
      expect(fixture.respond.mock.calls[0]?.slice(0, 2)).toEqual([
        true,
        { ok: true, abortedRunId: "active", status: "aborted" },
      ]);
      expect([fixture.active, fixture.queued].map(aborted)).toEqual([true, false]);
      expect(stops).toMatchObject([{ runIds: ["active"], wholeChat: true, keptQueued: true }]);
      expect(getRpcSource("queued")).toBe(fixture.queued);
      expect(ownFollowup.settled).not.toHaveBeenCalled();
      expect(readQueue()?.items).toEqual([ownFollowup.run]);
    } finally {
      unsubscribe();
      gate?.release();
      admission?.release();
      await preparation;
      await admission?.released;
    }
  },
);

const readEntry = () => loadSessionEntry({ agentId: "main", sessionKey: key });
const readPausedAt = () => {
  const entry = readEntry();
  return entry?.queuePausedAt ?? Object.values(entry?.queuePausedFor ?? {})[0];
};

it("can start a held message in its original dispatch context after Stop", async () => {
  const fixture = await setup({ pauseQueued: true });
  const identity = {
    ...getRpcSourceIdentity(fixture.queued),
    runId: "queued",
    ownerConnId: fixture.client.connId,
  };
  await withExecRequestTurn({ identity }, async () => {
    await fixture.stop();
    expect(fixture.queued.input.paused).toBe(true);
    await expect(withExecRequestTurn({ identity }, async () => "started")).resolves.toBe("started");
  });
});

it("Stop with pauseQueued holds the waiting messages", async () => {
  const fixture = await setup({ pauseQueued: true });
  await fixture.stop();
  expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
  expect([fixture.active, fixture.queued].map(aborted)).toEqual([true, false]);
  expect(fixture.queued.input.paused).toBe(true);
  expect(readPausedAt()).toEqual(expect.any(Number));
});

it.each([
  { runId: "active", stops: true },
  { runId: "already-finished", stops: false },
  { runId: "queued", stops: false },
])("Stop with pauseQueued for run $runId pauses only while that run is active", async (run) => {
  const fixture = await setup({ pauseQueued: true, runId: run.runId });
  await fixture.stop();
  expect(fixture.respond.mock.calls[0]?.[1]).toMatchObject({ queuePaused: run.stops });
  expect(aborted(fixture.active)).toBe(run.stops);
  expect(fixture.queued.input.paused).toBe(run.stops ? true : undefined);
  expect(aborted(fixture.queued)).toBe(false);
  expect(readPausedAt() !== undefined).toBe(run.stops);
});

it("Stop with pauseQueued for a run in another chat leaves this chat alone", async () => {
  const fixture = await setup({ pauseQueued: true, runId: "elsewhere" });
  const elsewhere = createActiveRun("agent:main:dashboard:elsewhere", {
    runId: "elsewhere",
    agentId: "main",
    sessionId: "elsewhere-session",
    owner: { connId: fixture.client.connId },
  });
  registerRpcSource("elsewhere", elsewhere);
  await fixture.stop();
  expect([fixture.active, fixture.queued, elsewhere].map(aborted)).toEqual([false, false, false]);
  expect(fixture.queued.input.paused).toBeUndefined();
  expect(readPausedAt()).toBeUndefined();
});

it("Stop with pauseQueued holds a steer the stopped reply did not take", async () => {
  const fixture = await setup({ pauseQueued: true });
  const { input } = fixture.queued;
  input.policy = { ...input.policy, mode: "steer" };
  const injection = beginSessionControllerSourceInjection(input);
  expect(await injection.admit()).toBe(true);
  await fixture.stop();
  injection.finish(false);
  expect(isSessionControllerSourceQueued(input)).toBe(true);
  expect(input.paused).toBe(true);
});

it.each([{ pauseQueued: true as const }, {}])(
  "Stop says whether the queue is paused only when asked to pause it: %j",
  async (params) => {
    const fixture = await setup(params);
    await fixture.stop();
    const [ok, payload] = fixture.respond.mock.calls[0] ?? [];
    expect(ok).toBe(true);
    expect(payload?.queuePaused).toBe(params.pauseQueued);
    expect(readPausedAt() !== undefined).toBe(params.pauseQueued === true);
  },
);

it("Stop with pauseQueued saves the pause for messages that are not in the queue yet", async () => {
  const fixture = await setup({ pauseQueued: true });
  retireSessionControllerInput(fixture.queued.input);
  await fixture.queued.input.settlement.promise;
  await fixture.stop();
  expect(fixture.respond.mock.calls[0]?.slice(0, 2)).toEqual([
    true,
    { ok: true, abortedRunId: "active", status: "aborted", queuePaused: true },
  ]);
  expect(readPausedAt()).toEqual(expect.any(Number));
});

it("Stop with pauseQueued cancels a message that is still being prepared", async () => {
  const fixture = await setup({ pauseQueued: true });
  fixture.queued.adapter.foregroundInput = true;
  fixture.queued.input.phase = "preparing";
  await fixture.stop();
  expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
  expect([fixture.active, fixture.queued].map(aborted)).toEqual([true, true]);
});

it("Stop with pauseQueued releases the messages again when the pause cannot be saved", async () => {
  const fixture = await setup({ pauseQueued: true });
  fixture.active.input.abortSignal.addEventListener("abort", fixture.revoke, { once: true });
  await fixture.stop().catch(() => undefined);
  await vi.waitFor(() => expect(fixture.queued.input.paused).toBeUndefined());
  expect(readPausedAt()).toBeUndefined();
});

it("Stop with pauseQueued succeeds without the pause when the disk is full", async () => {
  const fixture = await setup({ pauseQueued: true });
  const save = vi
    .spyOn(sqliteEntry, "patchSessionEntryCore")
    .mockRejectedValue(
      Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }),
    );
  try {
    await fixture.stop();
    expect(save).toHaveBeenCalledOnce();
  } finally {
    save.mockRestore();
  }
  const [ok, payload] = fixture.respond.mock.calls[0] ?? [];
  expect(ok).toBe(true);
  expect(payload).toMatchObject({ ok: true, queuePaused: false });
  expect(aborted(fixture.active)).toBe(true);
  expect(fixture.queued.input.paused).toBeUndefined();
  expect(readPausedAt()).toBeUndefined();
});

it.each([
  { caller: "another writer", manages: false },
  { caller: "the session owner", manages: true },
])(
  "Stop with pauseQueued by $caller holds the same messages after a restart",
  async ({ manages }) => {
    const fixture = await setup({ pauseQueued: true });
    const other = roleClient("write", "other-writer");
    other.connId = "other-connection";
    const [writer, colleague] = manages ? [fixture.client, other] : [other, fixture.client];
    writer.connect.scopes = ["operator.write"];
    writer.internal = { ...writer.internal, authenticatedOperator: true };
    const profileId = writer.authenticatedUserProfile!.profileId;
    const colleagueId = colleague.authenticatedUserProfile!.profileId;
    await patchSessionEntryCore({ agentId: "main", sessionKey: key }, () => ({
      visibility: "shared",
    }));
    const startedBy = (id: string) =>
      createTestOperatorAuthority({ profileId: id, canonicalIdentity: null, scopes: [] });
    for (const run of [fixture.active, fixture.queued]) {
      run.adapter.initiatingPersonalOperator = startedBy(profileId);
      Object.assign(run.adapter, { requester: { connectionId: writer.connId } });
    }
    const { mailbox, policy, target } = fixture.queued.input;
    const [foreign, unknown] = [{ initiatingPersonalOperator: startedBy(colleagueId) }, {}].map(
      (adapter) => {
        const input = reserveSessionControllerSource(mailbox.owner.id, { target, policy, adapter });
        input.phase = "waiting";
        input.sentByChat = true;
        expect(isSessionControllerSourceQueued(input)).toBe(true);
        return input;
      },
    );
    const respond = vi.fn();
    await handleGatewayRequest({
      req: gatewayRequest("writer-stop", "sessions.abort", { key, pauseQueued: true }),
      client: writer,
      context: fixture.context,
      respond,
      isWebchatConnect: () => false,
      extraHandlers: { "sessions.abort": sessionAbortHandlers["sessions.abort"]! },
    });
    const [ok, payload] = respond.mock.calls[0] ?? [];
    expect({ ok, queuePaused: payload?.queuePaused }).toEqual({ ok: true, queuePaused: true });
    const live = [fixture.queued.input, foreign, unknown].map((input) => input?.paused === true);
    expect(live).toEqual([true, false, manages]);
    const saved = readEntry();
    const savedBefore = Date.now() - 60_000;
    const restored = [profileId, colleagueId, undefined].map((sender) =>
      isInputPaused(saved, savedBefore, sender),
    );
    expect(restored).toEqual(live);
    expect(isInputPaused(saved, Date.now() + 1, profileId)).toBe(false);
  },
);

it.each([{ signedIn: true }, { signedIn: false }])(
  "Stop with pauseQueued never holds someone else's message: %j",
  async ({ signedIn }) => {
    const fixture = await setup({ pauseQueued: true });
    const { client, queued } = fixture;
    if (signedIn) {
      client.internal = { ...client.internal, authenticatedOperator: true };
    }
    const foreign = createActiveRun(key, {
      runId: "foreign",
      queued: true,
      agentId: "main",
      sessionId,
      owner: { connId: "another-connection" },
    });
    registerRpcSource("foreign", foreign);
    const { mailbox, policy, target } = queued.input;
    const restored = reserveSessionControllerSource(mailbox.owner.id, {
      target,
      policy,
      adapter: {
        initiatingPersonalOperator: createTestOperatorAuthority({
          profileId: roleClient("write", "other-writer").authenticatedUserProfile!.profileId,
          canonicalIdentity: null,
          scopes: [],
        }),
      },
    });
    restored.phase = "waiting";
    restored.sentByChat = true;
    await fixture.stop();
    expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
    expect(fixture.respond.mock.calls[0]?.[1]).toMatchObject({ queuePaused: signedIn });
    expect([fixture.active, queued, foreign].map(aborted)).toEqual([true, false, false]);
    expect([queued.input.paused, foreign.input.paused, restored.paused]).toEqual([
      signedIn || undefined,
      undefined,
      undefined,
    ]);
    expect(readEntry()?.queuePausedAt).toBeUndefined();
    expect(Object.keys(readEntry()?.queuePausedFor ?? {})).toEqual(
      signedIn ? [client.authenticatedUserProfile!.profileId] : [],
    );
  },
);

it.each([
  { name: "the run belongs to someone else", params: {}, startedBy: "another-connection" },
  {
    name: "it names a run without its chat",
    params: { runId: "active", key: undefined },
    startedBy: undefined,
  },
  {
    name: "it also clears the queue",
    params: { clearQueued: true as const },
    startedBy: undefined,
  },
])("a refused Stop with pauseQueued holds nothing when $name", async ({ params, startedBy }) => {
  const fixture = await setup({ pauseQueued: true, ...params }, { startedBy });
  await fixture.stop();
  expect(fixture.respond.mock.calls[0]?.[0]).toBe(false);
  expect([fixture.active, fixture.queued].map(aborted)).toEqual([false, false]);
  expect(fixture.queued.input.paused).toBeUndefined();
  expect(readPausedAt()).toBeUndefined();
});

it("Stop without clearQueued preserves an agent request waiting for compaction", async () => {
  const fixture = await setup({}, { activeState: "preparing" });
  const target = expectDefined(fixture.active.input.target, "compacting target");
  const gate = createEnteredGate();
  const mutation = runSessionMutation({
    target,
    kind: "compaction",
    policy: "preempt",
    preempt: { activeRun: "abort-if-abortable", waitingInputs: "keep", cause: "compact" },
    run: gate.wait,
  });
  await gate.entered;
  const run = vi.fn(async () => {});
  const preparation = beginSessionEffect({
    target,
    sourceInput: fixture.active.input,
    producer: "agent-rpc",
    signal: fixture.active.input.abortSignal,
  }).then(async (admission) => {
    try {
      await admission.run(run);
    } finally {
      admission.release();
    }
  });
  const settled = Promise.allSettled([preparation]);
  try {
    await fixture.stop();
    expect(fixture.respond.mock.calls[0]?.slice(0, 2)).toEqual([
      true,
      { ok: true, abortedRunId: null, status: "no-active-run" },
    ]);
    expect([fixture.active, fixture.queued].map(aborted)).toEqual([false, false]);
    expect(getRpcSource("active")).toBe(fixture.active);
    expect(run).not.toHaveBeenCalled();
    gate.release();
    await mutation;
    expect(await settled).toEqual([{ status: "fulfilled", value: undefined }]);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    gate.release();
    await Promise.allSettled([mutation, preparation]);
  }
});

it.each([
  { caller: "narrow", incarnation: "current", scopes: ["operator.sessions.write"] },
  { caller: "key-only owner", incarnation: "current", scopes: ["operator.sessions.write"] },
  { caller: "narrow", incarnation: "replaced", scopes: ["operator.sessions.write"] },
  { caller: "nonowner", incarnation: "current", scopes: ["operator.sessions.write"] },
  { caller: "revoked", incarnation: "current", scopes: ["operator.sessions.write"] },
  { caller: "ordinary", incarnation: "current", scopes: ["operator.read", "operator.write"] },
  {
    caller: "admin",
    incarnation: "current",
    scopes: ["operator.read", "operator.write", "operator.admin"],
  },
] as const)(
  "checks the $incarnation resident incarnation for the $caller browser while the ordinary session store pool is held",
  async ({ caller, incarnation, scopes }) => {
    const fixture = await setup({}, { roleScopes: scopes });
    const cfg = fixture.context.getRuntimeConfig();
    const scope = { sessionKey: key, agentId: "main" };
    await patchSessionEntryCore(scope, () => ({ lifecycleRevision: "stop-original" }));
    const projection = await createSessionRowProjection({ cfg });
    using resources = new DisposableStack();
    resources.defer(() => projection.dispose());
    await projection.ensureMaterialized();
    const resident = expectDefined(
      projection.exactSharingTarget(cfg, { agentId: "main", key }),
      "resident Stop target",
    );
    expect(resident.entry.sessionId).toBe(sessionId);
    expect(resident.entry.lifecycleRevision).toBe("stop-original");
    expect(resident.entry.createdActor?.id).toBe(
      fixture.client.authenticatedUserProfile?.profileId,
    );
    expect(projection.readSource({ agentId: "main", key })).toMatchObject({
      path: resident.storePath,
      databaseIdentity: expect.any(String),
      databaseBirthtime: expect.any(String),
    });
    const context = bindSessionRowProjection(fixture.context, () => projection);
    const authority = new AbortController();
    const client = Object.assign(
      createOperatorWsClient(),
      caller === "nonowner" ? roleClient("view", "other-stop-requester") : fixture.client,
    );
    client.connect.scopes = [...scopes];
    client.internal = {
      ...client.internal,
      authenticatedOperator: true,
      authenticatedControlUi: true,
      operatorAccessAuthority: {
        signal: authority.signal,
        assertCurrent: () => authority.signal.throwIfAborted(),
      },
      ...(caller === "admin" ? { controlUiAdmin: true as const } : {}),
    };
    expect(client.preparedSessionProfile?.profileId).toBe(
      client.authenticatedUserProfile?.profileId,
    );
    let phase: "admission" | "handler" = "admission";
    const harness = createDispatchTestHarness({
      connId: client.connId,
      buildRequestContext: () => context,
      extraHandlers: {
        "sessions.abort": (options) => {
          expect(captureChatAbortAuthority(options).narrow).toBe(
            scopes.some((value) => value === "operator.sessions.write"),
          );
          if (caller === "revoked") {
            authority.abort(new Error("Fixture access revoked"));
          }
          phase = "handler";
          if (incarnation === "replaced") {
            replaceSessionEntrySync(scope, {
              ...resident.entry,
              lifecycleRevision: "stop-successor",
            });
          }
          return sessionAbortHandlers["sessions.abort"]!(options);
        },
      },
    });
    const signalled = Promise.withResolvers<void>();
    fixture.active.input.abortSignal.addEventListener("abort", () => signalled.resolve(), {
      once: true,
    });
    using preparations = vi.spyOn(sessionWorker, "prepareSessionStoreCandidatesInWorker");
    const store = await holdOrdinaryStore(resident.storePath);
    let ordinaryDone = false;
    const ordinary = store.done.then(() => {
      ordinaryDone = true;
    });
    preparations.mockClear();
    const done = harness.dispatcher.dispatch(
      requestFrame(
        "stop",
        "sessions.abort",
        caller === "key-only owner" ? { key } : { key, userInitiated: true },
      ),
      client,
    );
    try {
      const outcome = await Promise.race([
        done.then(() => "settled"),
        signalled.promise.then(() => "signalled"),
        store.blocked.then(() => "blocked"),
      ]);
      expect(outcome).not.toBe("blocked");
      expect(ordinaryDone).toBe(false);
      expect(preparations).not.toHaveBeenCalled();
      expect(aborted(fixture.queued)).toBe(false);
      expect(getRpcSource("queued")).toBe(fixture.queued);
      if (caller === "revoked") {
        expect(phase).toBe("handler");
        expect(aborted(fixture.active)).toBe(false);
        expect(client.invalidated).toBe(true);
        return;
      }
      if (incarnation === "current" && caller !== "nonowner") {
        expect(aborted(fixture.active)).toBe(true);
      }
      store.release();
      const response = await harness.awaitResponseFrame("stop");
      if (caller === "nonowner") {
        expect(phase).toBe("admission");
        expect(response.ok).toBe(false);
        expect(response.error?.code).toBe("INVALID_REQUEST");
        expect(aborted(fixture.active)).toBe(false);
        return;
      }
      if (incarnation === "replaced") {
        expect(response.ok).toBe(false);
        expect(response.error?.message).toMatch(/session changed/i);
        expect(aborted(fixture.active)).toBe(false);
        expect(aborted(fixture.queued)).toBe(false);
        return;
      }
      expect(response.error).toBeUndefined();
      expect(response).toMatchObject({
        ok: true,
        payload: { status: "aborted", abortedRunId: "active" },
      });
      expect(aborted(fixture.active)).toBe(true);
      expect(aborted(fixture.queued)).toBe(false);
    } finally {
      store.release();
      await Promise.all([done, ordinary]);
    }
  },
);

async function holdOrdinaryStore(storePath: string) {
  const held = createEnteredGate();
  const blocked = createEnteredGate();
  const { pool } = sessionWorker.sessionStoreLane;
  const run = pool.run.bind(pool);
  let first = true;
  const spy = vi.spyOn(pool, "run").mockImplementation(async (input, options) => {
    if (!options?.pointRead) {
      const gate = first ? held : blocked;
      first = false;
      await gate.wait();
    }
    return run(input, options);
  });
  const ordinary = sessionWorker.prepareSessionStoreCandidatesInWorker({ storePath });
  const release = () => {
    spy.mockRestore();
    held.release();
    blocked.release();
  };
  try {
    await held.waitForEntry(ordinary, "ordinary store read did not enter");
    return { blocked: blocked.entered, release, done: ordinary };
  } catch (error) {
    release();
    throw error;
  }
}

it.each(["participant", "a different starter", "session owner"] as const)(
  "checks exact browser Stop for %s while an ordinary store read is held",
  async (caller) => {
    const fixture = await setup({});
    const cfg = fixture.context.getRuntimeConfig();
    const role = cfg.gateway!.roles!.definitions.invited!;
    role.sessions.maxInvitedAccess = "send";
    role.scopes = ["operator.read"];
    const participant = roleClient("invited", "invited-sender");
    participant.connect.scopes = ["operator.read"];
    const profileId = participant.authenticatedUserProfile!.profileId;
    const scope = { agentId: "main", sessionKey: key };
    await patchSessionEntryCore(scope, () => ({ visibility: "shared" }));
    const ownerId = fixture.client.authenticatedUserProfile!.profileId;
    addSessionMember(scope, { identityId: profileId, access: "send", addedBy: ownerId });
    fixture.active.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
      profileId: caller === "a different starter" ? ownerId : profileId,
      canonicalIdentity: null,
      scopes: [],
    });
    const client = Object.assign(
      createOperatorWsClient(),
      caller === "session owner" ? fixture.client : participant,
    );
    client.internal = {
      ...client.internal,
      authenticatedOperator: true,
      authenticatedControlUi: true,
    };
    const chat = caller !== "session owner";
    const method = chat ? "chat.abort" : "sessions.abort";
    const harness = createDispatchTestHarness({
      connId: client.connId,
      buildRequestContext: () => fixture.context,
      extraHandlers: {
        [method]: (options) => {
          if (chat) {
            expect(captureChatAbortAuthority(options).requester.participationOnly).toBe(true);
            return handleChatAbortRequest(options);
          }
          return sessionAbortHandlers["sessions.abort"]!(options);
        },
      },
    });
    const store = await holdOrdinaryStore(fixture.active.input.target!.storeScope);
    const signal = Promise.withResolvers<void>();
    fixture.active.input.abortSignal.addEventListener("abort", () => signal.resolve(), {
      once: true,
    });
    const done = harness.dispatcher.dispatch(
      requestFrame(
        "stop",
        method,
        chat ? { sessionKey: key, runId: "active", userInitiated: true } : { key, runId: "active" },
      ),
      client,
    );
    try {
      expect(
        await Promise.race([
          store.blocked.then(() => "blocked"),
          signal.promise.then(() => "signal"),
          done.then(() => "settled"),
        ]),
      ).toBe(caller === "a different starter" ? "settled" : "signal");
      expect(aborted(fixture.queued)).toBe(false);
      expect(aborted(fixture.active)).toBe(caller !== "a different starter");
      store.release();
      const response = await harness.awaitResponseFrame("stop");
      if (caller === "a different starter") {
        expect(response).toMatchObject({ ok: false, error: { message: "unauthorized" } });
      } else {
        expect(response).toMatchObject({
          ok: true,
          payload: chat
            ? { aborted: true, runIds: ["active"] }
            : { status: "aborted", abortedRunId: "active" },
        });
      }
    } finally {
      store.release();
      await Promise.all([done, store.done]);
    }
  },
);

it.each([
  ["native Stop", "sessions.abort", { key, userInitiated: true }, "active"],
  [
    "exact chat Stop",
    "chat.abort",
    { sessionKey: key, runId: "active", userInitiated: true },
    "active",
  ],
  [
    "withdrawal",
    "chat.abort",
    { sessionKey: key, runId: "queued", discardPendingInput: true },
    "queued",
  ],
  ["inferred exact run", "sessions.abort", { runId: "queued" }, "queued"],
  [
    "native withdrawal",
    "chat.abort",
    { sessionKey: key, runId: "queued", discardPendingInput: true },
    "queued",
  ],
  ["whole chat clear", "chat.abort", { sessionKey: key }, "queued"],
] as const)(
  "admits an owner's %s with a parked roster snapshot and bounded store reads",
  async (kind, method, stopParams, target) => {
    const fixture = await setup({});
    const client = Object.assign(createOperatorWsClient(), fixture.client);
    client.connect.scopes = ["operator.read", "operator.sessions.write"];
    if (kind !== "native Stop" && kind !== "native withdrawal") {
      client.internal = {
        ...client.internal,
        authenticatedOperator: true,
        authenticatedControlUi: true,
      };
    }
    const held = createEnteredGate();
    const harness = createDispatchTestHarness({
      connId: client.connId,
      buildRequestContext: () => fixture.context,
      extraHandlers: {
        "sessions.subscribe": async ({ respond }) => {
          respond(true);
          await held.wait();
        },
        health: ({ respond }) => respond(true),
        "chat.abort": handleChatAbortRequest,
        "sessions.abort": sessionAbortHandlers["sessions.abort"]!,
      },
    });
    const calls: Promise<unknown>[] = [];
    const dispatch = (id: string, rpcMethod: string, params = {}) => {
      calls.push(harness.dispatcher.dispatch(requestFrame(id, rpcMethod, params), client));
      return harness.awaitResponseFrame(id);
    };
    const receipt =
      "discardPendingInput" in stopParams
        ? expectDefined(
            await stageSessionPendingInput(
              { agentId: "main", sessionKey: key, sessionId },
              {
                runId: "queued",
                message: {
                  role: "user",
                  content: "queued prompt",
                  timestamp: 1,
                  idempotencyKey: "queued:user",
                },
                requestFingerprint: "f".repeat(64),
                assertCurrent: () => {},
              },
            ),
            "expected accepted input custody",
          )
        : undefined;
    let store: Awaited<ReturnType<typeof holdOrdinaryStore>> | undefined;
    try {
      for (let i = 0; i < 4; i++) {
        expect(await dispatch(`snapshot-${i}`, "sessions.subscribe", { limit: 1 })).toMatchObject({
          ok: true,
        });
      }
      if (kind !== "native Stop") {
        store = await holdOrdinaryStore(fixture[target].input.target!.storeScope);
      }
      const cancelled = Promise.withResolvers<void>();
      fixture[target].input.abortSignal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      });
      const parked = dispatch("parked", "sessions.subscribe", { limit: 1 });
      const stop = dispatch("stop", method, stopParams);
      expect(await dispatch("marker", "health")).toMatchObject({ ok: true });
      const deadline = performance.now() + 30_001;
      using clock = vi.spyOn(performance, "now").mockReturnValue(deadline);
      void clock;
      await dispatch("wake", "health");
      expect(await parked).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      if (store) {
        expect(
          await Promise.race([
            store.blocked.then(() => "ordinary store"),
            cancelled.promise.then(() => "cancelled"),
            stop.then((response) => (response.ok ? "response" : response.error)),
          ]),
        ).toBe("cancelled");
        if (receipt) {
          expect(
            await Promise.race([stop, store.blocked.then(() => "ordinary store")]),
          ).toMatchObject({ ok: true });
        }
        store.release();
      }
      expect(await stop).toMatchObject({
        ok: true,
        payload:
          method === "sessions.abort"
            ? { ok: true, status: "aborted", abortedRunId: target }
            : {
                ok: true,
                aborted: true,
                runIds:
                  kind === "whole chat clear"
                    ? expect.arrayContaining(["active", "queued"])
                    : [target],
              },
      });
      expect(aborted(fixture.active)).toBe(target === "active" || kind === "whole chat clear");
      expect(aborted(fixture.queued)).toBe(target === "queued");
    } finally {
      held.release();
      store?.release();
      await Promise.allSettled([...calls, store?.done]);
      receipt?.finish("cancelled", "failed");
      await receipt?.settled?.();
    }
  },
);

it("applies an earlier browser queue clear before a later plain Stop can start the follow-up", async () => {
  const fixture = await setup({});
  const client = Object.assign(createOperatorWsClient(), fixture.client);
  client.internal = {
    ...client.internal,
    authenticatedOperator: true,
    authenticatedControlUi: true,
  };
  const harness = createDispatchTestHarness({
    connId: client.connId,
    buildRequestContext: () => fixture.context,
    extraHandlers: sessionAbortHandlers,
  });
  const store = await holdOrdinaryStore(fixture.active.input.target!.storeScope);
  const persistence = Promise.withResolvers<void>();
  fixture.queued.adapter.projectSessionTerminalPersistence = persistence.promise;
  let starts = 0;
  const admission = claimSessionControllerTask(fixture.queued.input, (claim) => {
    starts++;
    releaseSessionControllerClaim(claim);
  }).then(
    () => "started",
    () => "cancelled",
  );
  expect(starts).toBe(0);
  const dispatch = (id: string, params: Record<string, unknown>) =>
    harness.dispatcher.dispatch(requestFrame(id, "sessions.abort", { key, ...params }), client);
  let clearResponded = false;
  void harness.awaitResponseFrame("clear").then(() => {
    clearResponded = true;
  });
  const clear = dispatch("clear", { clearQueued: true });
  const stop = dispatch("stop", { userInitiated: true });
  try {
    const outcome = await Promise.race([admission, store.blocked.then(() => "blocked")]);
    const replacement = createActiveRun(key, {
      runId: "replacement",
      sessionId,
      agentId: "main",
      queued: true,
      owner: { connId: client.connId },
    });
    registerRpcSource("replacement", replacement);
    store.release();
    expect(await harness.awaitResponseFrame("stop")).toMatchObject({ ok: true });
    expect(clearResponded).toBe(false);
    persistence.resolve();
    await Promise.all([clear, stop]);
    expect.soft(outcome).toBe("cancelled");
    expect.soft(starts).toBe(0);
    expect.soft(fixture.active.adapter.abortDiagnosticReason).toBe("rpc");
    expect.soft(aborted(replacement)).toBe(false);
    expect(await harness.awaitResponseFrame("clear")).toMatchObject({
      ok: true,
      payload: { status: "aborted", abortedRunId: "queued" },
    });
  } finally {
    persistence.resolve();
    store.release();
    await Promise.all([clear, stop, store.done]);
  }
});

it.each([false, true])("Stop during a pending steer honors clearQueued=%s", async (clearQueued) => {
  const fixture = await setup(clearQueued ? { clearQueued } : {});
  const injection = beginSessionControllerSourceInjection(fixture.queued.input);
  try {
    expect(await injection.admit()).toBe(true);
    fixture.active.input.abortSignal.addEventListener("abort", () => injection.finish(false), {
      once: true,
    });
    await fixture.stop();
    expect(aborted(fixture.active)).toBe(true);
    expect(aborted(fixture.queued)).toBe(clearQueued);
    if (!clearQueued) {
      expect(getRpcSource("queued")).toBe(fixture.queued);
    }
  } finally {
    injection.finish(false);
  }
});

it.each([true, false])(
  "broad research Stop preserves main's work sharing a bare session key (persisted=%s)",
  async (persisted) => {
    const sharedKey = "shared";
    const researchSessionId = "research-shared";
    const cfg = {
      ...getRuntimeConfig(),
      agents: {
        entries: { main: {}, research: {} },
        ownership: "explicit" as const,
        defaults: { ...getRuntimeConfig().agents?.defaults, systemAgent: { agentId: "research" } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    if (persisted) {
      await upsertSessionEntryCore(
        { agentId: "research", sessionKey: "agent:research:shared" },
        { sessionId: researchSessionId, updatedAt: 1 },
      );
    }
    const foreign = followup("main", "main-shared", "main", sharedKey);
    const owned = followup("research", researchSessionId, "research", sharedKey);
    const otherIncarnation = followup(
      "research",
      "research-previous",
      "research",
      sharedKey,
      "research-next",
    );
    const respond = vi.fn();
    await handleGatewayRequest({
      req: gatewayRequest("research-shared-stop", "sessions.abort", {
        key: sharedKey,
        clearQueued: true,
      }),
      client: sharingPolicyClient({ scopes: ["operator.admin"] }),
      context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
      respond,
      isWebchatConnect: () => false,
      extraHandlers: sessionAbortHandlers,
    });
    expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0])).toBe(true);
    expect.soft(foreign.run.queueAbortSignal?.aborted, "main follow-up must survive").toBe(false);
    expect.soft(foreign.settled).not.toHaveBeenCalled();
    expect(owned.settled).toHaveBeenCalledOnce();
    expect(otherIncarnation.settled).toHaveBeenCalledOnce();
    expect
      .soft(
        getExistingFollowupQueue(sharedKey, foreign.run.controllerInput?.mailbox.owner.target)
          ?.items,
        "main follow-up must remain queued",
      )
      .toEqual([foreign.run]);
  },
);

it.each(["session", "source"] as const)(
  "narrow clearQueued does not adopt %s changed by an earlier Stop callback",
  async (change) => {
    const fixture = await setup();
    const original = followup("original");
    const queue = expectDefined(readQueue(), "captured queue");
    fixture.queued.input.abortSignal.addEventListener(
      "abort",
      () => {
        if (change === "session") {
          original.run.run.sessionId = "successor-session";
        } else {
          fixture.revoke();
        }
      },
      { once: true },
    );
    if (change === "source") {
      await expectAuthorityRevocation(fixture);
    } else {
      await fixture.stop();
    }
    expect([fixture.queued, fixture.active].map(aborted)).toEqual([true, change !== "source"]);
    expect(original.settled).not.toHaveBeenCalled();
    expect(readQueue()?.items).toEqual([original.run]);
    expect(queue.abortController.signal.aborted).toBe(false);
    if (change === "source") {
      expect(fixture.respond).not.toHaveBeenCalled();
    } else {
      expect(fixture.respond).toHaveBeenCalledOnce();
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
    }
  },
);

it("stops detached pending source cancellation after authority revocation", async () => {
  const fixture = await setup();
  const first = followup("first");
  const second = followup("second");
  first.settled.mockImplementation(() => {
    fixture.revoke();
    throw new Error("cleanup callback failed");
  });
  await expectAuthorityRevocation(fixture);
  expect([fixture.queued, fixture.active].map(aborted)).toEqual([true, false]);
  expect(first.settled).toHaveBeenCalledOnce();
  expect(second.settled).not.toHaveBeenCalled();
  await expect(first.run.controllerInput!.settlement.promise).rejects.toThrow(
    "cleanup callback failed",
  );
  expect(readQueue()?.items).toEqual([second.run]);
  expect(fixture.respond).not.toHaveBeenCalled();
});
