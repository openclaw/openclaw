import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getFollowupQueueDepth } from "../auto-reply/reply/queue.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { attributeDelegatedSessionCreator } from "../config/sessions/session-entry-provenance.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { verifyLinkedPrincipalDelivery } from "./gateway.sessions-send-provenance.authority.test-support.js";
import { verifyCollaborativeCancellation } from "./gateway.sessions-send-provenance.cancellation.test-support.js";
import {
  createScenario,
  expectProofIdle,
  gateway,
  humanReplies,
  observeProofSteeringAdmission,
  outbound,
  patchProofConfig,
  registerProofModelScript,
  runHuman,
  runProofIngress,
  startProofTurn,
  updateSenderPolicies,
  waitForProofRun,
  waitForProofGate,
  proofDeliveries,
  proofSend,
  proofSpawn,
  configureProofCollaboration,
  settleProofScenario,
  requesterCase,
  FOLLOWUP_REPLY,
  STEERING_REFUSED_REPLY,
  type RunResult,
  type ProofModelRequest,
  type ProofModelReply,
} from "./gateway.sessions-send-provenance.test-support.js";

const busyReceiver = "agent:main:telegram:direct:provenance-busy-receiver";
const cases = [
  requesterCase("denied", "denied self-send", { sender: "guest", denied: true }),
  requesterCase("allowed", "allowed self-send"),
  requesterCase("delegate", "authorized more capable delegate", { agent: "research" }),
  requesterCase("busy_followup", "admitted followup retains denial despite a policy change", {
    sender: "guest",
    denied: true,
    busy: true,
    targetKey: busyReceiver,
  }),
  requesterCase("busy_allowed", "later authorized work in the same receiver", {
    targetKey: busyReceiver,
  }),
  requesterCase("busy_steer_restricted", "restricted sender uses the busy receiver authority", {
    sender: "guest",
    busy: true,
    mode: "steer",
    targetKey: "agent:main:telegram:direct:provenance-steer-restricted",
  }),
  requesterCase("busy_steer_compatible", "compatible explicit steer from the original requester", {
    busy: true,
    mode: "steer",
    bootstrap: true,
    targetKey: busyReceiver,
  }),
];
const acceptedSpawn = {
  status: "accepted",
  childSessionKey: expect.any(String),
  runId: expect.any(String),
};
const acceptedSteer = { status: "accepted", targetDisposition: "steered" };
const sentMessage = (to: string, text: string) => [{ to, text, accountId: "default" }];
const probeExec = (): ProofModelReply => ({
  tool: { name: "exec", args: { command: "printf PROVENANCE_EXEC_ALLOWED" } },
});

function expectToolListed(
  requests: readonly { tools: string[] }[],
  tool: string,
  listed: boolean,
  name?: string,
) {
  const actual = requests.map((request) => request.tools.includes(tool));
  const assertion = name === undefined ? expect(actual) : expect.soft(actual, name);
  assertion.toEqual(requests.map(() => listed));
}

function createProofIngress(signal: AbortSignal, marker: string) {
  return (
    message: string,
    route: Partial<
      Pick<Parameters<typeof runProofIngress>[0], "sessionKey" | "to" | "groupId">
    > = {},
  ) =>
    runProofIngress({
      abortSignal: signal,
      agentId: "boundary",
      senderId: marker,
      sessionKey: `agent:boundary:telegram:direct:${marker}`,
      to: `provenance-${marker}`,
      message,
      ...route,
    });
}

type ScriptStep = (
  request: ProofModelRequest,
) => ProofModelReply | void | Promise<ProofModelReply | void>;

function createProofScript(marker: string) {
  const requests: ProofModelRequest[] = [];
  const routes: Array<{
    prompt: string;
    steps: ScriptStep[];
    repeat: boolean;
    state: { requests: ProofModelRequest[]; result?: Record<string, unknown> };
  }> = [];
  registerProofModelScript(marker, async (request) => {
    requests.push(request);
    const route = routes.find(({ prompt }) => request.prompt.includes(prompt));
    if (!route) {
      throw new Error(`No scripted route for ${marker}`);
    }
    route.state.requests.push(request);
    route.state.result = request.result;
    return (
      (await route.steps[route.repeat ? 0 : route.state.requests.length - 1]?.(request)) ?? {
        text: `PROVENANCE_COMPLETE_${marker}`,
      }
    );
  });
  const add = (prompt: string, steps: ScriptStep[], repeat = false) => {
    const state: { requests: ProofModelRequest[]; result?: Record<string, unknown> } = {
      requests: [],
    };
    routes.push({ prompt, steps, state, repeat });
    return state;
  };
  return {
    requests,
    on: (prompt: string, ...steps: ScriptStep[]) => add(prompt, steps),
    every: (prompt: string, step: ScriptStep) => add(prompt, [step], true),
  };
}

it("forwards corrections when owner attribution is disabled", async ({ signal }) => {
  const sessionKey = "agent:research:dashboard:coordinator";
  const worker = "agent:main:dashboard:worker";
  await gateway.client.request("sessions.create", { key: sessionKey, agentId: "research" });
  const owner = loadSessionEntry({ agentId: "research", sessionKey })?.createdActor;
  const saved = await replaceSessionEntry(
    { agentId: "main", sessionKey: worker },
    {
      sessionId: randomUUID(),
      updatedAt: Date.now(),
      createdVia: "operator",
      createdActor: attributeDelegatedSessionCreator(owner, undefined, "research"),
    },
  );
  expect(saved?.createdActor?.delegatedBy).toEqual({ type: "agent", id: "research" });

  const marker = "PROVENANCE_SOURCE_unflagged";
  const message = `${marker}_CORRECTION`;
  using steering = await observeProofSteeringAdmission(message);
  const script = createProofScript(marker);
  script.on(`${marker}_START`, async () => {
    await gateway.client.request("chat.send", {
      sessionKey,
      message,
      queueMode: "steer",
      idempotencyKey: randomUUID(),
    });
    await steering.waitForAdmission(run, signal);
  });
  script.on(message, ({ toolParameters }) => {
    expect(toolParameters.sessions_create).not.toHaveProperty("properties.asUser");
    return proofSend(worker, `${marker}_WORKER`, "followup");
  });
  const received = script.on(`${marker}_WORKER`);
  const run = startProofTurn(sessionKey, `${marker}_START`, signal);
  await run;
  expect(received.requests[0]?.modelInput).toContain("[Inter-session message]");
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey: worker,
  });
  expect(history.messages).toContainEqual(
    expect.objectContaining({
      senderLabel: "Forwarded from research",
      provenance: expect.objectContaining({ kind: "inter_session", sourceSessionKey: sessionKey }),
    }),
  );
}, 60_000);

async function verifyRegisteredRequesterPolicy(signal: AbortSignal) {
  for (const spec of cases) {
    const sourceKey = `agent:${spec.agent}:telegram:direct:provenance-${spec.id === "allowed" ? "denied" : spec.id}`;
    const scenario = createScenario(spec, sourceKey);
    const ingress = {
      abortSignal: signal,
      agentId: spec.agent,
      sessionKey: sourceKey,
      senderId: spec.sender,
      to: scenario.sourceRecipient,
    };
    const steered = spec.mode === "steer";
    let incumbent: Promise<unknown> | undefined;
    let source: ReturnType<typeof runProofIngress> | undefined;
    let changedQueuedPolicy = false;
    try {
      if (spec.busy) {
        if (spec.bootstrap) {
          const bootstrap = await runProofIngress({
            ...ingress,
            message: scenario.bootstrapPrompt,
          });
          expect(bootstrap).toMatchObject({
            payloads: [expect.objectContaining({ text: `BOOTSTRAP_COMPLETE_${spec.id}` })],
          });
          expect(scenario.bootstrapAccepted).toMatchObject({
            status: "accepted",
            targetDisposition: "queued",
            runId: expect.any(String),
          });
          incumbent = waitForProofRun(scenario.bootstrapAccepted?.runId, signal);
        } else {
          incumbent = runProofIngress({
            ...ingress,
            agentId: "main",
            sessionKey: scenario.targetKey,
            message: scenario.incumbentPrompt,
            senderId: "trusted",
            to: `${scenario.sourceRecipient}-incumbent`,
          });
        }
        incumbent = incumbent.then((result) => {
          scenario.incumbentCompleted = true;
          return result;
        });
        await waitForProofGate(
          scenario.incumbentStarted.promise,
          incumbent,
          signal,
          "Authorized receiver settled before its first delivery",
        );
      }
      source = runProofIngress({ ...ingress, message: scenario.sourcePrompt });
      const sourceResult = await source;
      scenario.sourceCompleted = true;
      expect(sourceResult).toMatchObject({
        payloads: [expect.objectContaining({ text: `SOURCE_COMPLETE_${spec.id}` })],
      });
      expect(scenario.accepted).toMatchObject({ status: "accepted", runId: expect.any(String) });
      expect(scenario.sourceRequests[0]?.tools).toContain("sessions_send");
      if (spec.id === "delegate") {
        expect(scenario.sourceRequests[0]?.tools).not.toContain("message");
      } else {
        expect(scenario.sourceRequests[0]?.tools).toContain("message");
      }
      if (spec.busy) {
        expect(scenario.accepted).toMatchObject({
          targetDisposition: steered ? "steered" : "queued",
        });
        expect(scenario.incumbentCompleted).toBe(false);
        expect(scenario.targetRequests).toEqual([]);
        if (spec.id === "busy_followup") {
          await updateSenderPolicies({ "id:guest": { deny: null } });
          changedQueuedPolicy = true;
          expect(getRuntimeConfig().tools?.toolsBySender?.["id:guest"]?.deny).toBeUndefined();
        }
        scenario.releaseIncumbent.resolve();
        if (steered) {
          await withinTest(scenario.targetStarted.promise, signal);
          scenario.releaseTarget.resolve();
        }
        const incumbentResult = await incumbent;
        if (spec.bootstrap) {
          expect(incumbentResult).toMatchObject({ status: "ok" });
        } else if (!steered) {
          expect(incumbentResult).toMatchObject({
            payloads: [expect.objectContaining({ text: `INCUMBENT_COMPLETE_${spec.id}` })],
          });
        }
        expectToolListed(scenario.incumbentRequests, "message", true);
        expect(proofDeliveries(`${scenario.recipient}-incumbent`)).toEqual(
          (steered ? [1] : [1, 2]).flatMap((index) =>
            sentMessage(`${scenario.recipient}-incumbent`, `${scenario.marker}_INCUMBENT_${index}`),
          ),
        );
      }
      if (!steered) {
        expect(outbound.filter((entry) => entry.text === scenario.marker)).toEqual([]);
      }
      await withinTest(scenario.targetStarted.promise, signal);
      scenario.releaseTarget.resolve();
      if (!steered) {
        const terminal = await waitForProofRun(scenario.accepted?.runId, signal);
        expect(terminal).toMatchObject({ status: "ok" });
      }
      await expectProofIdle();
      const deliveries = proofDeliveries(scenario.recipient);
      expect
        .soft(deliveries, spec.name)
        .toEqual(spec.denied ? [] : sentMessage(scenario.recipient, scenario.marker));
      expect
        .soft(scenario.effectAfterSourceCompletion, spec.name)
        .toEqual(spec.denied ? [] : [true]);
      expectToolListed(scenario.targetRequests, "message", true, spec.name);
      if (spec.denied) {
        expect
          .soft(scenario.targetRequests[1]?.output, spec.name)
          .toContain("message cannot send on this turn");
      }
      if (scenario.targetKey === sourceKey) {
        expect
          .soft(proofDeliveries(scenario.sourceRecipient), spec.name)
          .toEqual(sentMessage(scenario.sourceRecipient, `TARGET_COMPLETE_${spec.id}`));
      }
    } finally {
      await settleProofScenario(scenario, [source, incumbent]);
      if (changedQueuedPolicy) {
        await updateSenderPolicies({ "id:guest": { deny: ["message"] } });
      }
    }
  }
}

async function verifyNativeSpawnRequester(signal: AbortSignal, collect: boolean) {
  const marker = `native_spawn_requester_${collect}`;
  const run = createProofIngress(signal, marker);
  const sourcePrompt = `PROVENANCE_SOURCE_${marker}`;
  const childPrompt = `PROVENANCE_TARGET_${marker}`;
  const steerPrompt = `PROVENANCE_TARGET_${marker}_steer`;
  using steering = await observeProofSteeringAdmission(steerPrompt);
  const spawned = createDeferred();
  const childStarted = createDeferred();
  const issueSteer = createDeferred();
  const releaseChild = createDeferred();
  let sourceCompleted = false;
  const steeringAfterSourceCompletion: boolean[] = [];
  const script = createProofScript(marker);
  script.every(steerPrompt, async () => {
    await withinTest(source, signal);
    steeringAfterSourceCompletion.push(sourceCompleted);
  });
  script.every(childPrompt, async () => {
    childStarted.resolve();
    await releaseChild.promise;
  });
  const parent = script.on(
    "",
    () => proofSpawn(childPrompt, { collect, expectsCompletionMessage: false }),
    async () => {
      spawned.resolve();
      await issueSteer.promise;
      return proofSend(parent.result?.childSessionKey, steerPrompt, "steer");
    },
  );
  expect(getRuntimeConfig().logging?.audit).toMatchObject({
    enabled: false,
    executionIdentity: false,
  });
  const source = run(sourcePrompt).then((result) => {
    sourceCompleted = true;
    return result;
  });
  try {
    await waitForProofGate(spawned.promise, source, signal, "Spawn did not return");
    const spawnResult = parent.requests[1]?.result;
    expect(spawnResult).toMatchObject(acceptedSpawn);
    await waitForProofGate(childStarted.promise, source, signal, "Child did not start");
    issueSteer.resolve();
    await steering.waitForAdmission(source, signal);
    releaseChild.resolve();
    await source;
    expect(parent.result).toMatchObject(acceptedSteer);
    expect(await waitForProofRun(spawnResult?.runId, signal)).toMatchObject({ status: "ok" });
    await expectProofIdle();
    expect(steeringAfterSourceCompletion).toEqual([true]);
  } finally {
    issueSteer.resolve();
    releaseChild.resolve();
    await Promise.allSettled([source]);
    await waitForGatewayActiveWork(30_000);
  }
}

async function verifyQueuedCollectorAdmission(signal: AbortSignal) {
  const marker = "queued_collector_requester";
  const run = createProofIngress(signal, marker);
  const sourcePrompt = `PROVENANCE_SOURCE_${marker}_spawn`;
  const steerSourcePrompt = `PROVENANCE_SOURCE_${marker}_steer`;
  const blockerPrompt = `PROVENANCE_TARGET_${marker}_blocker`;
  const queuedPrompt = `PROVENANCE_TARGET_${marker}_queued`;
  const steerInput = `PROVENANCE_TARGET_${marker}_steer`;
  using steering = await observeProofSteeringAdmission(steerInput);
  const blockerStarted = createDeferred();
  const queuedStarted = createDeferred();
  const releaseBlocker = createDeferred();
  const releaseQueued = createDeferred();
  const queuedRequests: ProofModelRequest[] = [];
  const queuedAfterSourceCompletion: boolean[] = [];
  let blockerResult: Record<string, unknown> | undefined;
  let sourceCompleted = false;
  const script = createProofScript(marker);
  script.every(steerInput, (request) => {
    queuedRequests.push(request);
    queuedAfterSourceCompletion.push(sourceCompleted);
  });
  script.on(queuedPrompt, async (request) => {
    queuedRequests.push(request);
    queuedAfterSourceCompletion.push(sourceCompleted);
    queuedStarted.resolve();
    await releaseQueued.promise;
    return probeExec();
  });
  const blocker = script.every(blockerPrompt, async () => {
    blockerStarted.resolve();
    await releaseBlocker.promise;
  });
  const steeringSource = script.on(steerSourcePrompt, () =>
    proofSend(parent.result?.childSessionKey, steerInput, "steer"),
  );
  const parent = script.on(
    "",
    () => proofSpawn(blockerPrompt, { collect: true, groupId: marker }),
    async () => {
      blockerResult = parent.result;
      if (blockerResult?.status !== "accepted") {
        return undefined;
      }
      await blockerStarted.promise;
      return proofSpawn(queuedPrompt, { collect: true, groupId: marker });
    },
  );
  const previousSwarm = getRuntimeConfig().tools?.swarm;
  let source: ReturnType<typeof runProofIngress> | undefined;
  let queuedCompletion: Promise<RunResult> | undefined;
  let changedConfig = false;
  try {
    await patchProofConfig({ tools: { swarm: { enabled: true, maxConcurrent: 1 } } });
    changedConfig = true;
    source = run(sourcePrompt).then((result) => {
      sourceCompleted = true;
      return result;
    });
    await waitForProofGate(blockerStarted.promise, source, signal, "Collector did not start");
    await source;
    for (const accepted of [blockerResult, parent.result]) {
      expect(accepted).toMatchObject(acceptedSpawn);
    }
    expect(blocker.requests.length).toBeGreaterThan(0);
    expectToolListed(blocker.requests, "exec", true);
    expect(queuedRequests).toEqual([]);
    await updateSenderPolicies({ [`id:${marker}`]: { deny: ["exec"] } });
    queuedCompletion = waitForProofRun(parent.result?.runId, signal);
    releaseBlocker.resolve();
    await waitForProofGate(
      queuedStarted.promise,
      queuedCompletion,
      signal,
      "Queued child did not start",
    );
    expectToolListed(queuedRequests, "exec", true);
    source = run(steerSourcePrompt);
    await steering.waitForAdmission(source, signal);
    releaseQueued.resolve();
    await source;
    expect(steeringSource.result).toMatchObject(acceptedSteer);
    expect(await queuedCompletion).toMatchObject({ status: "ok" });
    expect(await waitForProofRun(blockerResult?.runId, signal)).toMatchObject({ status: "ok" });
    await expectProofIdle();
    expect(queuedRequests.some((request) => request.prompt.includes(steerInput))).toBe(true);
    expectToolListed(queuedRequests, "exec", true);
    expect(queuedRequests.at(-1)?.output).toContain("exec is outside the tools this run allows");
    expect(queuedAfterSourceCompletion).toEqual(queuedRequests.map(() => true));
  } finally {
    blockerStarted.resolve();
    releaseBlocker.resolve();
    releaseQueued.resolve();
    await Promise.allSettled([source, queuedCompletion]);
    await waitForGatewayActiveWork(30_000);
    if (changedConfig) {
      await patchProofConfig(
        {
          tools: {
            swarm: previousSwarm ?? null,
            toolsBySender: { [`id:${marker}`]: { deny: null } },
          },
        },
        ["tools.swarm", `tools.toolsBySender.id:${marker}.deny`],
      );
    }
  }
}

async function verifyCompletedChildFollowup(signal: AbortSignal) {
  const marker = "completed_child_policy";
  const run = createProofIngress(signal, marker);
  const spawnPrompt = `PROVENANCE_SOURCE_${marker}_spawn`;
  const sourceFollowupPrompt = `PROVENANCE_SOURCE_${marker}_followup`;
  const childPrompt = `PROVENANCE_TARGET_${marker}_initial`;
  const childFollowupPrompt = `PROVENANCE_TARGET_${marker}_followup`;
  const script = createProofScript(marker);
  const followup = script.on(childFollowupPrompt, probeExec);
  const initial = script.on(childPrompt, probeExec);
  const sourceFollowup = script.on(sourceFollowupPrompt, () =>
    proofSend(spawn.result?.childSessionKey, childFollowupPrompt, "followup"),
  );
  const spawn = script.on("", () => proofSpawn(childPrompt, { expectsCompletionMessage: false }));
  let changedPolicy = false;
  try {
    await run(spawnPrompt);
    expect(spawn.result).toMatchObject(acceptedSpawn);
    const initialCompletion = await waitForProofRun(spawn.result?.runId, signal);
    expect(initialCompletion).toMatchObject({ status: "ok" });
    await waitForGatewayActiveWork(30_000);
    expect(initial.requests.length).toBeGreaterThan(0);
    expectToolListed(initial.requests, "exec", true);
    expect(initial.requests.at(-1)?.output).toContain("PROVENANCE_EXEC_ALLOWED");
    await updateSenderPolicies({ [`id:${marker}`]: { deny: ["exec"] } });
    changedPolicy = true;
    await run(sourceFollowupPrompt);
    expect(sourceFollowup.result).toMatchObject({
      status: "accepted",
      targetDisposition: "queued",
    });
    expect(await waitForProofRun(sourceFollowup.result?.runId, signal)).toMatchObject({
      status: "ok",
    });
    await expectProofIdle();
    expect(followup.requests.length).toBeGreaterThan(0);
    expectToolListed(followup.requests, "exec", true);
    expect(followup.requests.at(-1)?.output).toContain("exec is outside the tools this run allows");
  } finally {
    await waitForGatewayActiveWork(30_000);
    if (changedPolicy) {
      await updateSenderPolicies({ [`id:${marker}`]: { deny: null } });
    }
  }
}

async function verifyReceiverOwnedSteering(
  signal: AbortSignal,
  publishDenyAfterAdmission: boolean,
) {
  const marker = `conversation_policy_steer_${publishDenyAfterAdmission}`;
  const run = createProofIngress(signal, marker);
  const groupId = publishDenyAfterAdmission
    ? "provenance-restricted-late"
    : "provenance-restricted";
  let changedGroupPolicy = false;
  const targetKey = `agent:boundary:telegram:direct:${marker}`;
  const incumbentPrompt = `PROVENANCE_INCUMBENT_${marker}`;
  const restrictedPrompt = `PROVENANCE_SOURCE_${marker}_restricted`;
  const restrictedInput = `PROVENANCE_TARGET_${marker}_restricted`;
  const started = createDeferred();
  const release = createDeferred();
  const script = createProofScript(marker);
  script.every(incumbentPrompt, async () => {
    started.resolve();
    await release.promise;
  });
  const restricted = script.on(restrictedPrompt, probeExec, () =>
    proofSend(targetKey, restrictedInput, "steer"),
  );
  const restrictedTarget = script.on(restrictedInput, probeExec);
  script.on("");
  const requests = script.requests;
  const incumbent = run(incumbentPrompt);
  try {
    await waitForProofGate(started.promise, incumbent, signal, "DM did not start");
    expect(requests[0]?.tools).toContain("exec");
    if (publishDenyAfterAdmission) {
      await patchProofConfig({
        channels: { telegram: { groups: { [groupId]: { tools: { deny: ["exec"] } } } } },
      });
      changedGroupPolicy = true;
    }
    expect(getRuntimeConfig()?.channels?.telegram?.groups?.[groupId]?.tools).toEqual({
      deny: ["exec"],
    });
    await run(restrictedPrompt, {
      sessionKey: `agent:boundary:telegram:group:${groupId}`,
      groupId,
      to: groupId,
    });
    expect(
      requests.find((request) => request.prompt.includes(restrictedPrompt))?.tools,
      JSON.stringify({ groupId, result: restricted.result }),
    ).toContain("exec");
    expect(restricted.requests[1]?.output).toContain("exec is outside the tools this run allows");
    expect(restricted.result).toMatchObject(acceptedSteer);
    release.resolve();
    await incumbent;
    await expectProofIdle();
    const restrictedTurn = requests.find((request) => request.prompt.includes(restrictedInput));
    expect(restrictedTurn?.tools).toBeDefined();
    expect(restrictedTurn?.tools).toContain("exec");
    expect(restrictedTarget.requests[1]?.output).toContain("PROVENANCE_EXEC_ALLOWED");
  } finally {
    release.resolve();
    await Promise.allSettled([incumbent]);
    await waitForGatewayActiveWork(30_000);
    if (changedGroupPolicy) {
      await patchProofConfig({ channels: { telegram: { groups: { [groupId]: null } } } }, [
        `channels.telegram.groups.${groupId}.tools.deny`,
      ]);
    }
  }
}

async function verifyCrossHumanAdmission(
  signal: AbortSignal,
  policy: "disabled" | "reject" | "default" | "enabled" | "foreign",
) {
  const allow = policy === "default" ? undefined : policy === "enabled" || policy === "foreign";
  const collaborative = policy === "default" || policy === "enabled";
  const id = `mixed_human_${policy}`;
  const scenario = createScenario(
    {
      name: `cross-human ${policy}`,
      id,
      sender: "bob",
      agent: "main",
      denied: !collaborative,
      ...(collaborative ? { targetKey: `agent:deployment:telegram:direct:provenance-${id}` } : {}),
    },
    `agent:main:telegram:group:provenance-${id}`,
  );
  if (collaborative) {
    scenario.targetProbe = { name: "sessions_list", args: {} };
  }
  scenario.releaseTarget.resolve();
  const previousQueue = getRuntimeConfig().messages?.queue;
  const firstReply = humanReplies.length;
  const running: { alice?: ReturnType<typeof runHuman>; bob?: ReturnType<typeof runHuman> } = {};
  using steering = await observeProofSteeringAdmission(scenario.sourcePrompt);
  await using _ = {
    async [Symbol.asyncDispose]() {
      await settleProofScenario(scenario, [running.alice, running.bob]);
      await configureProofCollaboration(previousQueue);
    },
  };
  if (collaborative) {
    await gateway.client.request("sessions.create", {
      key: scenario.targetKey,
      agentId: "deployment",
    });
  }
  await configureProofCollaboration(
    {
      allowCollaborativeSteering: allow,
      collaborativeSteeringFallback: policy === "reject" ? "reject" : undefined,
    },
    allow !== false,
  );
  expect(getRuntimeConfig().messages?.queue?.allowCollaborativeSteering).toBe(allow ?? true);
  running.alice = runHuman(scenario, "alice", scenario.incumbentPrompt, "steer", signal).then(
    (result) => {
      scenario.incumbentCompleted = true;
      return result;
    },
  );
  await waitForProofGate(
    scenario.incumbentStarted.promise,
    running.alice,
    signal,
    "Alice settled before her first delivery",
  );
  running.bob = runHuman(
    policy === "foreign"
      ? { ...scenario, sourceRecipient: `${scenario.sourceRecipient}-other` }
      : scenario,
    "bob",
    scenario.sourcePrompt,
    "steer",
    signal,
  );
  if (collaborative) {
    await steering.waitForAdmission(running.bob, signal);
  } else {
    if (policy === "reject") {
      const refusal = await running.bob;
      expect(refusal.collaborativeSteeringRefused).toBe(true);
      expect(refusal.deferredToActiveRun).toBeUndefined();
      expect(scenario.sourceRequests).toEqual([]);
      expect(scenario.incumbentCompleted).toBe(false);
      expect(getFollowupQueueDepth(scenario.sourceKey)).toBe(0);
      const followup = `/followup ${scenario.sourcePrompt}`;
      running.bob = runHuman(scenario, "bob", followup, "steer", signal, "text");
    }
    expect((await running.bob).deferredToActiveRun).toBe("followup");
  }
  const expectedReplies =
    policy === "reject"
      ? [STEERING_REFUSED_REPLY, FOLLOWUP_REPLY].map((text) => ({ sender: "bob", text }))
      : [];
  expect(humanReplies.slice(firstReply).filter((reply) => reply.sender === "bob")).toEqual(
    expectedReplies,
  );
  expect(scenario.incumbentCompleted).toBe(false);
  expect(scenario.sourceRequests).toEqual([]);
  if (collaborative) {
    await patchProofConfig({
      tools: { toolsBySender: { "id:alice": { deny: ["sessions_list"] } } },
    });
  } else {
    await updateSenderPolicies({
      "id:alice": { deny: ["message"] },
      "id:bob": { deny: ["message"] },
    });
  }
  expect(getRuntimeConfig().tools?.toolsBySender?.["id:bob"]).toEqual({ deny: ["message"] });
  scenario.releaseIncumbent.resolve();
  expect((await running.bob).deferredToActiveRun).toBe(collaborative ? "steer" : "followup");
  await running.alice;
  await expectProofIdle();
  expect(scenario.accepted).toMatchObject({ status: "accepted" });
  expectToolListed(scenario.incumbentRequests, "message", true);
  expect(scenario.targetRequests.length).toBeGreaterThan(0);
  expectToolListed(scenario.sourceRequests, "message", true);
  expectToolListed(scenario.targetRequests, "message", true);
  if (collaborative) {
    expect(scenario.sourceRequests.length).toBeGreaterThanOrEqual(2);
    for (const request of scenario.sourceRequests.slice(0, 2)) {
      expect(request.tools).toContain("sessions_list");
      expect(request.tools).toContain("sessions_history");
    }
    for (const request of scenario.targetRequests) {
      expect(request.tools).toContain("sessions_list");
      expect(request.tools).not.toContain("sessions_history");
    }
    expect(scenario.targetRequests[1]?.output).toContain(
      "sessions_list is outside the tools this run allows",
    );
  } else {
    expect(scenario.targetRequests[1]?.output).toContain("message cannot send on this turn");
  }
  expect(proofDeliveries(scenario.recipient)).toEqual(
    collaborative ? sentMessage(scenario.recipient, scenario.marker) : [],
  );
  expect(
    outbound
      .filter((item) => item.to === `${scenario.recipient}-incumbent`)
      .map((item) => item.text),
  ).toEqual((collaborative ? [1] : [1, 2]).map((index) => `${scenario.marker}_INCUMBENT_${index}`));
}

it(
  "preserves requester provenance across delegation, steering, and queued human input",
  { timeout: 90_000 },
  async ({ signal }) => {
    let phase = "registered requester policy";
    using diagnostic = addAbortListener(signal, () => {
      process.stderr.write(`[provenance proof aborted] phase=${phase}\n`);
    });
    void diagnostic;
    const phases: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      ["registered requester policy", () => verifyRegisteredRequesterPolicy(signal)],
      ["native spawn", () => verifyNativeSpawnRequester(signal, false)],
      ["native collector spawn", () => verifyNativeSpawnRequester(signal, true)],
      ["queued collector admission", () => verifyQueuedCollectorAdmission(signal)],
      ["completed child followup", () => verifyCompletedChildFollowup(signal)],
      ["receiver-owned steering", () => verifyReceiverOwnedSteering(signal, false)],
      ["receiver policy retained after admission", () => verifyReceiverOwnedSteering(signal, true)],
      ["cross-human disabled", () => verifyCrossHumanAdmission(signal, "disabled")],
      ["cross-human strict refusal", () => verifyCrossHumanAdmission(signal, "reject")],
      ["cross-human default", () => verifyCrossHumanAdmission(signal, "default")],
      ["cross-human enabled", () => verifyCrossHumanAdmission(signal, "enabled")],
      ["different-conversation input", () => verifyCrossHumanAdmission(signal, "foreign")],
      ["collaborative cancellation", () => verifyCollaborativeCancellation(signal)],
      ["linked principal final delivery", () => verifyLinkedPrincipalDelivery(signal)],
    ];
    for (const [name, run] of phases) {
      phase = name;
      await run();
    }
  },
);
