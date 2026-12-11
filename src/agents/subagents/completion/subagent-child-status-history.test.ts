import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import type { Message } from "../../../llm/types.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { sanitizeToolUseResultPairingForModel } from "../../session-transcript-repair.js";
import { convertToLlm } from "../../sessions/messages.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { createSubagentRegistryRestorer } from "../registry/subagent-registry-restore.js";
import { settleSubagentCompletionInHistory } from "./subagent-completion-admission.store.js";
import {
  armRequesterWake,
  seedSubagentCompletionOwner,
  requesterWakeDriver,
  settleRequesterCompletionBatch,
} from "./subagent-completion-admission.test-helpers.js";
import { subagentTerminalTransition } from "./subagent-terminal-transition.js";

afterEach(() => subagentRuns.clear());

async function restartRegistry() {
  setRuntimeConfigSnapshot({});
  subagentRuns.clear();
  const registry = createSubagentRegistryRestorer({
    runs: subagentRuns,
    ensureListener() {},
    warn() {},
  });
  await registry.restoreOnce(true);
  expect(subagentRuns.get("child-run")?.delivery?.status).toBe("pending");
  await registry.activate();
}

type RequesterScope = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

async function seedRequester(state: { statePath(name: string): string }): Promise<RequesterScope> {
  const scope = {
    agentId: "main",
    sessionId: "parent",
    sessionKey: "agent:main:parent",
    storePath: state.statePath("transcript.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  return scope;
}

function failedChild(scope: RequesterScope) {
  return createSubagentRunRecord({
    runId: "child-run",
    label: "Fix the parser",
    childSessionKey: "agent:main:subagent:parser",
    requesterSessionKey: scope.sessionKey,
    requesterAgentId: scope.agentId,
    requesterStorePath: scope.storePath,
    expectsCompletionMessage: true,
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "error", error: "provider timeout" },
  });
}

const statusTexts = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.role === "user" &&
    typeof message.content !== "string" &&
    message.content.some((block) => block.type === "text" && block.text.includes("Fix the parser"))
      ? [message]
      : [],
  );

function completedChild(scope: RequesterScope) {
  return createSubagentRunRecord({
    runId: "child-run",
    label: "Fix the parser",
    childSessionKey: "agent:main:subagent:parser",
    requesterSessionKey: scope.sessionKey,
    requesterAgentId: scope.agentId,
    requesterStorePath: scope.storePath,
    expectsCompletionMessage: true,
    completion: { required: true, resultText: "PARSER FIXED" },
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "ok" },
  });
}

async function customRows(scope: RequesterScope, customType: string) {
  const events = await loadTranscriptEvents(scope);
  return events.flatMap((event) =>
    isRecord(event) && event.customType === customType ? [event] : [],
  );
}

const refusal =
  "This Daybreak program is not advertised for the current account, model, and runtime.";

const usageLimit =
  '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_synthetic"}';

async function expectIdleParentNotice(scope: RequesterScope, reason = "") {
  const [notice, ...extra] = await customRows(scope, "subagent-completion-notice");
  expect(extra).toEqual([]);
  expect(notice).toMatchObject({ display: true, excludeFromContext: true });
  expect(notice?.content).toBe(
    `Couldn't deliver the automatic follow-up from "Fix the parser"${reason}. Its status is saved for the next turn.`,
  );
  // The result stays only in the hidden, model-visible status entry; no displayed row carries it.
  const [status] = await customRows(scope, "subagent-completion");
  expect(status).toMatchObject({ display: false });
  expect(String(status?.content)).toContain("PARSER FIXED");
  const displayed = (await loadTranscriptEvents(scope)).filter(
    (event) => isRecord(event) && event.display !== false,
  );
  expect(JSON.stringify(displayed)).not.toContain("PARSER FIXED");
}

it("tells an idle parent's chat that a refused child result missed it, without the refusal text", () =>
  withOpenClawTestState({ label: "child-status-notice-settle" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "direct", error: refusal },
    });
    await expectIdleParentNotice(scope);
  }));

it("gives the announce give-up's provider failure as a plain reason, never the raw error", () =>
  withOpenClawTestState({ label: "child-status-notice-announce" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.delivery = { ...child.delivery, status: "pending", lastError: usageLimit };
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });
    await expectIdleParentNotice(scope, " because the AI service reached its usage limit");
  }));

it("settles a saved child result before restart can deliver it again", () =>
  withOpenClawTestState({ label: "child-status-restart" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.delivery = { status: "pending", generation: 1 };
    seedSubagentCompletionOwner({ subagent: child });
    await expect(
      settleSubagentCompletionInHistory({
        subagent: child,
        assertCurrent() {
          throw new Error("Gateway stopped");
        },
      }),
    ).rejects.toThrow("Gateway stopped");
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
    seedSubagentCompletionOwner({ subagent: { ...child, runId: "unsaved" } });
    await restartRegistry();
    expect(subagentRuns.get("unsaved")?.delivery?.status).toBe("pending");
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
  }));

it("keeps a successful child without a result in context without notifying an idle parent", () =>
  withOpenClawTestState({ label: "child-status-silent" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    child.completion = { required: true, terminalReply: { disposition: "silent" } };
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: false, path: "none" },
    });
    const [status] = await customRows(scope, "subagent-completion");
    expect(status).toMatchObject({
      display: false,
      content: expect.stringContaining(": completed"),
    });
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
  }));

it("keeps a refused pause request once without finishing the waiting child", () =>
  withOpenClawTestState({ label: "child-status-paused" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const input = armRequesterWake({ subagent: failedChild(scope) });
    const child = input.subagent;
    child.pauseReason = "sessions_yield";
    child.execution.outcome = undefined;
    child.delivery = { ...child.delivery, status: "pending" };
    child.requesterSettleWake!.pauseNotice = { acknowledgment: "Which grammar should I use?" };
    seedSubagentCompletionOwner(input);
    using driver = requesterWakeDriver([input]);
    driver.wake.mockImplementation(async (params) => {
      await params.completeBatch([params.settledEntry], 1, {
        delivered: false,
        path: "direct",
        error: refusal,
      });
      return false;
    });
    await driver.run();
    await driver.sweep();
    await driver.sweep();

    const context = (await SessionManager.openModelContextAsync(scope)).buildSessionContext();
    const statuses = statusTexts(convertToLlm(context.messages));
    expect(statuses).toHaveLength(1);
    expect(JSON.stringify(statuses[0])).toContain("Which grammar should I use?");
    expect(JSON.stringify(statuses[0])).toContain("waiting for instructions");
    const notices = await customRows(scope, "subagent-completion-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ display: true, excludeFromContext: true });
    expect(String(notices[0]?.content)).toContain("Send a message to continue.");
    expect(String(notices[0]?.content)).not.toContain("finished");
    expect(String(notices[0]?.content)).not.toContain(refusal);
    const current = subagentRuns.get(child.runId)!;
    expect(current.pauseReason).toBe("sessions_yield");
    expect(current.execution.outcome).toBeUndefined();
    expect(current.delivery?.status).toBe("pending");
    expect(current.requesterSettleWake?.pauseNotice).toBeUndefined();

    const stopped = subagentTerminalTransition.terminate(current, {
      now: Date.now(),
      reason: "Stopped",
      getRuntimeConfig: () => ({}),
    })!;
    seedSubagentCompletionOwner({ subagent: stopped.entry });
    await restartRegistry();
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
  }));

it("leaves a running parent's chat alone; its turn reads the status entry", () =>
  withOpenClawTestState({ label: "child-status-notice-running" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await withSessionTurn(scope, () =>
      settleRequesterCompletionBatch({
        entries: [child],
        outcome: { delivered: false, path: "direct", error: refusal },
      }),
    );
    expect(await customRows(scope, "subagent-completion")).toHaveLength(1);
    expect(await customRows(scope, "subagent-completion-notice")).toEqual([]);
  }));

it("still tells an idle parent when another agent's session shares its raw key", () =>
  withOpenClawTestState({ label: "child-status-notice-shared-key" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    // Same logical key, different agent and physical session: its run is not this parent's turn.
    const other = { ...scope, agentId: "worker", sessionId: "worker-session" };
    await withSessionTurn(other, () =>
      settleRequesterCompletionBatch({
        entries: [child],
        outcome: { delivered: false, path: "direct", error: refusal },
      }),
    );
    await expectIdleParentNotice(scope);
  }));

it("adds no row when the completion turn took the result", () =>
  withOpenClawTestState({ label: "child-status-delivered" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const child = completedChild(scope);
    seedSubagentCompletionOwner(armRequesterWake({ subagent: child }));
    await settleRequesterCompletionBatch({
      entries: [child],
      outcome: { delivered: true, path: "direct" },
    });

    const events = await loadTranscriptEvents(scope);
    expect(JSON.stringify(events)).not.toContain("subagent-completion");
  }));

it("appends a failed child's status once to an idle parent and keeps it after compaction", () =>
  withOpenClawTestState({ label: "child-status-idle" }, async (state) => {
    const scope = await seedRequester(state);
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync({ role: "user", content: "Start a child", timestamp: 1 });
    const answer = makeAgentAssistantMessage({ content: [{ type: "text", text: "Started." }] });
    const answerId = await manager.appendMessageAsync(answer);

    const child = failedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });

    const context = (await SessionManager.openModelContextAsync(scope)).buildSessionContext();
    const llm = convertToLlm(context.messages);
    const [status] = statusTexts(llm);
    expect(statusTexts(llm)).toHaveLength(1);
    expect(llm.at(-1)).toBe(status);
    const text = JSON.stringify(status?.content);
    expect(text).toContain("failed: provider timeout");
    expect(text).toContain("sessions_spawn");

    const next = { role: "user" as const, content: "Any news?", timestamp: 3 };
    const reopened = await SessionManager.openAsync(scope);
    await reopened.appendMessageAsync(next);
    await reopened.appendCompactionAsync("Earlier conversation", answerId!, 100);
    const compacted = convertToLlm(
      (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
    );
    expect(statusTexts(compacted)).toHaveLength(1);
  }));

it("bounds a large failed cohort to one shared history budget", () =>
  withOpenClawTestState({ label: "child-status-budget" }, async (state) => {
    const scope = await seedRequester(state);
    await SessionManager.openAsync(scope);
    const cohort = Array.from({ length: 16 }, (_, index) =>
      createSubagentRunRecord({
        runId: `cohort-${index}`,
        label: `Fix the parser ${index}`,
        childSessionKey: `agent:main:subagent:cohort-${index}`,
        requesterSessionKey: scope.sessionKey,
        requesterAgentId: scope.agentId,
        requesterStorePath: scope.storePath,
        expectsCompletionMessage: true,
        completion: { required: true, resultText: "x".repeat(20_000) },
        startedAt: 1,
        endedAt: 2,
        outcome: { status: "error", error: "e".repeat(5_000) },
      }),
    );
    const runIds = cohort.map((child) => child.runId);
    for (const subagent of cohort) {
      seedSubagentCompletionOwner(armRequesterWake({ subagent }, runIds));
    }
    await settleRequesterCompletionBatch({
      entries: cohort,
      outcome: { delivered: false, path: "direct" },
    });

    const statuses = statusTexts(
      convertToLlm(
        (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
      ),
    );
    expect(statuses).toHaveLength(1);
    const content = statuses[0]?.content;
    const text =
      typeof content === "string"
        ? content
        : (content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
    expect(text.length).toBeLessThanOrEqual(32_000);
    expect(text).toContain("Result truncated");
  }));

it("keeps tool call and result adjacent at the provider boundary when a child ends mid-turn", () =>
  withOpenClawTestState({ label: "child-status-mid-turn" }, async (state) => {
    const scope = await seedRequester(state);
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync({ role: "user", content: "Run it", timestamp: 1 });
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id: "call-1", name: "exec", arguments: {} }],
        stopReason: "toolUse",
      }),
    );

    const child = failedChild(scope);
    seedSubagentCompletionOwner({ subagent: child });
    await settleSubagentCompletionInHistory({ subagent: child });

    await manager.appendMessageAsync({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "exec",
      content: [{ type: "text", text: "done" }],
      isError: false,
      timestamp: 2,
    });
    // The status lands between the call and its result; replay pairing moves it after the result.
    const llm = convertToLlm(
      sanitizeToolUseResultPairingForModel(
        (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
        false,
      ),
    );
    const callIndex = llm.findIndex(
      (message) =>
        message.role === "assistant" && message.content.some((block) => block.type === "toolCall"),
    );
    expect(llm[callIndex + 1]?.role).toBe("toolResult");
    expect(statusTexts(llm)).toHaveLength(1);
    expect(llm[callIndex + 2]).toBe(statusTexts(llm)[0]);
  }));
