// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import {
  createQueueSettings,
  createQueueTestRun,
} from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { getExistingFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
import {
  beginSessionEffect,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  beginSessionControllerSourceInjection,
  retireSessionControllerInput,
  releaseSessionControllerClaim,
  trackSessionControllerSourceWork,
} from "../../sessions/session-controller.mailbox.js";
import { getRpcSource, registerRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  roleClient,
  rolePolicyConfig,
  sharingPolicyClient,
} from "../session-sharing.test-utils.js";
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
  params: { clearQueued?: true } = { clearQueued: true },
  activeState: "running" | "preparing" = "running",
) {
  const client = roleClient("view", "queued-stop-owner");
  client.connId = "queued-stop-connection";
  client.connect.scopes = ["operator.sessions.write"];
  const cfg = { ...getRuntimeConfig(), ...rolePolicyConfig() };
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
      owner: { connId: client.connId },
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
    const fixture = await setup({}, activeState);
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
    try {
      await fixture.stop();
      expect(fixture.respond.mock.calls[0]?.slice(0, 2)).toEqual([
        true,
        { ok: true, abortedRunId: "active", status: "aborted" },
      ]);
      expect([fixture.active, fixture.queued].map(aborted)).toEqual([true, false]);
      expect(getRpcSource("queued")).toBe(fixture.queued);
      expect(ownFollowup.settled).not.toHaveBeenCalled();
      expect(readQueue()?.items).toEqual([ownFollowup.run]);
    } finally {
      gate?.release();
      admission?.release();
      await preparation;
      await admission?.released;
    }
  },
);

it("Stop without clearQueued preserves an agent request waiting for compaction", async () => {
  const fixture = await setup({}, "preparing");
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
