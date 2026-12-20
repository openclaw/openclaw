import { createHash } from "node:crypto";
import { lstat, writeFile, rename } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, relative, sep } from "node:path";
import { setTimeout as batchDelay } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { rankForward, type DecisionInput } from "../../scripts/qa/chaos-claw/lineage-planner.ts";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { renderAssistantFormatFailureCopy } from "../agents/failover/assistant-request-failure-copy.js";
import * as announceOutput from "../agents/subagents/announce/subagent-announce-output.js";
import { PROVISIONAL_KILL_RECONCILIATION_MS } from "../agents/subagents/registry/subagent-registry-helpers.js";
import { subscribeSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { countPendingDescendantRuns } from "../agents/subagents/registry/subagent-registry-read.js";
import * as sweepKill from "../agents/subagents/registry/subagent-registry-sweep-kill.js";
import {
  getSubagentRunByRunId,
  prepareSubagentRunsByRunIds,
  resetSubagentRegistryForTests,
  testing as subagentRegistryTesting,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { owesRequesterCompletion } from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import * as sessionReconciliation from "../agents/subagents/registry/subagent-session-reconciliation.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { sessionControllerMailboxes } from "../sessions/session-controller.mailbox.js";
import { formatProviderRejectionMarkdown } from "../shared/provider-rejection-text.js";
import {
  createSubagentStopFixture,
  findSubagentRecords,
  subagentToolCallEvents,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";

vi.mock("../agents/subagents/announce/subagent-announce-output.js", { spy: true });
vi.mock("../agents/subagents/registry/subagent-registry-sweep-kill.js", { spy: true });
vi.mock("../agents/subagents/registry/subagent-session-reconciliation.js", { spy: true });

const parentPrompt = "Run the exact Stop then kept-child follow-up proof.";
const stoppedTask = "Hold this first child execution until it is stopped.";
const followupTask = "Finish this successor execution with the required success marker.";
const stoppedResult = "STOPPED_RUN_MUST_NOT_DELIVER";
const successorResult = "AFTER_STOP_OK";
const deletedTask = "Pause until this child session is deleted.";
const siblingTask = "Finish the sibling task after the other child is retired.";
const siblingResult = "AFTER_RETIREMENT_OK";
const pauseNotice = "Paused awaiting continuation.";
const spawnReceipts = (body: string) =>
  findSubagentRecords(
    JSON.parse(body) as unknown,
    (record) => typeof record.childSessionKey === "string" && typeof record.runId === "string",
  ).map((record) => ({
    runId: record.runId as string,
    sessionKey: record.childSessionKey as string,
  }));

type ModelHandler = (
  body: string,
  request: IncomingMessage,
  response: ServerResponse,
  sequence: number,
) => Promise<boolean>;

async function startScriptedModel(handle: ModelHandler) {
  let responseSequence = 0;
  const server = await startOpenAiResponsesModelServer({
    modelId: "stop-proof",
    bindError: "Expected subagent model server address",
    onRequest: async (request, response) => {
      try {
        const body = await readRequestText(request);
        responseSequence += 1;
        if (
          isCompletionCheckRequest(body) ||
          !(await handle(body, request, response, responseSequence))
        ) {
          writeOpenAiResponsesText(response, {
            text: "NO_REPLY",
            messageId: `fallback_${responseSequence}`,
            responseId: `fallback_response_${responseSequence}`,
          });
        }
      } catch (error) {
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" });
        }
        response.end(JSON.stringify({ error: { message: String(error) } }));
      }
    },
  });
  return { url: `${server.baseUrl}/v1`, close: server.close };
}

async function holdUntilStopped(
  request: IncomingMessage,
  response: ServerResponse,
  started: () => void,
) {
  const stopped = createDeferred();
  started();
  request.once("aborted", () => stopped.resolve());
  response.once("close", () => stopped.resolve());
  await stopped.promise;
  writeOpenAiResponsesText(response, {
    text: stoppedResult,
    messageId: "stopped_child_late_result",
    responseId: "stopped_child_late_result_response",
  });
}

function modelActions(response: ServerResponse, sequence: number) {
  const tool = (name: string, args: Record<string, unknown>) => {
    writeOpenAiResponsesSse(response, subagentToolCallEvents(name, args, sequence));
    return true;
  };
  return {
    tool,
    spawn: (task: string, extras: Record<string, unknown> = {}) =>
      tool("sessions_spawn", { task, context: "isolated", cleanup: "keep", ...extras }),
    pause: () => tool("sessions_yield", { waitFor: "message" }),
    reply: (text: string, id?: string) => {
      writeOpenAiResponsesText(response, {
        text,
        messageId: id ?? `requester_delivery_${sequence}`,
        responseId: id ? `${id}_response` : `requester_delivery_response_${sequence}`,
      });
      return true;
    },
  };
}

type ChildReceipt = { runId: string; sessionKey: string };

function startRetirementModel(kind: "active" | "paused" | "delete" | "stop") {
  const followup = kind === "active" || kind === "paused";
  const active = kind === "active" || kind === "stop";
  const task = kind === "delete" ? deletedTask : stoppedTask;
  const result = followup ? successorResult : siblingResult;
  const source = createDeferred<ChildReceipt>();
  const successor = createDeferred<{ runId: string }>();
  const started = createDeferred();
  const retire = createDeferred();
  const yieldParent = createDeferred();
  const delivered = createDeferred();
  const counts = { delivered: 0, retired: 0 };
  let turn = 0;
  return {
    source: source.promise,
    successor: successor.promise,
    started: started.promise,
    delivered: delivered.promise,
    retire: retire.resolve,
    yieldParent: yieldParent.resolve,
    counts,
    release: followup ? yieldParent.resolve : retire.resolve,
    handle: async (...[body, request, response, sequence]: Parameters<ModelHandler>) => {
      const { tool, spawn, pause, reply } = modelActions(response, sequence);
      const spawnChild = (childTask: string) =>
        spawn(childTask, followup || active ? { completionTarget: "parent" } : {});
      if (!body.includes(parentPrompt)) {
        if (body.includes(followup ? followupTask : siblingTask)) {
          return reply(result, followup ? "stop_followup_successor" : "retirement_sibling_result");
        }
        if (!body.includes(task)) {
          return false;
        }
        if (active) {
          await holdUntilStopped(request, response, started.resolve);
          return true;
        }
        started.resolve();
        return body.includes("function_call_output") ? false : pause();
      }
      if (body.includes(stoppedResult) || body.includes(pauseNotice)) {
        counts.retired += 1;
        return false;
      }
      if (body.includes(result)) {
        counts.delivered += 1;
        delivered.resolve();
        return reply(followup ? "PARENT_RECEIVED_SUCCESSOR" : "PARENT_RECEIVED_SIBLING");
      }
      turn += 1;
      if (turn === 1) {
        return spawnChild(task);
      }
      const children = spawnReceipts(body);
      if (followup && !children[0]) {
        throw new Error("Parent transport did not retain the child spawn receipt");
      }
      if (turn === 2) {
        const child = children[0];
        if (!child) {
          throw new Error("Parent did not retain the retired-child spawn receipt");
        }
        source.resolve(child);
        if (!followup) {
          return spawnChild(siblingTask);
        }
        await retire.promise;
        return tool("sessions", { action: "stop", ...child });
      }
      const retired = followup ? children[0]! : await source.promise;
      if (turn === 3) {
        if (followup) {
          return tool("sessions_send", {
            sessionKey: retired.sessionKey,
            mode: "followup",
            timeoutSeconds: 0,
            message: followupTask,
          });
        }
        const child = children.find((entry) => entry.runId !== retired.runId);
        if (!child) {
          throw new Error("Parent did not retain the sibling spawn receipt");
        }
        successor.resolve(child);
        await retire.promise;
        return active ? tool("sessions", { action: "stop", ...retired }) : pause();
      }
      if (turn === 4 && followup) {
        const [accepted] = findSubagentRecords(
          JSON.parse(body) as unknown,
          (record) =>
            record.status === "accepted" &&
            record.targetDisposition === "queued" &&
            typeof record.runId === "string",
        );
        if (!accepted) {
          throw new Error("Parent did not retain the queued follow-up receipt");
        }
        successor.resolve({ runId: accepted.runId as string });
        await yieldParent.promise;
      }
      return turn === 4 && (followup || active) ? pause() : false;
    },
  };
}

const onlyChildTask = "Hold the only child of a yielded parent until it ends.";
const resolvedCohortMarker = "ended without a result";

const awaitedChildTask = "Hold the awaited child of a finished parent turn until it is stopped.";

function startChildModel(
  tasks: readonly string[],
  parentYields = true,
  child: "hold" | "pause" | "interactive" = "hold",
) {
  const spawnedChildren = createDeferred<{ runId: string; sessionKey: string }[]>();
  const childrenStarted = tasks.map(() => createDeferred());
  const continued = createDeferred();
  const continuations: string[] = [];
  let parentRequestCount = 0;
  return {
    children: spawnedChildren.promise,
    childrenStarted: Promise.all(childrenStarted.map((started) => started.promise)),
    continued: continued.promise,
    continuations: () => [...continuations],
    handle: async (...[body, request, response, sequence]: Parameters<ModelHandler>) => {
      const { spawn, pause, reply } = modelActions(response, sequence);
      if (!body.includes(parentPrompt)) {
        const index = tasks.findIndex((task) => body.includes(task));
        if (index < 0) {
          return false;
        }
        const started = childrenStarted[index]!;
        if (child !== "pause") {
          await holdUntilStopped(request, response, () => started.resolve());
          return true;
        }
        started.resolve();
        return body.includes("function_call_output") ? false : pause();
      }
      if (body.includes(stoppedResult)) {
        throw new Error("A stopped child result reached its requester");
      }
      const isContinuation =
        parentYields && tasks.length === 1
          ? body.includes(resolvedCohortMarker)
          : parentRequestCount > tasks.length;
      if (isContinuation) {
        continuations.push(body);
        continued.resolve();
        return reply(
          tasks.length > 1
            ? "PARENT_RECEIVED_STOPPED_PAIR"
            : parentYields
              ? "PARENT_RECEIVED_RESOLVED_COHORT"
              : "PARENT_RECEIVED_STOPPED_CHILD",
        );
      }
      parentRequestCount += 1;
      if (parentRequestCount <= tasks.length) {
        return spawn(
          tasks[parentRequestCount - 1]!,
          child === "interactive" ? { visible: true } : {},
        );
      }
      if (parentRequestCount === tasks.length + 1) {
        const spawned = spawnReceipts(body);
        if (!spawned[0] || (tasks.length > 1 && spawned.length !== tasks.length)) {
          throw new Error("Parent did not retain every child spawn receipt");
        }
        spawnedChildren.resolve(tasks.length === 1 ? [spawned[0]] : spawned);
        return parentYields ? pause() : reply("PARENT_AWAITS_CHILD");
      }
      return false;
    },
  };
}

type ProofClient = Awaited<
  ReturnType<Awaited<ReturnType<typeof createSubagentStopFixture>>["start"]>
>["client"];
async function startParentTurn(client: ProofClient, runId: string) {
  await vi.waitFor(
    () =>
      expect(
        client.request("chat.send", {
          sessionKey: `agent:main:${runId}`,
          message: parentPrompt,
          idempotencyKey: runId,
          deliver: false,
        }),
      ).resolves.toMatchObject({ runId, status: "started" }),
    { timeout: 30_000 },
  );
}

async function waitForRun(
  runId: string,
  matches: (row: SubagentRunRecord) => boolean,
  acceptRemoval = false,
) {
  const reached = createDeferred();
  const observe = () => {
    const row = getSubagentRunByRunId(runId);
    if (row ? matches(row) : acceptRemoval) {
      reached.resolve();
    }
  };
  const stop = subscribeSubagentRunChanges("persistence", observe);
  try {
    observe();
    await reached.promise;
  } finally {
    stop();
  }
}

const waitForRunOrRemoval = (runId: string, matches: (row: SubagentRunRecord) => boolean) =>
  waitForRun(runId, matches, true);

async function sweepPastKillReconciliation() {
  const sweepAt = Date.now() + PROVISIONAL_KILL_RECONCILIATION_MS;
  const clock = vi.spyOn(Date, "now").mockReturnValue(sweepAt);
  try {
    await subagentRegistryTesting.sweepOnceForTests();
  } finally {
    clock.mockRestore();
  }
}

const waitForAgent = (client: ProofClient, runId: string) =>
  expect(client.request("agent.wait", { runId, timeoutMs: 30_000 })).resolves.toMatchObject({
    status: "ok",
  });
const abortChild = (client: ProofClient, child: { runId: string; sessionKey: string }) =>
  expect(
    client.request("sessions.abort", { key: child.sessionKey, runId: child.runId }),
  ).resolves.toMatchObject({ ok: true, status: "aborted" });
const deleteChild = (client: ProofClient, key: string) =>
  expect(client.request("sessions.delete", { key })).resolves.toMatchObject({
    ok: true,
    deleted: true,
  });

async function withProof(
  script: { handle: ModelHandler; release?: () => void },
  label: string,
  run: (client: ProofClient) => Promise<void>,
  onEvent?: Parameters<Awaited<ReturnType<typeof createSubagentStopFixture>>["start"]>[0],
) {
  const model = await startScriptedModel(script.handle);
  const { state, start } = await createSubagentStopFixture(label, model.url);
  const gateway = await start(onEvent);
  await gateway.server.startupSettled;
  try {
    await run(gateway.client);
  } finally {
    script.release?.();
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: `${label} proof complete` });
    await state.cleanup();
    await model.close();
  }
}

function owedControllerInputs(runId: string) {
  return [...sessionControllerMailboxes()].flatMap((mailbox) =>
    mailbox.entries.filter(
      (input) => input.phase !== "consumed" && input.sourceTurnId?.includes(runId) === true,
    ),
  );
}

afterEach(async () => {
  await resetSubagentRegistryForTests({ persist: false });
});

it.each([
  { kind: "duplicate", finding: "The shipment arrives Friday.", expected: undefined },
  {
    kind: "correction",
    finding: "The carrier corrected the arrival date to Monday.",
    expected: "Correction: The shipment arrives Monday.",
  },
])("handles a late successful child with a $kind", async ({ kind, finding, expected }) => {
  const task = "Hold the original carrier check until the parent has answered.";
  const initialAnswer = "The shipment arrives Friday.";
  const release = createDeferred();
  const spawned = createDeferred<ChildReceipt>();
  const finalMessages: string[] = [];
  let parentRequests = 0;
  const label = `subagent-late-success-${kind}`;
  const parentRunId = `${label}-parent`;
  const sessionKey = `agent:main:${parentRunId}`;
  const handle: ModelHandler = async (body, _request, response, sequence) => {
    const { spawn, reply } = modelActions(response, sequence);
    if (!body.includes(parentPrompt)) {
      if (!body.includes(task)) {
        return false;
      }
      await release.promise;
      return reply(finding);
    }
    if (body.includes("A completed subagent task is ready for parent review.")) {
      expect(body).toContain(initialAnswer);
      expect(body).toContain(finding);
      const offersSilence = body.includes("this result changes nothing they need to know");
      return reply(expected ?? (offersSilence ? "NO_REPLY" : "The original check also finished."));
    }
    if (++parentRequests === 1) {
      return spawn(task);
    }
    const [child] = spawnReceipts(body);
    if (!child) {
      throw new Error("Parent did not retain the original child spawn receipt");
    }
    spawned.resolve(child);
    return reply(initialAnswer);
  };

  await withProof(
    { handle, release: release.resolve },
    label,
    async (client) => {
      await startParentTurn(client, parentRunId);
      const child = await spawned.promise;
      await waitForAgent(client, parentRunId);
      await vi.waitFor(() => expect(finalMessages).toEqual([initialAnswer]));
      release.resolve();
      await waitForAgent(client, child.runId);
      await waitForRun(child.runId, (row) => row.delivery?.status === "delivered");
      expect(finalMessages).toEqual(expected ? [initialAnswer, expected] : [initialAnswer]);
    },
    (event) => {
      if (event.event !== "chat") {
        return;
      }
      const payload = event.payload as {
        sessionKey?: string;
        state?: string;
        message?: { content?: Array<{ text?: string }> };
      };
      if (payload.sessionKey === sessionKey && payload.state === "final" && payload.message) {
        finalMessages.push(payload.message.content?.map((part) => part.text ?? "").join("") ?? "");
      }
    },
  );
});

it.each(["active", "paused", "delete", "stop"] as const)(
  "delivers exactly one successor after retiring an %s source",
  async (kind) => {
    const followup = kind === "active" || kind === "paused";
    const script = startRetirementModel(kind);
    const label = `subagent-retirement-${kind}`;
    const parentRunId = `${label}-parent`;
    await withProof(script, label, async (client) => {
      await startParentTurn(client, parentRunId);
      const source = await script.source;
      await script.started;
      if (kind === "paused" || kind === "delete") {
        await waitForRun(source.runId, (row) => row.pauseReason === "sessions_yield");
      }
      if (followup) {
        script.retire();
      }
      const successor = await script.successor;
      await waitForAgent(client, successor.runId);
      if (kind === "delete") {
        await deleteChild(client, source.sessionKey);
        expect(owedControllerInputs(source.runId), "deletion retires its inputs").toEqual([]);
      }
      if (followup) {
        script.yieldParent();
      } else {
        script.retire();
      }
      await waitForAgent(client, parentRunId);
      await waitForRun(successor.runId, (row) => row.delivery?.status === "delivered");
      await script.delivered;
      expect(script.counts).toEqual({ delivered: 1, retired: 0 });
      expect(owedControllerInputs(source.runId), "the retired source owes nothing").toEqual([]);
      expect(owedControllerInputs(successor.runId), "the successor delivered once").toEqual([]);
    });
  },
);

it.each([
  { ending: "child stop", continuations: 1 },
  { ending: "active child stop", continuations: 1 },
  { ending: "child delete", continuations: 1 },
  { ending: "parent stop", continuations: 0 },
] as const)(
  "resolves a yielded parent's only child after $ending with $continuations continuation",
  async ({ ending, continuations }) => {
    const script = startChildModel(
      [onlyChildTask],
      true,
      ending === "child stop" ? "pause" : "hold",
    );
    const label = `subagent-only-child-${ending.replaceAll(" ", "-")}`;
    const parentRunId = `${label}-parent`;
    const parentSessionKey = `agent:main:${parentRunId}`;
    await withProof(script, label, async (client) => {
      await startParentTurn(client, parentRunId);
      const child = (await script.children)[0]!;
      await script.childrenStarted;
      await waitForAgent(client, parentRunId);
      await waitForRun(
        child.runId,
        (row) =>
          row.requesterSettleWake?.requesterYieldBatch === true &&
          (ending !== "child stop" || row.pauseReason === "sessions_yield"),
      );
      if (ending === "child stop" || ending === "active child stop") {
        await abortChild(client, child);
      } else if (ending === "child delete") {
        await deleteChild(client, child.sessionKey);
      } else {
        await client.request("sessions.abort", { key: parentSessionKey });
      }
      await waitForRunOrRemoval(
        child.runId,
        (row) => row.execution.status === "terminal" && row.requesterSettleWake === undefined,
      );
      if (continuations > 0) {
        await script.continued;
      }
      const delivered = script.continuations();
      expect(delivered).toHaveLength(continuations);
      for (const body of delivered) {
        expect(body).toContain(onlyChildTask);
      }
      expect(owedControllerInputs(child.runId), "the resolved cohort owes nothing").toEqual([]);
    });
  },
);

it.each([
  { stopped: "child", notices: 1 },
  { stopped: "parent", notices: 0 },
] as const)(
  "tells a parent $notices time(s) when the user stops the $stopped of an awaited child",
  async ({ stopped, notices: expectedNotices }) => {
    const script = startChildModel([awaitedChildTask], false);
    const parentRunId = `subagent-awaited-${stopped}-stop-parent`;
    const parentSessionKey = `agent:main:${parentRunId}`;
    await withProof(script, `subagent-awaited-${stopped}-stop`, async (client) => {
      await startParentTurn(client, parentRunId);
      const child = (await script.children)[0]!;
      await script.childrenStarted;
      await waitForAgent(client, parentRunId);
      expect(getSubagentRunByRunId(child.runId)?.requesterSettleWake?.requesterYieldBatch).not.toBe(
        true,
      );
      const outputPolls = vi.mocked(announceOutput.readLatestSubagentOutputWithRetry);
      outputPolls.mockClear();
      if (stopped === "child") {
        await abortChild(client, child);
        await script.continued;
        expect(outputPolls).not.toHaveBeenCalled();
      } else {
        await client.request("sessions.abort", { key: parentSessionKey });
        await waitForRunOrRemoval(child.runId, (row) => row.execution.status === "terminal");
        await sweepPastKillReconciliation();
      }
      await waitForRunOrRemoval(
        child.runId,
        (row) =>
          row.execution.status === "terminal" &&
          row.killReconciliation === undefined &&
          row.cleanupHandled === true &&
          typeof row.cleanupCompletedAt === "number" &&
          row.requesterSettleWake === undefined,
      );
      expect(owedControllerInputs(child.runId), "the stopped child owes nothing").toEqual([]);
      const notices = script.continuations();
      expect(notices).toHaveLength(expectedNotices);
      for (const notice of notices) {
        expect(notice).toContain(
          `ended without a result: 1 stopped, killed, or deleted before finishing (${awaitedChildTask})`,
        );
        expect(notice).toContain("(no output)");
      }
    });
  },
);

it("confirms a stopped child's kill without losing either of two overlapping confirmations", async () => {
  const script = startChildModel([
    "Hold the first child of a yielded pair until it is stopped.",
    "Hold the second child of a yielded pair until it is stopped.",
  ]);
  const parentRunId = "subagent-yielded-pair-parent-stop-parent";
  const parentSessionKey = `agent:main:${parentRunId}`;
  const confirmations = vi.mocked(sweepKill.reconcileProvisionalSubagentKill);
  const reads = vi.mocked(sessionReconciliation.resolveSubagentSessionCompletion);
  const { reconcileProvisionalSubagentKill: actualConfirm } = await vi.importActual<
    typeof sweepKill
  >("../agents/subagents/registry/subagent-registry-sweep-kill.js");
  const { resolveSubagentSessionCompletion: actualRead } = await vi.importActual<
    typeof sessionReconciliation
  >("../agents/subagents/registry/subagent-session-reconciliation.js");
  await withProof(script, "subagent-yielded-pair-parent-stop", async (client) => {
    try {
      await startParentTurn(client, parentRunId);
      const children = await script.children;
      await script.childrenStarted;
      await waitForAgent(client, parentRunId);
      for (const child of children) {
        await waitForRun(
          child.runId,
          (row) => row.requesterSettleWake?.requesterYieldBatch === true,
        );
      }
      const [held] = children;
      const readHeld = createDeferred();
      const releaseRead = createDeferred();
      let confirming = 0;
      let holding = true;
      confirmations.mockClear();
      confirmations.mockImplementation(async (params) => {
        confirming += params.runId === held!.runId ? 1 : 0;
        try {
          return await actualConfirm(params);
        } finally {
          confirming -= params.runId === held!.runId ? 1 : 0;
        }
      });
      reads.mockImplementation(async (params) => {
        if (holding && confirming > 0 && params.childSessionKey === held!.sessionKey) {
          holding = false;
          readHeld.resolve();
          await releaseRead.promise;
        }
        return await actualRead(params);
      });
      await client.request("sessions.abort", { key: parentSessionKey, clearQueued: true });
      await readHeld.promise;
      await sweepPastKillReconciliation();
      releaseRead.resolve();
      for (const child of children) {
        await waitForRunOrRemoval(
          child.runId,
          (row) =>
            row.execution.status === "terminal" &&
            row.killReconciliation === undefined &&
            row.requesterSettleWake === undefined,
        );
      }
      await Promise.allSettled(confirmations.mock.results.map((result) => result.value));
      expect(
        confirmations.mock.settledResults.filter((result) => result.type === "rejected"),
        "an overlapping confirmation never loses the kill it confirms",
      ).toEqual([]);
      await Promise.all(
        children.flatMap((child) =>
          owedControllerInputs(child.runId).map((input) => input.settlement.promise),
        ),
      );
      for (const child of children) {
        expect(owedControllerInputs(child.runId), "the stopped child owes nothing").toEqual([]);
      }
      expect(script.continuations()).toEqual([]);
    } finally {
      confirmations.mockImplementation(actualConfirm);
      reads.mockImplementation(actualRead);
    }
  });
});

it.each(["session", "exact run"] as const)(
  "keeps an interactive child and its helpers running after a parent %s Stop",
  async (scope) => {
    const exact = scope === "exact run";
    const parentRunId = exact ? "parent-stop-exact" : "parent-stop-interactive";
    const key = `agent:main:${parentRunId}`;
    const visibleTask = "Coordinate the separate conversation.";
    const nestedTask = "Wait for the coordinator's decision.";
    const directTask = "Wait for the original request.";
    const followup = "Confirm the separate conversation is available.";
    const direct = createDeferred();
    const nested = createDeferred();
    const coordinator = createDeferred<ChildReceipt>();
    const children = createDeferred<ChildReceipt[]>();
    const release = createDeferred();
    const answered = createDeferred();
    const closed = new Set<string>();
    let parentCalls = 0;
    let childCalls = 0;
    const handle: ModelHandler = async (body, _request, response, sequence) => {
      const { spawn, reply, pause } = modelActions(response, sequence);
      if (body.includes(parentPrompt)) {
        if (++parentCalls === 1) {
          return spawn(directTask, { label: "direct-helper" });
        }
        if (parentCalls === 2) {
          return spawn(visibleTask, { visible: true, label: "coordinator" });
        }
        children.resolve(spawnReceipts(body));
        if (exact) {
          await release.promise;
          return reply("CANCELLED_PARENT");
        }
        return parentCalls === 3 ? pause() : reply("UNEXPECTED_PARENT_RESUME");
      }
      if (body.includes(followup)) {
        answered.resolve();
        return reply("STILL_AVAILABLE");
      }
      if (body.includes(visibleTask)) {
        if (++childCalls === 1) {
          return spawn(nestedTask, { label: "nested-helper" });
        }
        response.once("close", () => closed.add("coordinator"));
        coordinator.resolve(spawnReceipts(body)[0]!);
        await release.promise;
        return reply("COORDINATOR_FINISHED");
      }
      const helper = body.includes(directTask)
        ? "direct"
        : body.includes(nestedTask)
          ? "nested"
          : undefined;
      if (!helper) {
        return false;
      }
      response.once("close", () => closed.add(helper));
      (helper === "direct" ? direct : nested).resolve();
      await release.promise;
      return reply("HELPER_FINISHED");
    };
    await withProof({ handle, release: release.resolve }, parentRunId, async (client) => {
      await startParentTurn(client, parentRunId);
      const [, child] = await children.promise;
      const grandchild = await coordinator.promise;
      await Promise.all([direct.promise, nested.promise]);
      if (!exact) {
        await waitForAgent(client, parentRunId);
      }
      await expect(
        client.request("sessions.abort", exact ? { key, runId: parentRunId } : { key }),
      ).resolves.toMatchObject({
        status: "aborted",
      });
      await vi.waitFor(() => expect(closed.has("direct")).toBe(true));
      expect(closed).toEqual(new Set(["direct"]));
      expect(getSubagentRunByRunId(child!.runId)?.execution.status).toBe("running");
      expect(getSubagentRunByRunId(grandchild.runId)?.execution.status).toBe("running");
      expect(peekSystemEvents(key).join("\n")).toContain(
        "canceled 1 running sub-agent: direct-helper.",
      );
      if (exact) {
        await abortChild(client, child!);
        await vi.waitFor(() =>
          expect(closed).toEqual(new Set(["direct", "nested", "coordinator"])),
        );
        expect(parentCalls).toBe(3);
        return;
      }
      release.resolve();
      await waitForAgent(client, grandchild.runId);
      await waitForAgent(client, child!.runId);
      await waitForRunOrRemoval(
        child!.runId,
        (row) => row.cleanupCompletedAt !== undefined && !row.requesterSettleWake,
      );
      await client.request("chat.send", {
        sessionKey: child!.sessionKey,
        message: followup,
        idempotencyKey: "interactive-followup",
        deliver: false,
      });
      await answered.promise;
      await waitForAgent(client, "interactive-followup");
      expect(parentCalls).toBe(3);
    });
  },
);

it("retires a yielded parent's wait without stopping its only interactive child", async () => {
  const script = startChildModel([onlyChildTask], true, "interactive");
  const parentRunId = "subagent-interactive-only";
  await withProof(script, parentRunId, async (client) => {
    await startParentTurn(client, parentRunId);
    const [child] = await script.children;
    await script.childrenStarted;
    await waitForAgent(client, parentRunId);
    await waitForRun(child!.runId, (row) => row.requesterSettleWake?.requesterYieldBatch === true);
    try {
      await expect(
        client.request("sessions.abort", { key: `agent:main:${parentRunId}` }),
      ).resolves.toMatchObject({ status: "aborted", abortedRunId: null });
      expect(peekSystemEvents(`agent:main:${parentRunId}`).join("\n")).not.toContain(
        "running sub-agent",
      );
      expect(getSubagentRunByRunId(child!.runId)?.execution.status).toBe("running");
      expect(getSubagentRunByRunId(child!.runId)?.requesterSettleWake).toBeUndefined();
    } finally {
      await abortChild(client, child!);
    }
    await waitForRunOrRemoval(
      child!.runId,
      (row) => row.execution.status === "terminal" && !row.requesterSettleWake,
    );
    expect(script.continuations()).toEqual([]);
  });
});

type BatchArm = "success" | "terminal-error" | "exact-stop";
const settleArms = ["terminal-error", "exact-stop"] as const;
const settleSeed = "cc-child-settle-v1";
const childTasks = ["Read the synthetic amber item.", "Read the synthetic blue item."] as const;
const childAnswers = ["AMBER_VALUE_417", "BLUE_VALUE_628"] as const;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const recordOf = (x: unknown): Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
class MissingBatchFact extends Error {}
function fact(ok: unknown, label: string): asserts ok {
  if (!ok) {
    throw new MissingBatchFact(label);
  }
}
async function witness<T>(
  signal: AbortSignal,
  label: string,
  read: (deadline: number) => T | undefined | Promise<T | undefined>,
  timeoutLabel?: () => string,
) {
  const end = performance.now() + 30_000;
  do {
    signal.throwIfAborted();
    const value = await read(end);
    if (timeoutLabel && performance.now() >= end) {
      break;
    }
    if (value !== undefined) {
      return value;
    }
    await batchDelay(30, undefined, { signal });
  } while (performance.now() < end);
  throw new MissingBatchFact(timeoutLabel?.() ?? label);
}
type ProofState =
  | "unread"
  | "stale"
  | "missing"
  | "nonterminal"
  | "omitted"
  | "no_result"
  | "read_error"
  | "deadline"
  | "identity_conflict"
  | "disposition_conflict"
  | "bytes_conflict"
  | "exact";
type ProofView = { state: ProofState; lastFull: ProofState; copies: boolean };
type ProofSample =
  | "missing"
  | "nonterminal"
  | "omitted"
  | "no_result"
  | "identity_conflict"
  | "disposition_conflict"
  | "bytes_conflict"
  | "exact";
const conflict = (s: ProofState) =>
  s === "identity_conflict" || s === "disposition_conflict" || s === "bytes_conflict";
function sampleSuccess(
  r: SubagentRunRecord | undefined,
  kid: ChildReceipt,
  parent: string,
  answer: string,
): ProofSample {
  if (!r) {
    return "missing";
  }
  if (
    r.runId !== kid.runId ||
    r.childSessionKey !== kid.sessionKey ||
    r.requesterSessionKey !== parent
  ) {
    return "identity_conflict";
  }
  if (r.execution.status !== "terminal" || !r.execution.outcome || !r.endedReason) {
    return "nonterminal";
  }
  if (r.execution.outcome.status !== "ok" || r.endedReason !== "subagent-complete") {
    return "disposition_conflict";
  }
  const text = r.completion?.resultText;
  if (text === undefined) {
    return "omitted";
  }
  if (text === null) {
    return "no_result";
  }
  return text === answer ? "exact" : "bytes_conflict";
}
function nextProof(prior: ProofState, sample: ProofSample, full: boolean): ProofState {
  if (conflict(prior)) {
    return prior;
  }
  if (conflict(sample)) {
    return sample;
  }
  if (prior === "exact") {
    if (sample === "nonterminal") {
      return "disposition_conflict";
    }
    if (sample === "no_result") {
      return "bytes_conflict";
    }
    return prior; // A later absent row or omitted field is not contradictory content.
  }
  return full ? sample : prior; // Resident snapshots never establish result bytes.
}
function checkSuccessCopies(
  r: SubagentRunRecord,
  kid: ChildReceipt,
  other: ChildReceipt,
  parent: string,
  answer: string,
) {
  const sample = (copy: SubagentRunRecord | undefined) => sampleSuccess(copy, kid, parent, answer);
  const exact = sample(r);
  const omitted = sample({ ...r, completion: undefined });
  const swapped = sample({ ...r, runId: other.runId });
  const different = sample({ ...r, completion: { ...r.completion!, resultText: answer + "!" } });
  fact(
    exact === "exact" &&
      nextProof("unread", exact, false) === "unread" &&
      nextProof("unread", exact, true) === "exact" &&
      nextProof("unread", omitted, true) === "omitted" &&
      nextProof("exact", omitted, false) === "exact" &&
      nextProof("exact", sample(undefined), true) === "exact" &&
      swapped === "identity_conflict" &&
      sample({ ...r, childSessionKey: other.sessionKey }) === "identity_conflict" &&
      sample({ ...r, requesterSessionKey: kid.sessionKey }) === "identity_conflict" &&
      sample({ ...r, endedReason: "subagent-error" }) === "disposition_conflict" &&
      nextProof("exact", swapped, true) === "identity_conflict" &&
      nextProof("exact", different, false) === "bytes_conflict" &&
      nextProof(different, exact, true) === "bytes_conflict" &&
      nextProof(
        "exact",
        sample({ ...r, completion: { ...r.completion!, resultText: null } }),
        true,
      ) === "bytes_conflict",
    "child_result_copy_control",
  );
}

type RejectionForm =
  | "raw_detail"
  | "raw_transport"
  | "markdown_detail"
  | "markdown_transport"
  | "rpc_raw_detail"
  | "rpc_raw_transport"
  | "rpc_markdown_detail"
  | "rpc_markdown_transport";
type RejectionSample =
  | RejectionForm
  | "missing"
  | "nonterminal"
  | "wrong_owner"
  | "wrong_terminal"
  | "not_owed"
  | "success_result"
  | "no_text"
  | "other_text"
  | "summary_only"
  | "unrecognized_code_suffix";
type RejectionProof = {
  matchedAs: RejectionForm | "none";
  lastFull: RejectionSample | "unread" | "stale" | "read_error" | "deadline";
  copies: boolean;
  rechecked: boolean;
  conflict: boolean;
};
const exactRejection = (s: RejectionSample): s is RejectionForm =>
  s === "raw_detail" ||
  s === "raw_transport" ||
  s === "markdown_detail" ||
  s === "markdown_transport" ||
  s === "rpc_raw_detail" ||
  s === "rpc_raw_transport" ||
  s === "rpc_markdown_detail" ||
  s === "rpc_markdown_transport";
function rejectionSample(
  r: SubagentRunRecord | undefined,
  kid: ChildReceipt,
  parent: string,
  cause: { code: string; message: string },
): RejectionSample {
  if (!r) {
    return "missing";
  }
  if (
    r.runId !== kid.runId ||
    r.childSessionKey !== kid.sessionKey ||
    r.requesterSessionKey !== parent
  ) {
    return "wrong_owner";
  }
  if (r.execution.status !== "terminal" || !r.execution.outcome || !r.endedReason) {
    return "nonterminal";
  }
  if (r.execution.outcome.status !== "error" || r.endedReason !== "subagent-error") {
    return "wrong_terminal";
  }
  if (!owesRequesterCompletion(r)) {
    return "not_owed";
  }
  if (r.completion?.resultText === childAnswers[1]) {
    return "success_result";
  }
  const text = r.execution.outcome.error;
  if (text === undefined) {
    return "no_text";
  }
  const detail = cause.message,
    transport = cause.code + ": " + detail;
  if (text === detail) {
    return "raw_detail";
  }
  if (text === transport) {
    return "raw_transport";
  }
  if (text === formatProviderRejectionMarkdown(detail)) {
    return "markdown_detail";
  }
  if (text === formatProviderRejectionMarkdown(transport)) {
    return "markdown_transport";
  }
  // A rejected Gateway dispatch uses formatErrorMessageWithCode. Compare the
  // entire value, including the original detail and the single prepared code.
  const suffix = " | " + cause.code;
  if (text === detail + suffix) {
    return "rpc_raw_detail";
  }
  if (text === transport + suffix) {
    return "rpc_raw_transport";
  }
  if (text === formatProviderRejectionMarkdown(detail) + suffix) {
    return "rpc_markdown_detail";
  }
  if (text === formatProviderRejectionMarkdown(transport) + suffix) {
    return "rpc_markdown_transport";
  }
  // These two diagnoses are conflicts, never proof.
  if (text === "failed" || text === "Agent run failed") {
    return "summary_only";
  }
  if (typeof text === "string" && text.endsWith(suffix)) {
    return "unrecognized_code_suffix";
  }
  return "other_text";
}
function checkRejectionCopies(
  r: SubagentRunRecord,
  kid: ChildReceipt,
  other: ChildReceipt,
  parent: string,
  cause: { code: string; message: string },
) {
  const sample = (row: SubagentRunRecord) => rejectionSample(row, kid, parent, cause);
  const withError = (error: string | undefined) => ({
    ...r,
    execution: { ...r.execution, outcome: { ...r.execution.outcome!, error } },
  });
  const transport = cause.code + ": " + cause.message;
  // A flat response.error is not an API envelope. Stock falls back to the
  // transport text in that case. Keep the wrapped detail as a separate control.
  const rejection = { code: cause.code, type: "invalid_request_error", message: cause.message };
  const project = (body: typeof rejection | { error: typeof rejection }) =>
    renderAssistantFormatFailureCopy(
      {
        errorCode: cause.code,
        errorType: rejection.type,
        errorMessage: transport,
        errorBody: JSON.stringify(body),
      },
      "format",
    );
  const projected = project({ error: rejection });
  const flat = project(rejection);
  fact(
    flat === formatProviderRejectionMarkdown(transport) &&
      sample(withError(flat)) === "markdown_transport" &&
      flat !== projected,
    "child_error_copy_control",
  );
  const coded = (message: string, code = cause.code) =>
    formatErrorMessageWithCode(Object.assign(new Error(message), { code }));
  const rendered = formatProviderRejectionMarkdown(cause.message);
  fact(
    sample(withError(coded(cause.message))) === "rpc_raw_detail" &&
      sample(withError(coded(transport))) === "rpc_raw_transport" &&
      sample(withError(coded(rendered))) === "rpc_markdown_detail" &&
      sample(withError(coded(formatProviderRejectionMarkdown(transport)))) ===
        "rpc_markdown_transport" &&
      sample(withError(coded(rendered, "server_error"))) === "other_text" &&
      sample(withError(coded(rendered) + " | " + cause.code)) === "unrecognized_code_suffix" &&
      sample(withError(coded("not " + rendered))) === "unrecognized_code_suffix" &&
      sample(withError("failed")) === "summary_only" &&
      sample(withError(cause.code)) === "other_text" &&
      sample(withError(coded(rendered) + "!")) === "other_text",
    "child_error_copy_control",
  );
  fact(
    projected === formatProviderRejectionMarkdown(cause.message) &&
      sample(withError(projected)) === "markdown_detail" &&
      exactRejection(sample(r)) &&
      sample({ ...r, runId: other.runId }) === "wrong_owner" &&
      sample({ ...r, childSessionKey: other.sessionKey }) === "wrong_owner" &&
      sample({ ...r, requesterSessionKey: kid.sessionKey }) === "wrong_owner" &&
      sample({ ...r, endedReason: "subagent-killed" }) === "wrong_terminal" &&
      sample({
        ...r,
        execution: { ...r.execution, outcome: { ...r.execution.outcome!, status: "ok" } },
      }) === "wrong_terminal" &&
      sample({ ...r, expectsCompletionMessage: false }) === "not_owed" &&
      sample(withError(undefined)) === "no_text" &&
      sample(withError("LLM request rejected.")) === "other_text" &&
      sample(withError("not " + cause.message)) === "other_text" &&
      sample(withError("server_error: " + cause.message)) === "other_text" &&
      sample(withError(formatProviderRejectionMarkdown(cause.message + "!"))) === "other_text" &&
      sample(withError(formatProviderRejectionMarkdown(cause.message))) === "markdown_detail" &&
      sample(withError(formatProviderRejectionMarkdown(cause.code + ": " + cause.message))) ===
        "markdown_transport",
    "child_error_copy_control",
  );
}

type CloseState = "not_acquired" | "opening" | "owned" | "released" | "failed";
function childTrialOwners() {
  const slots: Record<
    | "model"
    | "state"
    | "client"
    | "server"
    | "subscription"
    | "responseA"
    | "responseB"
    | "registry",
    CloseState
  > = {
    model: "not_acquired",
    state: "not_acquired",
    client: "not_acquired",
    server: "not_acquired",
    subscription: "not_acquired",
    responseA: "not_acquired",
    responseB: "not_acquired",
    registry: "owned",
  };
  const release = async (key: keyof typeof slots, cleanup: () => unknown) => {
    try {
      fact(slots[key] === "owned", "trial_cleanup_unconfirmed");
      await cleanup();
      slots[key] = "released";
    } catch {
      slots[key] = "failed";
      throw new MissingBatchFact("trial_cleanup_unconfirmed");
    }
  };
  return { slots, release };
}
type BatchPair = [ChildReceipt, ChildReceipt];
type BatchInput = {
  id: string;
  source: string;
  findings: { run: string; session: string; outcome: string }[];
  amber: boolean;
  blue: boolean;
  stoppedNotice: boolean;
  prior: string[];
};
async function readBatchInputs(
  key: string,
  physical: string,
  noResultLine: string,
): Promise<BatchInput[]> {
  fact(
    loadSessionEntry({ agentId: "main", sessionKey: key })?.sessionId === physical,
    "parent_changed",
  );
  const events = await loadTranscriptEvents({
    agentId: "main",
    sessionKey: key,
    sessionId: physical,
  });
  return events.flatMap((event) => {
    const e = recordOf(event),
      m = recordOf(e.message),
      provenance = recordOf(m.provenance);
    if (
      m.role !== "user" ||
      provenance.kind !== "inter_session" ||
      provenance.sourceTool !== "subagent_settle"
    ) {
      return [];
    }
    fact(m.display === false && typeof e.id === "string", "settle_envelope");
    const parts = recordOf(m.__openclaw).subagentCompletions;
    fact(parts === undefined || Array.isArray(parts), "settle_fields");
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .map((part) => recordOf(part).text)
              .filter((s) => typeof s === "string")
              .join("\n")
          : "";
    const findings = (parts ?? []).map((item: unknown) => {
      const row = recordOf(item);
      fact(typeof row.runId === "string" && typeof row.sessionKey === "string", "settle_identity");
      return {
        run: row.runId,
        session: row.sessionKey,
        outcome:
          row.outcome === undefined
            ? "ok"
            : ["failed", "killed", "timeout", "interrupted"].includes(String(row.outcome))
              ? String(row.outcome)
              : "unknown",
      };
    });
    return [
      {
        id: e.id,
        source: typeof provenance.sourceSessionKey === "string" ? provenance.sourceSessionKey : "",
        findings,
        amber: text.includes(childAnswers[0]),
        blue: text.includes(childAnswers[1]),
        stoppedNotice: text.split(/\r?\n/u).includes(noResultLine),
        prior: [
          ...text.matchAll(/^Already delivered child results \(not repeated\): ([^\n]+)\.$/gmu),
        ].flatMap((m) => m[1]!.split(", ")),
      },
    ];
  });
}
type BatchDelivery =
  | "unclassified"
  | "b_ok"
  | "b_failed"
  | "b_killed_keyed"
  | "b_no_result_notice"
  | "retired_no_input";
function batchVerdict(
  pair: BatchPair,
  initial: BatchInput,
  rows: BatchInput[],
  arm: BatchArm,
  wakes: number,
) {
  const classes: Array<"a_original" | Exclude<BatchDelivery, "unclassified" | "retired_no_input">> =
    [];
  type SourceRule = "original_a" | "both_first" | "partial_compatible";
  const sourceRelations: Array<SourceRule | "wrong_sibling" | "unrelated"> = [];
  const sourceFits = (rule: SourceRule, source: string, ok: boolean) => {
    sourceRelations.push(
      ok ? rule : pair.some((child) => child.sessionKey === source) ? "wrong_sibling" : "unrelated",
    );
    return ok;
  };
  const result = (verdict: string, bDelivery: BatchDelivery = "unclassified") => ({
    verdict,
    classes,
    bDelivery,
    sourceRelations,
  });
  if (wakes) {
    return result("wake_left");
  }
  if (new Set(rows.map((r) => r.id)).size !== rows.length) {
    return result("duplicate_input");
  }
  const first = rows[0],
    [a, b] = pair;
  if (!first || first.id !== initial.id) {
    return result("a_count");
  }
  const original = first.findings[0];
  if (
    first.findings.length !== 1 ||
    original?.run !== a.runId ||
    original.session !== a.sessionKey
  ) {
    return result("sibling_binding");
  }
  if (!sourceFits("original_a", first.source, first.source === a.sessionKey)) {
    return result("a_source");
  }
  if (!equal(first, initial) || original.outcome !== "ok" || !first.amber || first.blue) {
    return result("a_outcome");
  }
  classes.push("a_original");
  const later = rows.slice(1);
  // Inspect payloads independently of which children have metadata in this row.
  if (later.some((row) => row.amber)) {
    return result("a_payload_repeated");
  }
  if (later.length > 1 || (!later.length && arm !== "exact-stop")) {
    return result("b_count");
  }
  const row = later[0];
  if (!row) {
    return result("exact", "retired_no_input");
  }

  let aRefs = 0,
    bEntries = 0,
    bOutcome = "";
  for (const f of row.findings) {
    if (f.run === a.runId && f.session === a.sessionKey) {
      if (++aRefs !== 1 || f.outcome !== "ok" || !row.prior.includes(a.runId)) {
        return result("a_count");
      }
    } else if (f.run === b.runId && f.session === b.sessionKey) {
      if (++bEntries !== 1) {
        return result("b_count");
      }
      bOutcome = f.outcome;
    } else {
      return result("sibling_binding");
    }
  }
  // The persisted source is the first sorted SETTLED key, not necessarily B.
  const batchFirst = [a.sessionKey, b.sessionKey].toSorted()[0];
  if (aRefs === 1 && bEntries === 1) {
    // Both structured run/session bindings account for the entire two-child batch.
    if (!sourceFits("both_first", row.source, row.source === batchFirst)) {
      return result("batch_first_source");
    }
  } else if (
    !sourceFits(
      "partial_compatible",
      row.source,
      row.source === b.sessionKey || row.source === batchFirst,
    )
  ) {
    return result("b_source");
  }
  if (arm !== "exact-stop") {
    if (bEntries !== 1 || row.prior.includes(b.runId)) {
      return result("b_count");
    }
    const success = arm === "success";
    if (bOutcome !== (success ? "ok" : "failed") || row.blue !== success || row.stoppedNotice) {
      return result("b_outcome");
    }
    const kind = success ? "b_ok" : "b_failed";
    classes.push(kind);
    return result("exact", kind);
  }
  if (row.blue) {
    return result("stopped_payload");
  }
  if (bEntries === 1) {
    if (bOutcome !== "killed") {
      return result("b_outcome");
    }
    classes.push("b_killed_keyed");
    return result("exact", "b_killed_keyed");
  }
  // A's previous completion is never evidence of B. In the absence of B
  // metadata require the producer's entire single-retirement line naming B.
  if (!row.stoppedNotice) {
    return result("unbound_stop_notice");
  }
  classes.push("b_no_result_notice");
  return result("exact", "b_no_result_notice");
}
const batchPending = (pair: BatchPair) =>
  pair.reduce((n, child) => {
    const r = getSubagentRunByRunId(child.runId);
    return (
      n +
      Number(Boolean(r?.requesterSettleWake)) +
      owedControllerInputs(child.runId).length +
      Number(
        Boolean(
          r?.delivery?.requesterDelivery?.state === "waiting" ||
          (r?.delivery && ["pending", "in_progress", "suspended"].includes(r.delivery.status)),
        ),
      )
    );
  }, 0);
function batchDecision(control: string, support: string, history: DecisionInput["history"]) {
  const input: DecisionInput = {
    seed: settleSeed,
    step: history.length,
    state: "a-consumed",
    remaining: 2 - history.length,
    history,
    witnesses: [],
    supports: [
      {
        fact: "b-terminal",
        members: ["two-accepted", "yield", "a-consumed", "b-running"],
        receipt: support,
      },
      {
        fact: "b-terminal",
        members: ["two-accepted", "yield", "success-control"],
        receipt: control,
      },
    ],
    menu: settleArms
      .filter((id) => !history.some((h) => h.id === id))
      .map((id) => ({ id, group: "settle", cost: 1, safe: true, observes: "b-terminal" })),
  };
  const ranked = rankForward(input),
    fixed = rankForward({ ...input, supports: [] });
  const tie = [...input.menu].sort((a, b) =>
    digest(JSON.stringify([input.seed, input.step, input.state, a.id])).localeCompare(
      digest(JSON.stringify([input.seed, input.step, input.state, b.id])),
    ),
  )[0];
  fact(tie && ranked.chosen === tie.id && fixed.chosen === ranked.chosen, "decision");
  const chosen = settleArms.find((id) => id === tie.id);
  fact(chosen, "unoffered_action");
  return {
    chosen,
    ranks: ranked.ranks,
    control,
    support,
    menu: input.menu.map((o) => o.id),
    eligibleWithoutPrefix: 0,
    eligibleWithoutControl: 0,
    frozenWithoutEvidence: fixed.chosen,
    frozenWinnerChanged: false,
  };
}

it.runIf(Boolean(process.env.CC_CHILD_REPORT))(
  "keeps sibling delivery distinct after a yielded child fails or is stopped",
  { timeout: 540_000, retry: 0 },
  async ({ signal }) => {
    const path = process.env.CC_CHILD_REPORT;
    if (path) {
      fact(
        isAbsolute(path) && relative(process.cwd(), path).startsWith(".." + sep),
        "report_location",
      );
    }
    const report = {
      seed: settleSeed,
      outcome: "inconclusive",
      stage: "opening",
      trials: [] as Record<string, unknown>[],
    };
    let first = true;
    const save = async () => {
      if (!path) {
        return;
      }
      const data = Buffer.from(JSON.stringify(report) + "\n");
      fact(data.length < 64_000, "report_bound");
      if (first) {
        await writeFile(path, data, { flag: "wx", mode: 0o600 });
        first = false;
      } else {
        await writeFile(path + ".next", data, { flag: "wx", mode: 0o600 });
        await rename(path + ".next", path);
      }
    };
    const physicals = new Set<string>();
    let verifiedControl = "";
    const run = async (
      kind: "control" | "choice" | "replay",
      history: DecisionInput["history"],
      expected: BatchArm | undefined,
      owners: ReturnType<typeof childTrialOwners>,
      data: Record<string, unknown>,
    ) => {
      const label = "child-settlement-" + report.trials.length;
      const parentKey = "agent:main:" + label;
      const proofs: { A: ProofView; B: ProofView } = {
        A: { state: "unread", lastFull: "unread", copies: false },
        B: { state: "unread", lastFull: "unread", copies: false },
      };
      data.resultProof = proofs;
      report.trials.push(data);
      report.stage = "setup";
      await save();
      const held: Array<ServerResponse | undefined> = [],
        calls = [0, 0];
      const preparedError = [
        {
          type: "response.failed",
          sequence_number: 1,
          response: {
            id: "blue_response",
            status: "failed",
            error: {
              code: "invalid_prompt",
              type: "invalid_request_error",
              message: "Blue task rejected.",
            },
          },
        },
      ];
      let sequence = 0,
        accepted: BatchPair | undefined,
        parentSawA = false,
        parentCalls = 0;
      let errorWriteReturned = false;
      const errorProof: RejectionProof = {
        matchedAs: "none",
        lastFull: "unread",
        copies: false,
        rechecked: false,
        conflict: false,
      };
      type ProviderCause =
        | "parent_limit"
        | "spawn_pair_unbound"
        | "no_task_marker"
        | "repeat_a_marker"
        | "repeat_b_marker"
        | "a_count_not_one"
        | "b_count_not_one"
        | "terminal_gate_incomplete"
        | "terminal_disposition_mismatch"
        | "unexpected_result";
      type BTerminalSample =
        | "not_witnessed"
        | "status_mismatch"
        | "reason_mismatch"
        | "not_owed"
        | "error_unbound"
        | "unexpected_result"
        | "bound_error";
      let bTerminal: BTerminalSample = "not_witnessed";
      const sampleProvider = (cause: ProviderCause) => ({
        cause,
        errorWriteReturned,
        parent: Math.min(parentCalls, 11),
        a: Math.min(calls[0]!, 2),
        b: Math.min(calls[1]!, 2),
      });
      let firstRejected: ReturnType<typeof sampleProvider> | undefined;
      const rejectRequest = (cause: ProviderCause): false => {
        // Freeze the first rejecting callback. Marker routing is not a transport retry witness.
        firstRejected ??= sampleProvider(cause);
        return false;
      };
      const requireProvider = (count?: "B" | "pair") => {
        const issue =
          firstRejected ??
          (count === "pair" && calls[0] !== 1
            ? sampleProvider("a_count_not_one")
            : count && calls[1] !== 1
              ? sampleProvider("b_count_not_one")
              : undefined);
        if (issue) {
          data.providerDiagnostic = { ...issue, bTerminal };
          throw new MissingBatchFact("provider_request_unconfirmed");
        }
      };
      const open = (i: number) =>
        Boolean(held[i] && !held[i]!.destroyed && !held[i]!.writableEnded);
      const success = (i: number) => {
        fact(open(i), "request_not_open");
        writeOpenAiResponsesText(held[i]!, {
          text: childAnswers[i]!,
          messageId: "message-" + i,
          responseId: "response-" + i,
        });
      };
      const releaseHeld = async (i: number) => {
        const key = i === 0 ? "responseA" : "responseB";
        if (owners.slots[key] !== "owned") {
          return;
        }
        await owners.release(key, () => {
          if (open(i)) {
            success(i);
          } // Original teardown only, never a result witness.
          fact(
            held[i] && (held[i]!.destroyed || held[i]!.writableEnded),
            "trial_cleanup_unconfirmed",
          );
        });
      };
      owners.slots.model = "opening";
      const model = await startScriptedModel(async (body, _req, res, seq) => {
        if (body.includes(parentPrompt)) {
          const { spawn, pause, reply } = modelActions(res, seq);
          if (++parentCalls > 10) {
            return rejectRequest("parent_limit");
          }
          if (sequence < 2) {
            return spawn(childTasks[sequence++]!, { completionTarget: "parent" });
          }
          if (sequence === 2) {
            const records = findSubagentRecords(
              JSON.parse(body),
              (r) =>
                r.status === "accepted" &&
                typeof r.childSessionKey === "string" &&
                typeof r.runId === "string",
            );
            const kids = [
              ...new Map(
                records.map((r) => [
                  r.runId,
                  { runId: String(r.runId), sessionKey: String(r.childSessionKey) },
                ]),
              ).values(),
            ];
            const a = kids.find((k) => getSubagentRunByRunId(k.runId)?.task === childTasks[0]);
            const b = kids.find((k) => getSubagentRunByRunId(k.runId)?.task === childTasks[1]);
            if (
              kids.length !== 2 ||
              !a ||
              !b ||
              a.runId === b.runId ||
              a.sessionKey === b.sessionKey
            ) {
              return rejectRequest("spawn_pair_unbound");
            }
            accepted = [a, b];
            sequence++;
            return pause();
          }
          parentSawA ||= body.includes(childAnswers[0]);
          return reply("NO_REPLY");
        }
        const i = childTasks.findIndex((task) => body.includes(task));
        if (i < 0) {
          return rejectRequest("no_task_marker");
        }
        calls[i] = calls[i]! + 1;
        if (calls[i] !== 1) {
          return rejectRequest(i === 0 ? "repeat_a_marker" : "repeat_b_marker");
        }
        held[i] = res;
        owners.slots[i === 0 ? "responseA" : "responseB"] = "owned";
        return true;
      });
      owners.slots.model = "owned";
      return await runQaGatewayFixture(
        async () => {
          owners.slots.state = "opening";
          const fixture = await createSubagentStopFixture(label, model.url);
          owners.slots.state = "owned";
          return await runQaGatewayFixture(
            async () => {
              owners.slots.client = owners.slots.server = "opening";
              const gw = await fixture.start();
              owners.slots.client = owners.slots.server = "owned";
              return await runQaGatewayFixture(
                async () => {
                  await gw.server.startupSettled;
                  report.stage = "accepted";
                  const ack = await gw.client.request<{ runId: string; status: string }>(
                    "chat.send",
                    {
                      sessionKey: parentKey,
                      message: parentPrompt,
                      idempotencyKey: label,
                      deliver: false,
                    },
                    { signal },
                  );
                  fact(ack.runId === label && ack.status === "started", "parent_ack");
                  const pair = await witness(signal, "spawn_pair", () => {
                    requireProvider();
                    return accepted;
                  });
                  const physical = loadSessionEntry({
                    agentId: "main",
                    sessionKey: parentKey,
                  })?.sessionId;
                  fact(physical && !physicals.has(physical), "physical_parent");
                  physicals.add(physical);
                  const member = (i: number) => {
                    const k = pair[i]!,
                      row = getSubagentRunByRunId(k.runId);
                    if (
                      row &&
                      (row.runId !== k.runId ||
                        row.childSessionKey !== k.sessionKey ||
                        row.requesterSessionKey !== parentKey)
                    ) {
                      (i === 0 ? proofs.A : proofs.B).state = "identity_conflict";
                      throw new MissingBatchFact("registry_owner");
                    }
                    return row;
                  };
                  const ids = pair.map((k) => k.runId).sort();
                  const generation = await witness(signal, "yield_batch", () => {
                    requireProvider();
                    const a = member(0),
                      b = member(1),
                      w = a?.requesterSettleWake,
                      v = b?.requesterSettleWake;
                    if (
                      !w?.requesterYieldBatch ||
                      !v?.requesterYieldBatch ||
                      !open(0) ||
                      !open(1) ||
                      !equal(w.batchRunIds, ids) ||
                      !equal(v.batchRunIds, ids) ||
                      w.requesterRunId !== label ||
                      v.requesterRunId !== label ||
                      w.rearmGeneration !== v.rearmGeneration ||
                      a?.execution.status !== "running" ||
                      b?.execution.status !== "running"
                    ) {
                      return undefined;
                    }
                    return w.rearmGeneration;
                  });
                  const noticeName = (i: number) => {
                    const r = member(i);
                    return r && (r.label?.trim() || r.taskName?.trim() || r.task.trim() || r.runId);
                  };
                  const aName = noticeName(0),
                    bName = noticeName(1);
                  const noResultLine = `[Subagent Context] Every child in this batch ended without a result: 1 stopped, killed, or deleted before finishing (${bName}).`;
                  const read = () => readBatchInputs(parentKey, physical, noResultLine);
                  fact(!(await read()).length, "nonempty_prefix");
                  type End = {
                    status: string;
                    reason: string;
                    owed: boolean;
                    result: boolean;
                    errorBound: boolean;
                    confirmed: boolean;
                  };
                  const ends: Array<End | undefined> = [];
                  let consumedA = false;
                  // Requester consumption is recorded separately from completing A's wake.
                  // Only offer B's disposition after A has left the active wake cohort.
                  const aSettled = () => {
                    const a = member(0);
                    return (
                      a?.execution.status === "terminal" &&
                      a.endedReason === "subagent-complete" &&
                      a.delivery?.status === "delivered" &&
                      a.delivery.requesterDelivery?.state === "consumed" &&
                      a.requesterSettleWake === undefined &&
                      owedControllerInputs(pair[0].runId).length === 0
                    );
                  };
                  const wantsProof = [true, false];
                  const proofAt = (i: number) => (i === 0 ? proofs.A : proofs.B);
                  const sound = () => {
                    fact(
                      !conflict(proofs.A.state) && !conflict(proofs.B.state),
                      "child_result_conflict",
                    );
                    fact(!errorProof.conflict, "child_disposition");
                  };
                  const fullResult = async (i: number, deadline: number, refresh = false) => {
                    sound();
                    const k = pair[i]!,
                      p = proofAt(i);
                    if (!refresh && p.state === "exact" && p.copies) {
                      return true;
                    }
                    const inTime = () => {
                      signal.throwIfAborted();
                      if (performance.now() >= deadline) {
                        p.lastFull = "deadline";
                        throw new MissingBatchFact("child_result_deadline");
                      }
                    };
                    inTime();
                    const full = await (async () => {
                      try {
                        const view = await prepareSubagentRunsByRunIds([k.runId]);
                        return view.consume((rows) => {
                          const row = rows.get(k.runId);
                          const sample = sampleSuccess(row, k, parentKey, childAnswers[i]!);
                          if (row && sample === "exact" && !p.copies) {
                            checkSuccessCopies(row, k, pair[1 - i]!, parentKey, childAnswers[i]!);
                          }
                          return sample;
                        });
                      } catch (err) {
                        if (err instanceof MissingBatchFact) {
                          throw err;
                        }
                        p.lastFull = "read_error";
                        throw new MissingBatchFact("child_result_read");
                      }
                    })();
                    inTime();
                    sound();
                    if (!full.ready) {
                      p.lastFull = "stale";
                      return false;
                    }
                    const sample = full.value;
                    p.lastFull = sample;
                    p.state = nextProof(p.state, sample, true);
                    sound();
                    if (sample === "exact") {
                      p.copies = true;
                    }
                    return p.state === "exact" && p.copies;
                  };
                  const exactError = async (deadline: number, settled = false) => {
                    const p = errorProof,
                      k = pair[1],
                      cause = preparedError[0]!.response.error;
                    const inTime = () => {
                      signal.throwIfAborted();
                      if (performance.now() >= deadline) {
                        p.lastFull = "deadline";
                        throw new MissingBatchFact("child_disposition");
                      }
                    };
                    inTime();
                    const full = await (async () => {
                      try {
                        const view = await prepareSubagentRunsByRunIds([k.runId]);
                        return view.consume((rows) => {
                          const row = rows.get(k.runId),
                            sample = rejectionSample(row, k, parentKey, cause);
                          if (row && exactRejection(sample) && !p.copies) {
                            checkRejectionCopies(row, k, pair[0], parentKey, cause);
                          }
                          return sample;
                        });
                      } catch (err) {
                        if (err instanceof MissingBatchFact) {
                          throw err;
                        }
                        p.lastFull = "read_error";
                        throw new MissingBatchFact("child_disposition");
                      }
                    })();
                    inTime();
                    requireProvider("B");
                    sound();
                    if (!full.ready) {
                      p.lastFull = "stale";
                      return false;
                    }
                    const sample = full.value;
                    p.lastFull = sample;
                    if (exactRejection(sample)) {
                      if (p.matchedAs !== "none" && p.matchedAs !== sample) {
                        p.conflict = true;
                      }
                      fact(!p.conflict, "child_disposition");
                      p.matchedAs = sample;
                      p.copies = true;
                    } else if (sample === "missing" || sample === "no_text") {
                      if (p.matchedAs === "none") {
                        return false;
                      }
                    } else if (sample === "nonterminal" && p.matchedAs === "none") {
                      return false;
                    } else {
                      p.conflict = true;
                      throw new MissingBatchFact("child_disposition");
                    }
                    if (settled) {
                      p.rechecked = true;
                    }
                    return true;
                  };
                  const capture = () => {
                    for (const i of [0, 1]) {
                      const r = member(i);
                      if (i === 1 && errorWriteReturned && errorProof.matchedAs !== "none") {
                        const sample = rejectionSample(
                          r,
                          pair[1],
                          parentKey,
                          preparedError[0]!.response.error,
                        );
                        if (
                          sample !== "missing" &&
                          sample !== "no_text" &&
                          sample !== errorProof.matchedAs
                        ) {
                          errorProof.conflict = true;
                        }
                      }
                      if (wantsProof[i]) {
                        const p = proofAt(i);
                        p.state = nextProof(
                          p.state,
                          sampleSuccess(r, pair[i]!, parentKey, childAnswers[i]!),
                          false,
                        );
                      }
                      if (!r) {
                        continue;
                      }
                      if (i === 0 && r.delivery?.requesterDelivery?.state === "consumed") {
                        consumedA = true;
                      }
                      if (
                        r.execution.status === "terminal" &&
                        r.endedReason &&
                        r.execution.outcome
                      ) {
                        ends[i] = {
                          status: r.execution.outcome.status,
                          reason: r.endedReason,
                          owed: owesRequesterCompletion(r),
                          errorBound:
                            i === 1 && errorWriteReturned
                              ? errorProof.matchedAs !== "none" &&
                                errorProof.copies &&
                                !errorProof.conflict
                              : (r.execution.outcome.error ?? "").includes("Blue task rejected."),
                          confirmed: !r.killReconciliation && !r.killIntent,
                          result: wantsProof[i]
                            ? proofAt(i).state === "exact" && proofAt(i).copies
                            : ends[i]?.result === true ||
                              r.completion?.resultText === childAnswers[i],
                        };
                        if (i === 1 && errorWriteReturned) {
                          const s = ends[i]!;
                          bTerminal =
                            s.status !== "error"
                              ? "status_mismatch"
                              : s.reason !== "subagent-error"
                                ? "reason_mismatch"
                                : !s.owed
                                  ? "not_owed"
                                  : !s.errorBound
                                    ? "error_unbound"
                                    : s.result
                                      ? "unexpected_result"
                                      : "bound_error";
                        }
                      }
                    }
                  };
                  owners.slots.subscription = "opening";
                  const unsubscribe = subscribeSubagentRunChanges("persistence", capture);
                  owners.slots.subscription = "owned";
                  try {
                    report.stage = "a_consumed";
                    data.batch = {
                      physical: digest(physical),
                      members: ids.map(digest),
                      generation,
                    };
                    await save();
                    success(0);
                    const initial = await witness(
                      signal,
                      "a_consumed_b_outstanding",
                      async (deadline) => {
                        requireProvider();
                        fact(open(1), "b_not_waiting");
                        capture();
                        sound();
                        if (
                          !ends[0] ||
                          ends[0].status !== "ok" ||
                          ends[0].reason !== "subagent-complete" ||
                          !(await fullResult(0, deadline))
                        ) {
                          return undefined;
                        }
                        ends[0].result = true;
                        if (!parentSawA || !consumedA || !aSettled()) {
                          return undefined;
                        }
                        const rows = await read(),
                          initial = rows[0];
                        if (
                          !initial ||
                          rows.length !== 1 ||
                          initial.findings.length !== 1 ||
                          !initial.amber ||
                          initial.findings[0]!.run !== pair[0].runId ||
                          initial.findings[0]!.session !== pair[0].sessionKey ||
                          initial.findings[0]!.outcome !== "ok" ||
                          initial.blue ||
                          !aSettled() ||
                          !open(1) ||
                          member(1)?.execution.status !== "running" ||
                          !owesRequesterCompletion(member(1)!)
                        ) {
                          return undefined;
                        }
                        return initial;
                      },
                      () =>
                        ends[0]?.status === "ok" && proofs.A.state !== "exact"
                          ? "a_result_not_confirmed"
                          : "a_consumed_b_outstanding",
                    );
                    // Only A was settled when this row was witnessed; B was still running.
                    fact(initial.source === pair[0].sessionKey, "original_source_unwitnessed");
                    const prefix = {
                      physical: digest(physical),
                      batch: ids.map(digest),
                      generation,
                      aEvent: digest(initial.id),
                      accepted: pair.map((k) => ({
                        run: digest(k.runId),
                        session: digest(k.sessionKey),
                      })),
                      consumedA,
                      parentSawA,
                      aSettled: aSettled(),
                      bOpen: open(1),
                      prepared: digest(JSON.stringify(preparedError)),
                    };
                    fact(prefix.aSettled, "a_delivery_unsettled");
                    fact(kind === "control" || verifiedControl.length === 64, "control_receipt");
                    const decision =
                      kind === "control"
                        ? undefined
                        : batchDecision(verifiedControl, digest(JSON.stringify(prefix)), history);
                    const arm: BatchArm = decision?.chosen ?? "success";
                    fact(!expected || expected === arm, "replay_decision");
                    Object.assign(data, { prefix, arm, ...(decision ? { decision } : {}) });
                    report.stage = "decision";
                    await save();
                    requireProvider("B");
                    fact(aSettled(), "a_delivery_unsettled");
                    fact(open(1) && member(1)?.execution.status === "running", "b_changed");
                    if (arm === "success") {
                      wantsProof[1] = true;
                      success(1);
                    } else if (arm === "terminal-error") {
                      data.errorProof = errorProof;
                      writeOpenAiResponsesSse(held[1]!, preparedError);
                      errorWriteReturned = true;
                    } else {
                      const ack = await gw.client.request<{
                        ok: boolean;
                        status: string;
                        abortedRunId?: string;
                      }>(
                        "sessions.abort",
                        { key: pair[1].sessionKey, runId: pair[1].runId },
                        { signal },
                      );
                      fact(
                        ack.ok &&
                          ack.status === "aborted" &&
                          (ack.abortedRunId === undefined || ack.abortedRunId === pair[1].runId),
                        "abort_ack",
                      );
                    }
                    data.operation = {
                      errorSent: arm === "terminal-error",
                      stopAcknowledged: arm === "exact-stop",
                      controlReply: arm === "success",
                    };
                    report.stage = "child_terminal";
                    const end = await witness(
                      signal,
                      "child_terminal",
                      async (deadline) => {
                        requireProvider("B");
                        capture();
                        sound();
                        if (!ends[1]) {
                          return undefined;
                        }
                        if (arm === "success") {
                          if (!(await fullResult(1, deadline))) {
                            return undefined;
                          }
                          ends[1].result = true;
                        } else if (
                          arm === "terminal-error" &&
                          ends[1].status === "error" &&
                          ends[1].reason === "subagent-error" &&
                          ends[1].owed &&
                          !ends[1].result
                        ) {
                          if (!(await exactError(deadline))) {
                            return undefined;
                          }
                          capture();
                          sound();
                          ends[1]!.errorBound =
                            errorProof.copies &&
                            errorProof.matchedAs !== "none" &&
                            !errorProof.conflict;
                        }
                        return ends[1];
                      },
                      () =>
                        arm === "success" && ends[1]?.status === "ok"
                          ? "b_result_not_confirmed"
                          : "child_terminal",
                    );
                    data.child = {
                      status: end.status,
                      reason: end.reason,
                      owed: end.owed,
                      errorBound: end.errorBound,
                      result: end.result,
                      requests: calls[1],
                    };
                    await save();
                    const dispositionOK =
                      arm === "success"
                        ? end.status === "ok" && end.reason === "subagent-complete"
                        : arm === "terminal-error"
                          ? end.status === "error" &&
                            end.reason === "subagent-error" &&
                            end.owed &&
                            end.errorBound
                          : end.status === "error" && end.reason === "subagent-killed" && !end.owed;
                    fact(dispositionOK, "child_disposition");
                    report.stage = "settle";
                    await witness(
                      signal,
                      "cohort_settlement",
                      async (deadline) => {
                        requireProvider();
                        sound();
                        if (
                          !pair.every((k) => {
                            const r = getSubagentRunByRunId(k.runId);
                            return (
                              !r ||
                              (r.execution.status === "terminal" &&
                                !r.killReconciliation &&
                                !r.requesterSettleWake &&
                                !["pending", "in_progress", "suspended"].includes(
                                  r.delivery?.status ?? "",
                                ))
                            );
                          })
                        ) {
                          return undefined;
                        }
                        // Re-read the accepted owners after settlement, inside this same window.
                        // An omitted payload cannot erase an earlier full witness; conflicting facts can.
                        if (
                          !(await fullResult(0, deadline, true)) ||
                          (arm === "success" && !(await fullResult(1, deadline, true))) ||
                          (arm === "terminal-error" && !(await exactError(deadline, true)))
                        ) {
                          return undefined;
                        }
                        return true;
                      },
                      () => "cohort_settlement",
                    );
                    fact((await waitForGatewayActiveWork(20_000)).drained, "gateway_drain");
                    const pending = async () => {
                      const page = await listSessionPendingInputs(
                        { agentId: "main", sessionKey: parentKey, sessionId: physical },
                        { limit: 100 },
                      );
                      fact(
                        page.nextBefore === undefined && page.total === page.items.length,
                        "pending_page",
                      );
                      const descendants = await countPendingDescendantRuns(
                        parentKey,
                        () => signal.throwIfAborted(),
                        { childSessionKeys: pair.map((c) => c.sessionKey) },
                      );
                      return (
                        descendants +
                        page.items.filter(
                          (x) =>
                            x.state === "queued" &&
                            recordOf(x.message.provenance).sourceTool === "subagent_settle",
                        ).length
                      );
                    };
                    const rows = await read(),
                      durablePending = await pending(),
                      wakes = batchPending(pair) + durablePending;
                    data.pending = {
                      descendantsAndQueuedInputs: durablePending,
                      registryAndMailbox: wakes - durablePending,
                    };
                    const again = await read();
                    fact(
                      equal(rows, again) && wakes === batchPending(pair) + (await pending()),
                      "unstable_census",
                    );
                    requireProvider("pair");
                    capture();
                    sound();
                    fact(
                      proofs.A.state === "exact" && proofs.A.copies && ends[0]?.result === true,
                      "a_result_not_confirmed",
                    );
                    fact(
                      ends[1]?.status === end.status && ends[1]?.reason === end.reason,
                      "terminal_changed",
                    );
                    if (arm === "exact-stop") {
                      fact(ends[1]!.confirmed && !open(1), "kill_not_confirmed");
                    }
                    if (arm === "success") {
                      fact(
                        proofs.B.state === "exact" && proofs.B.copies && ends[1]!.result,
                        "b_result_not_confirmed",
                      );
                    } else {
                      fact(!ends[1]!.result, "b_result_incompatible");
                    }
                    if (arm === "terminal-error") {
                      fact(
                        errorProof.rechecked &&
                          errorProof.copies &&
                          ends[1]!.owed &&
                          ends[1]!.errorBound,
                        "child_disposition",
                      );
                    }
                    if (
                      arm === "exact-stop" &&
                      !bName &&
                      rows
                        .slice(1)
                        .some(
                          (r) =>
                            !r.findings.some(
                              (f) => f.run === pair[1].runId && f.session === pair[1].sessionKey,
                            ),
                        )
                    ) {
                      throw new MissingBatchFact("notice_identity_unavailable");
                    }
                    const checked = batchVerdict(pair, initial, rows, arm, wakes);
                    const { verdict, classes, bDelivery } = checked;
                    if (bDelivery === "b_no_result_notice") {
                      fact(aName && bName && aName !== bName, "notice_identity_ambiguous");
                    }
                    const describe = (id: string, field: "runId" | "sessionKey") =>
                      id === pair[0][field] ? "A" : id === pair[1][field] ? "B" : "other";
                    const logical = {
                      arm,
                      verdict,
                      classes,
                      bDelivery,
                      sourceRelations: checked.sourceRelations,
                      reason: end.reason,
                      status: end.status,
                      wakes,
                      rows: rows.map((r) => ({
                        first: r.id === initial.id,
                        findings: r.findings
                          .map((f) => [
                            describe(f.run, "runId"),
                            describe(f.session, "sessionKey"),
                            f.outcome,
                          ])
                          .sort((a, b) => a.join(":").localeCompare(b.join(":"))),
                        prior: r.prior.map((id) => describe(id, "runId")).sort(),
                        amber: r.amber,
                        blue: r.blue,
                        stoppedNotice: r.stoppedNotice,
                      })),
                    };
                    data.logical = logical;
                    data.events = rows.map((r) => digest(r.id));
                    data.aChild = ends[0];
                    data.sourceAliases = rows.map((r) => describe(r.source, "sessionKey"));
                    if (verdict === "exact") {
                      const check = (copy: BatchInput[], mode: BatchArm = arm, pending = 0) =>
                        batchVerdict(pair, initial, copy, mode, pending).verdict;
                      const swap = structuredClone(rows);
                      swap[0]!.findings[0]!.run = pair[1].runId;
                      const must = arm === "exact-stop" ? initial.id : rows[1]!.id;
                      const copyId = "copied-" + initial.id;
                      fact(!rows.some((r) => r.id === copyId), "checker_copy_id");
                      const priorOnly: BatchInput = {
                        ...structuredClone(initial),
                        id: copyId,
                        source: "unrelated-source",
                        amber: false,
                        blue: false,
                        stoppedNotice: false,
                        prior: [pair[0].runId],
                      };
                      // Change both views of A so the negative cannot pass merely because
                      // the reread differs from the remembered original.
                      const wrongA = { ...structuredClone(initial), source: pair[1].sessionKey };
                      const checks = {
                        wrongOriginalSource: batchVerdict(
                          pair,
                          wrongA,
                          [wrongA, ...rows.slice(1)],
                          arm,
                          0,
                        ).verdict,
                        wrongBothSource: "no_keyed_b_row",
                        partialSources: "no_keyed_b_row",
                        swapped: check(swap),
                        missing: check(rows.filter((r) => r.id !== must)),
                        duplicate: check([...rows, { ...initial, id: copyId }]),
                        wake: check(rows, arm, 1),
                        priorOnlyStop: check([initial, priorOnly], "exact-stop"),
                        priorOnlyFromB: check(
                          [initial, { ...priorOnly, source: pair[1].sessionKey }],
                          "exact-stop",
                        ),
                        markerWrongSource: check(
                          [initial, { ...priorOnly, stoppedNotice: true }],
                          "exact-stop",
                        ),
                        repeatedAOnB: "no_keyed_b_row",
                      };
                      fact(
                        checks.wrongOriginalSource === "a_source" &&
                          checks.swapped === "sibling_binding" &&
                          checks.missing !== "exact" &&
                          checks.duplicate !== "exact" &&
                          checks.wake === "wake_left" &&
                          checks.priorOnlyStop !== "exact" &&
                          checks.priorOnlyFromB === "unbound_stop_notice" &&
                          checks.markerWrongSource === "b_source",
                        "checker_control",
                      );
                      // Use a genuinely witnessed B disposition. The all-success control
                      // must exercise this copy even if the later Stop produces no row.
                      const fresh = rows[1];
                      if (
                        fresh?.findings.some(
                          (f) => f.run === pair[1].runId && f.session === pair[1].sessionKey,
                        )
                      ) {
                        const bOnly = structuredClone(fresh);
                        bOnly.findings = bOnly.findings.filter((f) => f.run === pair[1].runId);
                        fact(check([initial, bOnly]) === "exact", "checker_keyed_b_base");
                        checks.repeatedAOnB = check([initial, { ...bOnly, amber: initial.amber }]);
                        fact(checks.repeatedAOnB === "a_payload_repeated", "checker_payload_copy");

                        // Checker calibration only: consistently rename the two session
                        // keys on copies so A sorts first, independent of fresh fixture IDs.
                        const [ka, kb] = pair.map((c) => c.sessionKey).toSorted();
                        const cp: BatchPair = [
                          { ...pair[0], sessionKey: ka! },
                          { ...pair[1], sessionKey: kb! },
                        ];
                        const ca = structuredClone(initial),
                          cb = structuredClone(bOnly);
                        ca.source = cp[0].sessionKey;
                        ca.findings[0]!.session = cp[0].sessionKey;
                        cb.findings[0]!.session = cp[1].sessionKey;
                        const onCopy = (r: BatchInput) => batchVerdict(cp, ca, [ca, r], arm, 0);
                        const both: BatchInput = {
                          ...cb,
                          source: cp[0].sessionKey,
                          findings: [...ca.findings, ...cb.findings],
                          prior: [...new Set([...cb.prior, cp[0].runId])],
                        };
                        const valid = onCopy(both);
                        fact(
                          valid.verdict === "exact" &&
                            equal(valid.sourceRelations, ["original_a", "both_first"]),
                          "checker_full_source_base",
                        );
                        // Only source changes on this otherwise admissible full-batch row.
                        const wrong = onCopy({ ...both, source: cp[1].sessionKey });
                        checks.wrongBothSource = wrong.verdict;
                        fact(
                          wrong.verdict === "batch_first_source" &&
                            equal(wrong.sourceRelations, ["original_a", "wrong_sibling"]),
                          "checker_full_source_copy",
                        );
                        // One structured binding does not establish the entire settled roster.
                        for (const source of [cp[0].sessionKey, cp[1].sessionKey]) {
                          const partial = onCopy({ ...cb, source, prior: [] });
                          fact(
                            partial.verdict === "exact" &&
                              equal(partial.sourceRelations, ["original_a", "partial_compatible"]),
                            "checker_partial_source",
                          );
                        }
                        checks.partialSources = "both_compatible";
                      } else {
                        fact(arm === "exact-stop", "checker_missing_b_base");
                      }
                      data.checks = checks;
                    }
                    requireProvider("pair");
                    sound();
                    return logical;
                  } catch (err) {
                    // Snapshot before teardown; do not seek a later result or convert a missing fact.
                    if (!data.providerDiagnostic && err instanceof MissingBatchFact) {
                      const missing = err.message;
                      const cause =
                        missing === "child_terminal"
                          ? "terminal_gate_incomplete"
                          : missing === "child_disposition"
                            ? "terminal_disposition_mismatch"
                            : missing === "b_result_incompatible"
                              ? "unexpected_result"
                              : undefined;
                      const issue =
                        firstRejected ??
                        (cause && errorWriteReturned ? sampleProvider(cause) : undefined);
                      if (issue) {
                        data.providerDiagnostic = { ...issue, bTerminal };
                      }
                    }
                    throw err;
                  } finally {
                    await owners.release("subscription", unsubscribe);
                  }
                },
                () => releaseHeld(0),
                () => releaseHeld(1),
                () => owners.release("client", () => disconnectGatewayClient(gw.client)),
                () =>
                  owners.release("server", () =>
                    gw.server.close({ reason: "child settlement fixture complete" }),
                  ),
              );
            },
            () =>
              owners.release("state", async () => {
                await fixture.state.cleanup();
                const removed = await lstat(fixture.state.root).then(
                  () => false,
                  (e: NodeJS.ErrnoException) => e.code === "ENOENT",
                );
                fact(removed, "trial_cleanup_unconfirmed");
              }),
          );
        },
        () => releaseHeld(0),
        () => releaseHeld(1),
        () => owners.release("model", () => model.close()),
      );
    };
    const history: DecisionInput["history"][number][] = [];
    const attempt = async (kind: "control" | "choice" | "replay", expected?: BatchArm) => {
      const owners = childTrialOwners();
      const data: Record<string, unknown> = {
        tag: kind + "-" + history.length,
        closed: false,
        cleanup: owners.slots,
      };
      try {
        const outcome = await runQaGatewayFixture(
          () => run(kind, history, expected, owners, data),
          () => owners.release("registry", () => resetSubagentRegistryForTests({ persist: false })),
        );
        fact(
          Object.values(owners.slots).every((state) => state === "released"),
          "trial_cleanup_unconfirmed",
        );
        return outcome;
      } finally {
        const closed =
          owners.slots.registry === "released" &&
          Object.values(owners.slots).every(
            (state) => state === "released" || state === "not_acquired",
          );
        data.closed = closed;
        await save();
        fact(closed, "trial_cleanup_unconfirmed");
      }
    };
    await save();
    try {
      const control = await attempt("control");
      fact(control.verdict === "exact", "success_control");
      verifiedControl = digest(JSON.stringify(report.trials[0]));
      for (let i = 0; i < 2; i++) {
        const live = await attempt("choice"),
          repeated = await attempt("replay", live.arm);
        fact(equal(live.sourceRelations, repeated.sourceRelations), "replay_source_differed");
        fact(
          equal(live.classes, repeated.classes) && live.bDelivery === repeated.bDelivery,
          "replay_classification_differed",
        );
        fact(equal(live, repeated), "replay_differed");
        if (live.verdict !== "exact") {
          report.outcome = "reproduced_mismatch";
          break;
        }
        history.push({ id: live.arm, group: "settle", state: "a-consumed" });
      }
      if (report.outcome !== "reproduced_mismatch") {
        report.outcome = "bounded_consistency";
      }
      report.stage = "finished";
      await save();
    } catch (err) {
      report.outcome = "inconclusive";
      if (err instanceof MissingBatchFact) {
        report.stage = err.message;
      }
      await save();
      throw new Error("Child settlement inconclusive: " + report.stage);
    }
    expect(report.outcome, "distinct settled child delivery on the original parent").toBe(
      "bounded_consistency",
    );
  },
);
