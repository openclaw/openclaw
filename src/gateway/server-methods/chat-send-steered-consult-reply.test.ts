import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import {
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderClassifiedAssistantRequestFailureCopy,
} from "../../shared/provider-run-failure-presentation.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../shared/run-failure-notice.js";
import { TALK_CONSULT_VOICE_REPLY_FIELD } from "../../shared/talk-consult-voice-reply.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { broadcastChatError, broadcastChatFinal, broadcastChatTerminal } from "./chat-broadcast.js";
import {
  beginSteeredConsultReply,
  handOffSteeredConsultReply,
  STEERED_CONSULT_REPLY_TIMEOUT_MS,
} from "./chat-send-steered-consult-reply.js";
import type { GatewayRequestContext } from "./types.js";

vi.mock("./chat-broadcast.js", () => ({
  broadcastChatFinal: vi.fn(),
  broadcastChatError: vi.fn(),
  broadcastChatTerminal: vi.fn(),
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
vi.mock(import("../agent-turn/agent-job.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setGatewayDedupeEntry: vi.fn(),
}));

let activeRunCount = 0;
let activeRun = "active-run-0";
const CONSULT_PROVENANCE = { kind: "internal_system", sourceTool: "openclaw_agent_consult" };

let abortMarkers: Set<string>;
const broadcastToConnIds = vi.fn();

function steer(
  clientRunId: string,
  options: { provenance?: unknown; requesterConnId?: string | null } = {},
): boolean {
  const provenance = "provenance" in options ? options.provenance : CONSULT_PROVENANCE;
  const handle = beginSteeredConsultReply({
    ctx: provenance ? { InputProvenance: provenance as never } : {},
    requesterConnId:
      options.requesterConnId === null ? undefined : (options.requesterConnId ?? "talk-conn"),
    steeredRunId: activeRun,
  });
  if (!handle) {
    return false;
  }
  handOffSteeredConsultReply(handle, {
    context: {
      chatRunState: { hasAbortMarker: (runId: string) => abortMarkers.has(runId) },
      dedupe: new Map(),
      broadcastToConnIds,
    } as unknown as GatewayRequestContext,
    session: { agentId: "main", clientRunId, sessionKey: "agent:main:main" },
    jobSession: captureAgentJobSession(undefined),
    abortSignal: new AbortController().signal,
  });
  return true;
}

function emit(stream: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId: activeRun, stream, data });
}

function finalsFor(runId: string) {
  return vi
    .mocked(broadcastChatFinal)
    .mock.calls.map(([params]) => params)
    .filter((params) => params.runId === runId);
}

function spokenText(runId: string) {
  const [final] = finalsFor(runId);
  const message = (final as { privateDisplay?: { message?: { text?: unknown } } } | undefined)
    ?.privateDisplay?.message;
  return message?.text;
}

function dedupeStatuses(runId: string) {
  return vi
    .mocked(setGatewayDedupeEntry)
    .mock.calls.map(([params]) => params)
    .filter((params) => params.key === `chat:${runId}`)
    .map((params) => (params.entry.payload as { status?: string }).status);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(undefined);
  resetAgentEventsForTest();
  activeRun = `active-run-${++activeRunCount}`;
  abortMarkers = new Set();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("steered realtime Talk consult reply", () => {
  it("finishes the consult with the first complete text written after the steer commit", async () => {
    emit("assistant", { itemId: "cli", text: "Earlier text.", delta: "Earlier text." });
    emit("tool", { phase: "start", name: "exec" });

    expect(steer("consult-1")).toBe(true);
    expect(finalsFor("consult-1")).toHaveLength(0);
    expect(dedupeStatuses("consult-1")).toEqual(["accepted"]);

    emit("assistant", { itemId: "cli", text: "Earlier text.\n\nI'll add", delta: "\n\nI'll add" });
    emit("assistant", {
      itemId: "cli",
      text: "Earlier text.\n\nI'll add the photos too.",
      delta: " the photos too.",
    });
    emit("thinking", { text: "reasoning stays private" });
    expect(finalsFor("consult-1")).toHaveLength(0);
    emit("tool", { phase: "start", name: "read" });
    await vi.waitFor(() => expect(finalsFor("consult-1")).toHaveLength(1));

    expect(spokenText("consult-1")).toBe("I'll add the photos too.");
    expect(finalsFor("consult-1")[0]).toMatchObject({
      privateDisplay: { connId: "talk-conn" },
      terminalEntry: undefined,
    });
    expect(finalsFor("consult-1")[0]).not.toHaveProperty("message");
    expect(finalsFor("consult-1")[0]).toMatchObject({
      privateDisplay: { message: { [TALK_CONSULT_VOICE_REPLY_FIELD]: true } },
    });
    expect(dedupeStatuses("consult-1")).toEqual(["accepted", "ok"]);

    emit("assistant", { itemId: "m3", text: "Later text.", delta: "Later text." });
    emit("lifecycle", { phase: "end" });
    expect(finalsFor("consult-1")).toHaveLength(1);
  });

  it("uses complete commentary and per-message items, skipping silent replies", async () => {
    steer("consult-commentary");
    emit("assistant", { itemId: "m1", text: "NO_REPLY", delta: "NO_REPLY" });
    emit("tool", { phase: "start" });
    emit("item", { kind: "preamble", itemId: "c1", phase: "update", progressText: "Look" });
    expect(finalsFor("consult-commentary")).toHaveLength(0);
    emit("item", { kind: "preamble", itemId: "c1", phase: "end", progressText: "Looking now." });
    await vi.waitFor(() => expect(finalsFor("consult-commentary")).toHaveLength(1));
    expect(spokenText("consult-commentary")).toBe("Looking now.");

    steer("consult-message");
    emit("assistant", { itemId: "m2", text: "First message.", delta: "First message." });
    emit("assistant", { itemId: "m3", text: "Second", delta: "Second" });
    await vi.waitFor(() => expect(finalsFor("consult-message")).toHaveLength(1));
    expect(spokenText("consult-message")).toBe("First message.");
  });

  it("falls back to the active run's final answer, or to an empty final", async () => {
    steer("consult-final");
    emit("assistant", { itemId: "m1", text: "All done.", delta: "All done." });
    emit("lifecycle", { phase: "end" });
    await vi.waitFor(() => expect(finalsFor("consult-final")).toHaveLength(1));
    expect(spokenText("consult-final")).toBe("All done.");

    steer("consult-empty");
    emit("assistant", { itemId: "m2", text: "NO_REPLY", delta: "NO_REPLY" });
    emit("lifecycle", { phase: "end" });
    await vi.waitFor(() => expect(finalsFor("consult-empty")).toHaveLength(1));
    expect(finalsFor("consult-empty")[0]).not.toHaveProperty("privateDisplay");
    expect(dedupeStatuses("consult-empty")).toEqual(["accepted", "ok"]);
  });

  it("ends the consult when the active run fails or is aborted", async () => {
    steer("consult-error");
    emit("lifecycle", { phase: "error", error: "provider failed" });
    await vi.waitFor(() =>
      expect(broadcastChatError).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "consult-error",
          errorMessage: RUN_FAILURE_FALLBACK_SUMMARY,
        }),
      ),
    );
    expect(dedupeStatuses("consult-error")).toEqual(["accepted", "error"]);

    steer("consult-aborted");
    emit("lifecycle", { phase: "end", aborted: true, stopReason: "aborted" });
    await vi.waitFor(() =>
      expect(broadcastChatTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "consult-aborted", state: "aborted" }),
      ),
    );
    expect(dedupeStatuses("consult-aborted")).toEqual(["accepted", "timeout"]);
    expect(finalsFor("consult-error")).toHaveLength(0);
    expect(finalsFor("consult-aborted")).toHaveLength(0);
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
          error: "PRIVATE_DIAGNOSTIC failed to persist /home/agent/.openclaw/agents/main/x.jsonl",
          ...notice,
        });
        await vi.waitFor(() => expect(broadcastChatError).toHaveBeenCalled());
        const [errorBroadcast] = vi.mocked(broadcastChatError).mock.calls[0]!;
        expect(errorBroadcast.errorMessage).toBe(expected);
        const dedupe = vi
          .mocked(setGatewayDedupeEntry)
          .mock.calls.map(([params]) => params.entry)
          .at(-1);
        expect(JSON.stringify(dedupe)).not.toContain("PRIVATE_DIAGNOSTIC");
        expect(dedupe).toMatchObject({ payload: { status: "error", summary: expected } });
        errorBroadcast.context.broadcast("chat", { runId: "consult-private-error" });
        expect(broadcastToConnIds).toHaveBeenCalledWith(
          "chat",
          { runId: "consult-private-error" },
          new Set(["talk-conn"]),
          undefined,
        );
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("gives text from one boundary to the newest consult only", async () => {
    steer("consult-old");
    steer("consult-new");
    emit("assistant", { itemId: "m1", text: "Both answered.", delta: "Both answered." });
    emit("tool", { phase: "start" });
    await vi.waitFor(() => expect(finalsFor("consult-old")).toHaveLength(1));
    expect(spokenText("consult-new")).toBe("Both answered.");
    expect(finalsFor("consult-old")[0]).not.toHaveProperty("privateDisplay");
  });

  it("releases a consult on timeout without a late duplicate and respects abort markers", async () => {
    vi.useFakeTimers();
    steer("consult-timeout");
    await vi.advanceTimersByTimeAsync(STEERED_CONSULT_REPLY_TIMEOUT_MS);
    expect(finalsFor("consult-timeout")).toHaveLength(1);
    expect(finalsFor("consult-timeout")[0]).not.toHaveProperty("privateDisplay");
    emit("assistant", { itemId: "m1", text: "Too late.", delta: "Too late." });
    emit("lifecycle", { phase: "end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(finalsFor("consult-timeout")).toHaveLength(1);

    steer("consult-abort");
    abortMarkers.add("consult-abort");
    emit("assistant", { itemId: "m2", text: "Answer.", delta: "Answer." });
    emit("lifecycle", { phase: "end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(finalsFor("consult-abort")).toHaveLength(0);
    expect(dedupeStatuses("consult-abort")).toEqual(["accepted"]);
  });

  it("drops its listener and timer once the active run ends", async () => {
    vi.useFakeTimers();
    const listenersBefore = runListeners.live;
    steer("consult-run-end");
    expect([runListeners.live - listenersBefore, vi.getTimerCount()]).toEqual([1, 1]);
    emit("lifecycle", { phase: "end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(finalsFor("consult-run-end")).toHaveLength(1);
    expect([runListeners.live - listenersBefore, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it.each([
    ["ordinary chat steering", { provenance: undefined }],
    ["a consult without a requester connection", { requesterConnId: null }],
  ] as const)("does not wait for %s", (_name, options) => {
    expect(steer("plain", options)).toBe(false);
    emit("assistant", { itemId: "m1", text: "Reply.", delta: "Reply." });
    emit("lifecycle", { phase: "end" });
    expect(finalsFor("plain")).toHaveLength(0);
    expect(dedupeStatuses("plain")).toEqual([]);
  });

  it("keeps only the run's last segment for a Talk consult that owns the active run", async () => {
    vi.mocked(resolveClientVoiceRunBinding).mockReturnValue({
      agentId: "main",
      sessionKey: "agent:main:main",
      voiceSessionId: "voice-1",
    } as never);
    steer("consult-interim-owned");
    emit("assistant", { itemId: "m1", text: "Interim answer.", delta: "Interim answer." });
    emit("tool", { phase: "start" });
    await vi.waitFor(() => expect(finalsFor("consult-interim-owned")).toHaveLength(1));
    expect(spokenText("consult-interim-owned")).toBe("Interim answer.");

    steer("consult-last-owned");
    emit("assistant", { itemId: "m2", text: "Final answer.", delta: "Final answer." });
    emit("lifecycle", { phase: "end" });
    await vi.waitFor(() => expect(finalsFor("consult-last-owned")).toHaveLength(1));
    expect(finalsFor("consult-last-owned")[0]).not.toHaveProperty("privateDisplay");
    expect(resolveClientVoiceRunBinding).toHaveBeenCalledWith(activeRun);
  });
});
