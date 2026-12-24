import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agents/agent-run-terminal-outcome.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  emitAgentEvent,
  markAgentRunTextOpen,
  resetAgentEventsForTest,
} from "../../infra/agent-events.js";
import { registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderClassifiedAssistantRequestFailureCopy,
} from "../../shared/provider-run-failure-presentation.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../shared/run-failure-notice.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../talk/agent-run-control-shared.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import {
  listTalkRealtimeRelayRunCalls,
  reserveTalkRealtimeRelaySpeech,
  speakTalkRealtimeRelayLaterText,
  submitTalkRealtimeRelayRunResult,
} from "../talk/relay/operations.js";
import {
  beginSteeredConsultReply,
  STEERED_CONSULT_DELIVERY_ERROR,
  STEERED_CONSULT_REPLY_TIMEOUT_MS,
  type SteeredConsultOutcome,
} from "./chat-send-steered-consult-reply.js";

vi.mock(import("../talk/relay/operations.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  listTalkRealtimeRelayRunCalls: vi.fn(),
  speakTalkRealtimeRelayLaterText: vi.fn(async () => {}),
  submitTalkRealtimeRelayRunResult: vi.fn(async () => true),
}));
vi.mock(import("../../talk/client-voice-session.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveClientVoiceRunBinding: vi.fn(() => undefined),
}));
const runListeners = vi.hoisted(() => ({ live: 0 }));
vi.mock(import("../../infra/agent-events.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    onAgentEventForRun: (...args: Parameters<typeof actual.onAgentEventForRun>) => {
      const unsubscribe = actual.onAgentEventForRun(...args);
      runListeners.live++;
      return () => {
        runListeners.live--;
        unsubscribe();
      };
    },
  };
});

const CONSULT_PROVENANCE = { kind: "internal_system", sourceTool: "openclaw_agent_consult" };
const VOICE_BINDING = {
  agentId: "main",
  sessionKey: "agent:main:main",
  voiceSessionId: "voice-1",
} as never;
const relayCalls = (connId: string, runId: string) =>
  [{ session: { connId }, callId: runId, registration: {} }] as never[];
let activeRunCount = 0;
let activeRun = "active-run-0";
let ended: string[] = [];
let outcomes = new Map<string, SteeredConsultOutcome>();

function steer(
  consultRunId: string,
  options: { provenance?: unknown; requesterConnId?: string | null; signal?: AbortSignal } = {},
): boolean {
  const provenance = "provenance" in options ? options.provenance : CONSULT_PROVENANCE;
  const handle = beginSteeredConsultReply({
    ctx: provenance ? { InputProvenance: provenance as never } : {},
    requesterConnId:
      options.requesterConnId === null ? undefined : (options.requesterConnId ?? "talk-conn"),
    consultRunId,
    steeredRunId: activeRun,
  });
  void handle?.submitReply(options.signal ?? new AbortController().signal).then((outcome) => {
    outcomes.set(consultRunId, outcome);
    ended.push(consultRunId);
  });
  return handle !== undefined;
}

function emit(stream: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId: activeRun, stream, data });
}

function emitText(itemId: string, text: string) {
  emit("assistant", { itemId, text, delta: text });
}

function submissions(runId: string) {
  return vi
    .mocked(submitTalkRealtimeRelayRunResult)
    .mock.calls.map(([params]) => params)
    .filter((params) => params.calls.some(({ callId }) => callId === runId));
}

function laterTexts(runId: string) {
  return vi
    .mocked(speakTalkRealtimeRelayLaterText)
    .mock.calls.map(([params]) => params)
    .filter((params) => params.calls.some(({ callId }) => callId === runId));
}

async function settledResults(runId: string) {
  await vi.waitFor(() => expect(ended).toContain(runId));
  return submissions(runId).map(({ result }) => result);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listTalkRealtimeRelayRunCalls).mockImplementation(relayCalls);
  vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(undefined);
  resetAgentEventsForTest();
  activeRun = `active-run-${++activeRunCount}`;
  ended = [];
  outcomes = new Map();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("steered realtime Talk consult reply", () => {
  it("submits the first complete text written after the steer commit and speaks later text", async () => {
    emitText("cli", "Earlier text.");
    emit("tool", { phase: "start", name: "exec" });
    expect(steer("consult-1")).toBe(true);

    emit("assistant", { itemId: "cli", text: "Earlier text.\n\nI'll add", delta: "\n\nI'll add" });
    emit("assistant", {
      itemId: "cli",
      text: "Earlier text.\n\nI'll add the photos too.",
      delta: " the photos too.",
    });
    emit("thinking", { text: "reasoning stays private" });
    expect(submissions("consult-1")).toEqual([]);
    emit("tool", { phase: "start", name: "read" });
    await settledResults("consult-1");
    emitText("m3", "Later text.");
    emit("lifecycle", { phase: "end" });

    expect(submissions("consult-1")).toEqual([
      {
        calls: relayCalls("talk-conn", "consult-1"),
        signal: expect.any(AbortSignal),
        turn: expect.any(Object),
        result: { result: "I'll add the photos too." },
      },
    ]);
    expect(laterTexts("consult-1").map(({ text }) => text)).toEqual(["Later text."]);
  });

  it("uses complete commentary and per-message items, skipping silent replies", async () => {
    steer("consult-commentary");
    emitText("m1", "NO_REPLY");
    emit("tool", { phase: "start" });
    emit("item", { kind: "preamble", itemId: "c1", phase: "update", progressText: "Look" });
    expect(submissions("consult-commentary")).toEqual([]);
    emit("item", { kind: "preamble", itemId: "c1", phase: "end", progressText: "Looking now." });
    expect(await settledResults("consult-commentary")).toEqual([{ result: "Looking now." }]);

    steer("consult-message");
    emitText("m2", "First message.");
    emitText("m3", "Second");
    expect(await settledResults("consult-message")).toEqual([{ result: "First message." }]);
  });

  const preamble = (itemId: string, phase: string, progressText: string) =>
    emit("item", { kind: "preamble", itemId, phase, progressText });
  const toolStart = () => emit("tool", { phase: "start", name: "read" });

  it.each([
    {
      label: "commentary",
      before: () => preamble("p1", "update", "Checking the"),
      after: () => preamble("p1", "end", "Checking the calendar."),
    },
    {
      label: "a draft that turns out to be commentary",
      before: () => emitText("p1", "Checking the"),
      after: () => {
        emit("assistant", { itemId: "p1", text: "", delta: "", replace: true });
        preamble("p1", "end", "Checking the calendar.");
      },
    },
    {
      label: "streamed text",
      before: () => emitText("m1", "Checking the"),
      after: () => {
        emit("assistant", { itemId: "m1", text: "Checking the calendar.", delta: " calendar." });
        toolStart();
      },
    },
    {
      label: "a completed answer",
      before: () => emitText("m1", "Your calendar is empty."),
      after: () => emit("assistant", { completedText: "Your calendar is empty." }),
    },
    {
      label: "commentary that the runtime held back",
      before: () => markAgentRunTextOpen(activeRun),
      after: () => {
        preamble("commentary-1", "end", "Checking the calendar.");
        toolStart();
      },
    },
    {
      label: "an answer that the runtime held back",
      before: () => markAgentRunTextOpen(activeRun),
      after: () => {
        emitText("cli", "Your calendar is empty.");
        emit("assistant", { completedText: "Your calendar is empty." });
      },
    },
  ])("skips $label begun before the steer", async ({ before, after }) => {
    registerAgentRunContext(activeRun, { sessionKey: "agent:main:main" });
    before();
    steer("consult-1");
    after();
    preamble("p2", "end", "I'll add the photos too.");

    await expect(settledResults("consult-1")).resolves.toEqual([
      { result: "I'll add the photos too." },
    ]);
  });

  it.each([
    { label: "commentary", finish: () => preamble("p1", "end", "Checking.") },
    { label: "a tool start", finish: toolStart },
    {
      label: "a completed answer",
      finish: () => emit("assistant", { completedText: "Checking." }),
    },
  ])("takes the next text when $label finished before the steer", async ({ finish }) => {
    registerAgentRunContext(activeRun, { sessionKey: "agent:main:main" });
    emitText("cli", "Checking.");
    finish();
    steer("consult-1");
    emit("assistant", { itemId: "cli", text: "Checking.\n\nDone.", delta: "\n\nDone." });
    toolStart();

    await expect(settledResults("consult-1")).resolves.toEqual([{ result: "Done." }]);
  });

  const LOOKUP = "I'll look that up.";
  const ANSWER = "The network is called Blue Pelican.";
  it.each([
    {
      runtime: "claude-cli commentary",
      lookup: () => preamble("commentary-1", "end", LOOKUP),
      answer: () => preamble("commentary-2", "end", ANSWER),
    },
    {
      runtime: "a claude-cli message completed after streaming",
      lookup: () => preamble("commentary-1", "end", LOOKUP),
      answer: () => {
        emitText("cli", ANSWER);
        emit("assistant", { completedText: ANSWER });
      },
    },
    {
      runtime: "embedded commentary",
      lookup: () => {
        preamble("m1", "update", "I'll look");
        preamble("m1", "end", LOOKUP);
      },
      answer: () => preamble("m2", "end", ANSWER),
    },
    {
      runtime: "embedded text that also ends as commentary",
      lookup: () => {
        emitText("m1", LOOKUP);
        preamble("m1", "end", LOOKUP);
      },
      answer: () => {
        emitText("m2", ANSWER);
        toolStart();
        preamble("m2", "end", ANSWER);
      },
    },
  ])("keeps speaking after a lookup line: $runtime", async ({ lookup, answer }) => {
    vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(VOICE_BINDING);
    steer("consult-1");
    lookup();
    toolStart();
    answer();
    toolStart();
    emitText("last", "Storage is fine.");
    emit("lifecycle", { phase: "end" });

    await expect(settledResults("consult-1")).resolves.toEqual([{ result: LOOKUP }]);
    expect(laterTexts("consult-1")).toEqual([
      expect.objectContaining({ text: ANSWER, activeRunId: activeRun }),
    ]);
    expect(laterTexts("consult-1")[0]?.signal.aborted).toBe(false);
  });

  it("gives later text to the newest consult, even if it repeats an earlier answer", async () => {
    steer("consult-old");
    preamble("p1", "end", ANSWER);
    steer("consult-new");
    preamble("p2", "end", ANSWER);
    preamble("p3", "end", "Anything else?");

    expect(await settledResults("consult-old")).toEqual([{ result: ANSWER }]);
    expect(await settledResults("consult-new")).toEqual([{ result: ANSWER }]);
    expect(laterTexts("consult-old")).toEqual([]);
    expect(laterTexts("consult-new").map(({ text }) => text)).toEqual(["Anything else?"]);
  });

  it("gives text that the runtime held back to the consult it began under", async () => {
    registerAgentRunContext(activeRun, { sessionKey: "agent:main:main" });
    steer("consult-old");
    preamble("p1", "end", ANSWER);
    markAgentRunTextOpen(activeRun);
    steer("consult-new");
    preamble("p2", "end", "Your calendar is empty too.");
    preamble("p3", "end", "I'll add the photos too.");

    expect(await settledResults("consult-new")).toEqual([{ result: "I'll add the photos too." }]);
    expect(laterTexts("consult-old").map(({ text }) => text)).toEqual([
      "Your calendar is empty too.",
    ]);
  });

  it("speaks later text in order, once the reply is out, until the active run is stopped", async () => {
    const submission = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
    const sharedCalls = relayCalls("talk-conn", "consult-1") as ReturnType<
      typeof listTalkRealtimeRelayRunCalls
    >;
    vi.mocked(listTalkRealtimeRelayRunCalls).mockReturnValue(sharedCalls);
    steer("consult-1");
    preamble("p1", "end", LOOKUP);
    preamble("p2", "end", ANSWER);
    preamble("p3", "end", "Anything else?");
    const [, second] = laterTexts("consult-1");
    const next = reserveTalkRealtimeRelaySpeech(sharedCalls);
    let replyOut = false;
    void next
      .waitForEarlier(sharedCalls[0]!.session, new AbortController().signal)
      ?.then(() => (replyOut = true));
    await vi.waitFor(() => expect(submissions("consult-1")).toHaveLength(1));
    expect(replyOut).toBe(false);

    submission.resolve(true);
    await settledResults("consult-1");
    await vi.waitFor(() => expect(replyOut).toBe(true));
    expect(second?.signal.aborted).toBe(false);
    emit("lifecycle", { phase: "end", aborted: true });
    expect(second?.signal.aborted).toBe(true);
  });

  it("still speaks finished later text if the active run fails", async () => {
    steer("consult-later");
    preamble("p1", "end", LOOKUP);
    preamble("p2", "end", ANSWER);
    emit("lifecycle", { phase: "error", error: "provider failed", executionSettled: true });
    await settledResults("consult-later");
    expect(laterTexts("consult-later")).toEqual([expect.objectContaining({ text: ANSWER })]);
    expect(laterTexts("consult-later")[0]?.signal.aborted).toBe(false);
  });

  it("falls back to the active run's final answer, or submits nothing", async () => {
    steer("consult-final");
    emitText("m1", "All done.");
    emit("lifecycle", { phase: "end" });
    expect(await settledResults("consult-final")).toEqual([{ result: "All done." }]);

    steer("consult-empty");
    emitText("m2", "NO_REPLY");
    emit("lifecycle", { phase: "end" });
    expect(await settledResults("consult-empty")).toEqual([]);
  });

  const cancelled = buildRealtimeVoiceAgentCancelProviderResult();
  const failed = { error: RUN_FAILURE_FALLBACK_SUMMARY };
  const COMPLETED = { kind: "completed" };
  const ABORTED = { kind: "aborted" };
  const timedOut = { error: renderClassifiedAssistantRequestFailureCopy({ reason: "timeout" }) };
  const timeout = { phase: "end", stopReason: "timeout", timeoutPhase: "provider" };
  describe.each([
    { owner: "voice-owned", binding: VOICE_BINDING },
    { owner: "text-owned", binding: undefined },
  ])("with a $owner active run", ({ binding }) => {
    it.each([
      ["error", { phase: "error", error: "provider failed", executionSettled: true }, failed],
      ["aborted flag", { phase: "end", aborted: true }, cancelled],
      ["aborted stop reason", { phase: "end", stopReason: "aborted" }, cancelled],
      ["user stop", { phase: "end", status: "cancelled", stopReason: "rpc" }, cancelled],
      ["aborted error phase", { phase: "error", aborted: true, error: "stopped" }, cancelled],
      ["timeout", timeout, timedOut],
      ["timeout with a private error", { ...timeout, error: "PRIVATE_DIAGNOSTIC" }, timedOut],
      [
        "timeout with its own notice",
        { ...timeout, summaryAsTitle: true, errorNotice: "Provider is busy." },
        { error: "Provider is busy." },
      ],
      ["blocked end", { phase: "end", livenessState: "blocked", error: "blocked" }, failed],
    ])("drops unfinished text but keeps accepted text on %s", async (_name, data, expected) => {
      vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(binding);
      steer("consult-finished");
      emitText("m1", "Finished sentence.");
      emit("tool", { phase: "start" });
      expect(await settledResults("consult-finished")).toEqual([{ result: "Finished sentence." }]);
      steer("consult-partial");
      emitText("m2", "Unfinished sen");
      emit("lifecycle", data);

      expect(submissions("consult-finished")).toHaveLength(1);
      expect(await settledResults("consult-partial")).toEqual([expected]);
      expect(outcomes.get("consult-finished")).toEqual(COMPLETED);
      expect(outcomes.get("consult-partial")).toEqual(
        "error" in expected ? { kind: "error", errorMessage: expected.error } : ABORTED,
      );
    });
  });

  it("waits for a retry before reporting an attempt error", async () => {
    vi.useFakeTimers();
    steer("consult-retried");
    emitText("m1", "Unfinished sen");
    emit("lifecycle", { phase: "error", error: "provider failed" });
    emit("lifecycle", { phase: "start", startedAt: Date.now() });
    await vi.advanceTimersByTimeAsync(AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
    emitText("m2", "Answer after retry.");
    emit("tool", { phase: "start" });
    expect(await settledResults("consult-retried")).toEqual([{ result: "Answer after retry." }]);

    steer("consult-failed");
    emit("lifecycle", { phase: "error", error: "provider failed" });
    await vi.advanceTimersByTimeAsync(AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
    expect(await settledResults("consult-failed")).toEqual([failed]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [
      "a composed notice used as summary",
      { summaryAsTitle: true, errorNotice: "Provider is busy. Try again." },
      undefined,
      "Provider is busy. Try again.",
    ],
    ["a local diagnostic under default settings", {}, undefined, RUN_FAILURE_FALLBACK_SUMMARY],
    [
      "hidden provider details",
      { errorNotice: "Provider is busy. Try again." },
      { messages: { providerErrorDetails: { direct: false } } },
      RUN_FAILURE_FALLBACK_SUMMARY,
    ],
    [
      "a raw error notice without a public summary",
      {
        livenessState: "blocked",
        errorNotice:
          "LLM request rejected: ENOENT: PRIVATE_DIAGNOSTIC /home/agent/.openclaw/x.jsonl",
        errorObservation: {
          provider: "stub",
          model: "scripted",
          failoverReason: "format",
          providerRuntimeFailureKind: "schema",
          httpStatus: 400,
        },
      },
      undefined,
      PROVIDER_SCHEMA_REJECTION_USER_TEXT,
    ],
    [
      "a raw notice with an error details suffix",
      {
        errorNotice: "PRIVATE_DIAGNOSTIC rejected\n\nError details: upstream said no",
        errorObservation: { failoverReason: "rate_limit", httpStatus: 429 },
      },
      undefined,
      renderClassifiedAssistantRequestFailureCopy({ reason: "rate_limit", status: 429 }),
    ],
    [
      "an auth failure",
      {
        errorNotice: "PRIVATE_DIAGNOSTIC 401 for key in /home/agent/.openclaw/auth.json",
        errorObservation: { failoverReason: "auth", httpStatus: 401 },
      },
      undefined,
      renderClassifiedAssistantRequestFailureCopy({ reason: "auth", status: 401 }),
    ],
  ] as const)(
    "never exposes the private provider error for %s",
    async (_name, notice, config, expected) => {
      if (config) {
        setRuntimeConfigSnapshot(config as never);
      }
      try {
        steer("consult-private-error");
        emit("lifecycle", {
          phase: "error",
          executionSettled: true,
          error: "PRIVATE_DIAGNOSTIC failed to persist /home/agent/.openclaw/agents/main/x.jsonl",
          ...notice,
        });
        expect(await settledResults("consult-private-error")).toEqual([{ error: expected }]);
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("gives text from one boundary to the newest consult only", async () => {
    steer("consult-old");
    steer("consult-new");
    emitText("m1", "Both answered.");
    emit("tool", { phase: "start" });
    expect(await settledResults("consult-new")).toEqual([{ result: "Both answered." }]);
    expect(await settledResults("consult-old")).toEqual([]);
  });

  it("releases a consult on timeout or stop, and speaks late text only after a timeout", async () => {
    vi.useFakeTimers();
    steer("consult-timeout");
    await vi.advanceTimersByTimeAsync(STEERED_CONSULT_REPLY_TIMEOUT_MS);
    const controller = new AbortController();
    steer("consult-stopped", { signal: controller.signal });
    controller.abort();
    steer("consult-stopped-before", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual(["consult-timeout", "consult-stopped", "consult-stopped-before"]);

    emitText("m1", "It took a while.");
    emit("lifecycle", { phase: "end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(submitTalkRealtimeRelayRunResult).not.toHaveBeenCalled();
    expect(vi.mocked(speakTalkRealtimeRelayLaterText).mock.calls).toEqual([
      [
        expect.objectContaining({
          calls: relayCalls("talk-conn", "consult-timeout"),
          text: "It took a while.",
        }),
      ],
    ]);
  });

  it.each([
    { label: "accepts", accepted: true, expected: COMPLETED },
    {
      label: "rejects",
      accepted: false,
      expected: { kind: "error", errorMessage: STEERED_CONSULT_DELIVERY_ERROR },
    },
  ])("waits until the provider $label the reply", async ({ accepted, expected }) => {
    const submission = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
    steer("consult-pending");
    emitText("m1", "An answer.");
    emit("tool", { phase: "start" });
    await vi.waitFor(() => expect(submissions("consult-pending")).toHaveLength(1));
    expect(ended).toEqual([]);

    submission.resolve(accepted);
    await settledResults("consult-pending");
    expect(outcomes.get("consult-pending")).toEqual(expected);
  });

  it("does not wait for a pending submission after stop", async () => {
    const submission = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
    const controller = new AbortController();
    steer("consult-stopped-pending", { signal: controller.signal });
    emitText("m1", "An answer.");
    emit("tool", { phase: "start" });
    await vi.waitFor(() => expect(submissions("consult-stopped-pending")).toHaveLength(1));

    const { signal } = vi.mocked(submitTalkRealtimeRelayRunResult).mock.lastCall![0];
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
    await settledResults("consult-stopped-pending");
    expect(outcomes.get("consult-stopped-pending")).toEqual(COMPLETED);
    submission.resolve(false);
  });

  it.each([
    { label: "stops", data: { phase: "end", aborted: true }, stopped: true },
    { label: "ends", data: { phase: "end" }, stopped: false },
  ])("settles a reply that waits while the active run $label", async ({ data, stopped }) => {
    const submission = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
    steer("consult-waiting");
    emitText("m1", "An answer.");
    emit("tool", { phase: "start" });
    await vi.waitFor(() => expect(submissions("consult-waiting")).toHaveLength(1));

    emit("lifecycle", data);
    expect(submissions("consult-waiting")[0]?.signal.aborted).toBe(stopped);
    submission.resolve(true);
    expect(await settledResults("consult-waiting")).toEqual([
      { result: "An answer." },
      ...(stopped ? [buildRealtimeVoiceAgentCancelProviderResult()] : []),
    ]);
    expect(submissions("consult-waiting").at(-1)?.signal.aborted).toBe(false);
    expect(outcomes.get("consult-waiting")).toEqual(stopped ? ABORTED : COMPLETED);
  });

  it.each([
    { label: "stopped", data: { phase: "end", aborted: true }, expected: ABORTED },
    {
      label: "failed",
      data: { phase: "error", error: "provider failed", executionSettled: true },
      expected: { kind: "error", errorMessage: RUN_FAILURE_FALLBACK_SUMMARY },
    },
  ])("reports a $label run without waiting for its notice", async ({ data, expected }) => {
    const notice = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(notice.promise);
    steer("consult-notice");
    emit("lifecycle", data);
    expect(await settledResults("consult-notice")).toHaveLength(1);
    expect(outcomes.get("consult-notice")).toEqual(expected);
    notice.reject(new Error("offline"));
  });

  it.each([
    {
      label: "stopped",
      data: { phase: "end", aborted: true },
      result: cancelled,
      expected: ABORTED,
    },
    {
      label: "failed",
      data: { phase: "error", error: "provider failed", executionSettled: true },
      result: failed,
      expected: { kind: "error", errorMessage: RUN_FAILURE_FALLBACK_SUMMARY },
    },
  ])(
    "reports a $label run without waiting for its withdrawn reply",
    async ({ data, result, expected }) => {
      const submission = createDeferredCore<boolean>();
      vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
      steer("consult-withdrawn");
      emitText("m1", "An answer.");
      emit("tool", { phase: "start" });
      await vi.waitFor(() => expect(submissions("consult-withdrawn")).toHaveLength(1));
      emit("lifecycle", data);

      expect((await settledResults("consult-withdrawn")).at(-1)).toEqual(result);
      expect(submissions("consult-withdrawn")[0]?.signal.aborted).toBe(true);
      expect(outcomes.get("consult-withdrawn")).toEqual(expected);
      submission.resolve(true);
    },
  );

  it("drops a held reply on stop after a newer consult took over", async () => {
    const submission = createDeferredCore<boolean>();
    vi.mocked(submitTalkRealtimeRelayRunResult).mockReturnValueOnce(submission.promise);
    const listenersBefore = runListeners.live;
    steer("consult-old");
    preamble("p1", "end", ANSWER);
    await vi.waitFor(() => expect(submissions("consult-old")).toHaveLength(1));
    steer("consult-new");
    preamble("p2", "end", "Anything else?");
    expect(await settledResults("consult-new")).toEqual([{ result: "Anything else?" }]);
    expect(submissions("consult-old")[0]?.signal.aborted).toBe(false);

    emit("lifecycle", { phase: "end", aborted: true });
    expect(submissions("consult-old")[0]?.signal.aborted).toBe(true);
    submission.resolve(true);
    expect((await settledResults("consult-old")).at(-1)).toEqual(cancelled);
    expect(laterTexts("consult-old")).toEqual([]);
    expect(runListeners.live).toBe(listenersBefore);
  });

  it("drops its listener and timer once the active run ends", async () => {
    vi.useFakeTimers();
    const listenersBefore = runListeners.live;
    steer("consult-run-end");
    expect([runListeners.live - listenersBefore, vi.getTimerCount()]).toEqual([1, 1]);
    emit("lifecycle", { phase: "end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual(["consult-run-end"]);
    expect([runListeners.live - listenersBefore, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it.each([
    ["ordinary chat steering", { provenance: undefined }, true],
    ["a consult without a requester connection", { requesterConnId: null }, true],
    ["a consult without a relay call", {}, false],
  ] as const)("does not wait for %s", (_name, options, relayCall) => {
    if (!relayCall) {
      vi.mocked(listTalkRealtimeRelayRunCalls).mockReturnValue([]);
    }
    const listenersBefore = runListeners.live;
    expect(steer("plain", options)).toBe(false);
    expect(runListeners.live).toBe(listenersBefore);
  });

  it("keeps only the run's last segment for a Talk consult that owns the active run", async () => {
    vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(VOICE_BINDING);
    steer("consult-interim-owned");
    emitText("m1", "Interim answer.");
    emit("tool", { phase: "start" });
    await settledResults("consult-interim-owned");
    expect(submissions("consult-interim-owned")).toEqual([
      expect.objectContaining({
        result: { result: "Interim answer." },
        spoken: { activeRunId: activeRun, text: "Interim answer." },
      }),
    ]);

    steer("consult-last-owned");
    emitText("m2", "Final answer.");
    emit("lifecycle", { phase: "end" });
    expect(await settledResults("consult-last-owned")).toEqual([]);
    expect(resolveClientVoiceRunBinding).toHaveBeenCalledWith(activeRun);
  });
});
