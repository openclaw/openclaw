import { describe, expect, it, vi } from "vitest";
import {
  isRealtimeVoiceAgentCancelRequest,
  type RealtimeVoiceAgentRunActivity,
} from "./agent-run-control-shared.js";
import {
  classifyRealtimeVoiceAgentControlText as classify,
  controlRealtimeVoiceAgentRun,
  controlTalkAgentRun,
  parseRealtimeVoiceAgentControlToolArgs as parseArgs,
  resolveRealtimeVoiceAgentControlIntent as resolveIntent,
  shouldAutoControlRealtimeVoiceAgentText as shouldAutoControl,
} from "./agent-run-control.js";
import type { TalkEvent } from "./talk-events.js";

vi.mock("../agents/embedded-agent-runner/runs.js", () => {
  throw new Error("mutating run commands unavailable");
});

function createDeps(options: {
  activeSessionId?: string;
  unconfirmed?: boolean;
  activity?: RealtimeVoiceAgentRunActivity;
}) {
  return {
    abortEmbeddedAgentRun: vi.fn(() => true),
    queueEmbeddedAgentMessageWithOutcomeAsync: vi.fn(
      async (
        sessionId: string,
        _text: string,
        _options?: {
          steeringMode?: "all";
          isInboundUserMessage?: boolean;
          taskSuggestionDeliveryMode?: undefined;
        },
      ) => ({
        queued: true as const,
        sessionId,
        target: "embedded_run" as const,
        gatewayHealth: "live" as const,
        enqueuedAtMs: 123,
        ...(options.unconfirmed
          ? { transcriptCommit: "unconfirmed" as const, errorMessage: "receipt unavailable" }
          : {}),
      }),
    ),
    getDiagnosticSessionActivitySnapshot: vi.fn(() => options.activity ?? {}),
    resolveActiveEmbeddedRunSessionId: vi.fn(() => options.activeSessionId),
  };
}

function control(
  params: Partial<Parameters<typeof controlRealtimeVoiceAgentRun>[0]>,
  deps?: Parameters<typeof controlRealtimeVoiceAgentRun>[1],
) {
  return controlRealtimeVoiceAgentRun(
    { sessionKey: "agent:main:main", text: "status", mode: "status", ...params },
    deps,
  );
}

function progress(name: string, phase: string, seq = 1): TalkEvent {
  return {
    id: `event-${seq}`,
    type: "tool.progress",
    sessionId: "talk-1",
    seq,
    timestamp: new Date(seq - 1).toISOString(),
    mode: "realtime",
    transport: "gateway-relay",
    brain: "agent-consult",
    payload: { name, phase },
  };
}

function createRunTarget(runId = "owned-run") {
  return { runId, signal: new AbortController().signal, isCurrent: () => true };
}

describe("classifyRealtimeVoiceAgentControlText", () => {
  it("keeps ambiguous active-call speech out of automatic steering", () => {
    const safeDefault = {
      mode: "status",
      shouldAutoControl: false,
    };
    expect(resolveIntent({ text: "hello" })).toMatchObject(safeDefault);
    expect(shouldAutoControl("hi")).toBe(false);
    expect(shouldAutoControl("hey")).toBe(false);
    expect(shouldAutoControl("don't stop that")).toBe(false);
    expect(classify("stop it from using the slow path")).toBe("steer");
    expect(shouldAutoControl("stop it from using the slow path")).toBe(true);
    expect(shouldAutoControl("stop using the slow path")).toBe(true);
    expect(resolveIntent({ text: "¿cómo va esto?" })).toMatchObject(safeDefault);
    expect(shouldAutoControl("¿cómo va esto?")).toBe(false);
    expect(shouldAutoControl("actually focus on WebUI")).toBe(true);
  });

  it.each([
    "Отмени задачу",
    "Отмени, пожалуйста, задачу",
    "Отмени пожалуйста задачу",
    "Останови задачу",
    "Прекрати выполнение",
    "Отменить задачу",
    "Прекрати задачу",
    "останови выполнение",
    "Пожалуйста, отмени задачу.",
  ])("recognizes explicit Russian task cancellation %s", (text) => {
    expect(resolveIntent({ text })).toEqual({
      mode: "cancel",
      shouldAutoControl: true,
    });
    expect(shouldAutoControl(text)).toBe(true);
    expect(isRealtimeVoiceAgentCancelRequest(text)).toBe(true);
  });

  it.each([
    "Стоп",
    "Помолчи",
    "Не говори",
    "Дай сказать",
    "Не отменяй задачу",
    "Не останавливай задачу",
    "Не прекращай выполнение",
    "отмени подписку",
    "Не отменяй, пожалуйста, задачу",
  ])("keeps ambiguous or negated Russian speech %s out of automatic cancel", (text) => {
    expect(resolveIntent({ text })).toEqual({
      mode: "status",
      shouldAutoControl: false,
    });
    expect(shouldAutoControl(text)).toBe(false);
    expect(isRealtimeVoiceAgentCancelRequest(text)).toBe(false);
  });

  it("parses semantic realtime control tool calls", () => {
    const expectedSteer = { text: "revísalo en español", mode: "steer" };
    expect(parseArgs({ ...expectedSteer })).toStrictEqual(expectedSteer);
    expect(parseArgs({ message: "status?" })).toStrictEqual({
      text: "status?",
      mode: "status",
    });
    expect(parseArgs(JSON.stringify(expectedSteer))).toStrictEqual(expectedSteer);
  });
});

describe("controlRealtimeVoiceAgentRun", () => {
  it.each([null, "stale-run"])(
    "never falls back from exact selector %s to a shared global key",
    async (runId) => {
      const deps = createDeps({
        activeSessionId: "another-agent-session",
        activity: { hasActiveEmbeddedRun: true },
      });
      const target = runId ? createRunTarget(runId) : null;
      for (const mode of ["status", "cancel", "steer"] as const) {
        const result = await control(
          { sessionKey: "global", runTarget: target, text: mode, mode },
          deps,
        );
        expect(result.active).toBe(false);
      }
      expect(deps.resolveActiveEmbeddedRunSessionId).not.toHaveBeenCalled();
      expect(deps.getDiagnosticSessionActivitySnapshot).not.toHaveBeenCalled();
      expect(deps.abortEmbeddedAgentRun).not.toHaveBeenCalled();
      expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).not.toHaveBeenCalled();
    },
  );

  it.each(["provided callback", "legacy adapter"])(
    "controls the exact live owner through %s",
    async (route) => {
      const deps = createDeps({ activeSessionId: "another-agent-session" });
      const abort = vi.fn(() => true);
      const cancelRun = route === "provided callback" ? vi.fn(async () => true) : undefined;
      const resolveActiveEmbeddedRunOwnerByRunId = vi.fn(() => ({
        runId: "owned-run",
        sessionId: "owned-session",
        sessionKey: "global",
        abort,
      }));
      const result = await control(
        {
          sessionKey: "global",
          runTarget: createRunTarget(),
          text: "cancel",
          mode: "cancel",
          cancelRun,
        },
        { ...deps, resolveActiveEmbeddedRunOwnerByRunId },
      );
      expect(result).toMatchObject({ ok: true, sessionId: "owned-session", aborted: true });
      expect([...new Set(resolveActiveEmbeddedRunOwnerByRunId.mock.calls.flat())]).toEqual([
        "owned-run",
      ]);
      if (cancelRun) {
        expect(cancelRun).toHaveBeenCalledExactlyOnceWith("owned-run");
        expect(abort).not.toHaveBeenCalled();
      } else {
        expect(abort).toHaveBeenCalledOnce();
      }
      expect(deps.getDiagnosticSessionActivitySnapshot).toHaveBeenCalledExactlyOnceWith({
        sessionId: "owned-session",
      });
      expect(deps.resolveActiveEmbeddedRunSessionId).not.toHaveBeenCalled();
      expect(deps.abortEmbeddedAgentRun).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null])(
    "answers read-only status without mutating commands (target=%s)",
    async (runTarget) => {
      if (runTarget === null) {
        // mock-isolation: A null exact-run target must answer status even when global session-key projections cannot load.
        vi.doMock("../sessions/session-controller.queries.js", () => {
          throw new Error("session-key projections unavailable");
        });
      }
      try {
        await expect(
          control({ sessionKey: "agent:status-probe:main", runTarget }),
        ).resolves.toMatchObject({ ok: true, mode: "status", active: false, speak: true });
      } finally {
        vi.doUnmock("../sessions/session-controller.queries.js");
      }
    },
  );

  it.each([
    ["steer", "use the safer path"],
    ["followup", "also check the migration"],
  ] as const)("queues %s into the active embedded run", async (mode, text) => {
    const deps = createDeps({ activeSessionId: "session-active" });
    await expect(control({ text, mode }, deps)).resolves.toMatchObject({
      ok: true,
      mode,
      sessionKey: "agent:main:main",
      sessionId: "session-active",
      active: true,
      queued: true,
      speak: true,
      suppress: false,
    });
    const queuedText = deps.queueEmbeddedAgentMessageWithOutcomeAsync.mock.calls[0]?.[1] ?? "";
    expect(queuedText).toContain(text);
    if (mode === "followup") {
      expect(queuedText).toContain("Spoken follow-up for the current voice call.");
    }
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).toHaveBeenCalledWith(
      "session-active",
      mode === "steer" ? text : queuedText,
      {
        steeringMode: "all",
        debounceMs: 0,
        isInboundUserMessage: true,
        taskSuggestionDeliveryMode: undefined,
      },
    );
  });

  it("marks Talk steering from the chat window, but not plugin voice steering", async () => {
    const talkDeps = createDeps({ activeSessionId: "session-active" });
    await controlTalkAgentRun(
      {
        sessionKey: "agent:main:main",
        text: "use the safer path",
        mode: "steer",
        fromChatWindow: true,
      },
      talkDeps,
    );
    expect(talkDeps.queueEmbeddedAgentMessageWithOutcomeAsync.mock.calls[0]?.[2]).toMatchObject({
      fromChatWindow: true,
    });
    const pluginDeps = createDeps({ activeSessionId: "session-active" });
    await control({ text: "use the safer path", mode: "steer" }, pluginDeps);
    expect(
      pluginDeps.queueEmbeddedAgentMessageWithOutcomeAsync.mock.calls[0]?.[2],
    ).not.toHaveProperty("fromChatWindow");
  });

  it("steers with the paired device of the Talk caller", async () => {
    const deps = createDeps({ activeSessionId: "session-active" });
    await control(
      {
        text: "use the safer path",
        mode: "steer",
        getToolAuthorityOverlay: () => ({
          senderIsOwner: true,
          disableTools: false,
          traceAuthorized: false,
          approvalReviewerDeviceId: "device-a",
        }),
      },
      deps,
    );
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync.mock.calls[0]?.[2]).toMatchObject({
      isInboundUserMessage: true,
      inputRequesterDeviceId: "device-a",
    });
  });

  it("reports unconfirmed followup without claiming success or sending again", async () => {
    const deps = createDeps({ activeSessionId: "session-active", unconfirmed: true });
    const result = await control({ text: "continue", mode: "followup" }, deps);
    expect(result).toMatchObject({
      ok: false,
      queued: true,
      reason: "delivery_unconfirmed",
      speak: true,
      show: true,
      suppress: false,
    });
    expect(result.message).toContain("could not confirm");
    expect(result.message).toContain("not sent again");
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).toHaveBeenCalledOnce();
    expect(deps.abortEmbeddedAgentRun).not.toHaveBeenCalled();
  });

  it("refuses a source-bound control with only the shipped narrow V1 callback", async () => {
    const deps = createDeps({ activeSessionId: "owned-session" });
    const result = await control(
      {
        sessionKey: "global",
        runTarget: createRunTarget(),
        mode: "steer",
        text: "source-bound",
      },
      {
        ...deps,
        resolveActiveEmbeddedRunOwnerByRunId: () => ({
          runId: "owned-run",
          sessionId: "owned-session",
          sessionKey: "global",
          abort: () => true,
        }),
      },
    );
    expect(result).toMatchObject({
      ok: false,
      queued: false,
      reason: "guarded_injection_unsupported",
    });
    expect(result.message).toContain("cannot safely accept scoped voice steering");
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).not.toHaveBeenCalled();
  });

  it("cancels the active run without queueing a steering message", async () => {
    const deps = createDeps({ activeSessionId: "session-active" });
    await expect(control({ text: "stop", mode: "cancel" }, deps)).resolves.toMatchObject({
      ok: true,
      mode: "cancel",
      sessionId: "session-active",
      aborted: true,
      providerResult: {
        status: "cancelled",
        message: "Cancelled the active OpenClaw run.",
      },
    });
    expect(deps.abortEmbeddedAgentRun).toHaveBeenCalledWith("session-active");
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "diagnostic run activity without Talk events",
      options: {
        activity: {
          activeWorkKind: "tool_call",
          hasActiveEmbeddedRun: true,
          activeToolName: "exec_command",
        },
      },
      params: { sessionKey: "agent:main:discord:channel:1001", text: "what are you doing" },
      active: true,
      message: "OpenClaw is running exec_command.",
    },
    {
      name: "ended run ignoring stale control progress",
      options: {},
      params: { recentEvents: [progress("openclaw_agent_control", "status")] },
      active: false,
      message: "I'm not working on an active request right now.",
    },
    {
      name: "active run ignoring control progress",
      options: { activeSessionId: "session-active" },
      params: {
        recentEvents: [
          progress("exec_command", "running"),
          progress("openclaw_agent_control", "status", 2),
        ],
      },
      active: true,
      message: "OpenClaw is working in exec_command (running).",
    },
  ] as const)("reports $name", async ({ options, params, active, message }) => {
    const deps = createDeps(options);
    await expect(control(params, deps)).resolves.toMatchObject({
      ok: true,
      mode: "status",
      active,
      message,
    });
    expect(deps.queueEmbeddedAgentMessageWithOutcomeAsync).not.toHaveBeenCalled();
  });
});
