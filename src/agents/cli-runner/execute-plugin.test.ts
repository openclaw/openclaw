import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveReplyFailureSummary } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import * as resourceProfile from "../../infra/gateway-resource-profile.js";
import { withScheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { createDiagnosticEmbeddedRunOwner } from "../../logging/diagnostic-run-activity.js";
import type {
  CliBackendExecuteV2,
  CliBackendExecuteContextV2,
  CliBackendLiveSessionHandle,
  CliBackendToolPermissionResult,
} from "../../plugins/cli-backend.types.js";
import { createSessionControllerWatchdog } from "../../sessions/session-controller.watchdog.js";
import { hasModelFallbackStop } from "../failover-error.js";
import {
  CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE,
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
} from "../failover/error.js";
import { resolveReplyFailoverFacts } from "../failover/request-error-facts.js";
import { callGatewayTool } from "../tools/gateway.js";
import {
  closeCliLiveSession,
  createCliLiveSessionCapability,
  disposeAllCliLiveSessions,
  finishCliLiveSessionTurn,
  prepareCliLiveSessionStart,
  restartCliLiveSession,
} from "./cli-live-session-registry.js";
import {
  closePluginTestAdmissions,
  createExecution,
  requestNativeTool,
  runPlugin,
  SUCCESS_RESULT,
  waitUntilAborted,
} from "./execute-plugin.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

vi.mock("../tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));
const hostMemory = vi.hoisted(() => ({
  freeBytes: vi.fn(() => 8 * 1024 ** 3),
  availableBytes: vi.fn<() => number | undefined>(() => 8 * 1024 ** 3),
}));
vi.mock("../../infra/host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/host-memory.js")>()),
  readHostFreeMemoryBytes: hostMemory.freeBytes,
  readProcessMemory: () => ({
    limitBytes: 64 * 1024 ** 3,
    availableBytes: hostMemory.availableBytes(),
  }),
}));
const LOW_MEMORY = 512 * 1024 ** 2;

const mockCallGatewayTool = vi.mocked(callGatewayTool);
const activeSessions = new Set<CliBackendLiveSessionHandle>();

async function runTurn<T>(
  context: PreparedCliRunContext,
  action: (execution: CliBackendExecuteContextV2) => T,
  options: Parameters<typeof runPlugin>[2] = {},
) {
  let value: Awaited<T> | undefined;
  await runPlugin(
    context,
    async function* (execution) {
      value = await action(execution);
      yield SUCCESS_RESULT;
    },
    options,
  );
  return value;
}

async function registerOwnerSession(
  context: PreparedCliRunContext,
  generation: string,
  idle = true,
) {
  const signal = new AbortController().signal;
  await prepareCliLiveSessionStart(context, signal);
  const capability = createCliLiveSessionCapability({
    context,
    argv: ["/bin/sh", "-p", "--permission-mode", "bypassPermissions"],
    env: { PATH: "/bin:/usr/bin", OPENCLAW_TEST_MARKER: "host-owned" },
    beginCapture: () => {},
    abortSignal: signal,
  });
  const close = vi.fn(() => capability.remove(session));
  const session: CliBackendLiveSessionHandle = {
    generation,
    fingerprint: capability.fingerprint,
    isIdle: () => idle,
    close,
    waitForExit: vi.fn(async () => {}),
  };
  capability.register(session);
  finishCliLiveSessionTurn(signal);
  activeSessions.add(session);
  return { handle: session, close, capability };
}

async function startBlockedRun({
  timeoutMs,
  abortSignal,
  event,
  getDeadline,
  onChange,
  ...options
}: NonNullable<Parameters<typeof runPlugin>[2]> & {
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  event?: Record<string, unknown>;
  getDeadline?: () => number | undefined;
  onChange?: (listener: (() => void) | undefined) => void;
}) {
  const { context } = await createExecution({ timeoutMs, abortSignal });
  const started = createDeferred();
  const output: string[] = [];
  const settled = vi.fn();
  const run = runPlugin(
    context,
    async function* (execution) {
      if (event) {
        yield event;
      }
      started.resolve();
      await waitUntilAborted(execution);
      yield SUCCESS_RESULT;
    },
    {
      noOutputTimeoutMs: 100,
      activeToolCount: getDeadline ? () => 1 : undefined,
      getActiveLoopbackAskUserDeadline: getDeadline,
      setOnActiveLoopbackAskUserDeadlineChange: onChange,
      consumeStdout: output.push.bind(output),
      ...options,
    },
  ).finally(settled);
  await started.promise;
  return { run, output, settled };
}

function setCallerAuthority(context: PreparedCliRunContext) {
  let current = true;
  context.params.assertCurrent = () => {
    if (!current) {
      throw new Error("caller revoked");
    }
  };
  return () => {
    current = false;
  };
}

afterEach(() => {
  for (const session of activeSessions) {
    session.close("restart");
  }
  activeSessions.clear();
  hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
  hostMemory.availableBytes.mockReset();
  closePluginTestAdmissions();
  mockCallGatewayTool.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("plugin-owned CLI execution host boundary", () => {
  it("streams plugin events through the canonical host output boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { context } = await createExecution();
    context.systemPrompt = `  Follow host policy.${SYSTEM_PROMPT_CACHE_BOUNDARY}Keep credentials private.  `;
    context.promptContext = {
      prependContext: "private red prefix",
      appendContext: "private red suffix",
    };
    const output: string[] = [];
    let observedExecution: CliBackendExecuteContextV2 | undefined;
    const execute: CliBackendExecuteV2 = async function* (execution) {
      observedExecution = execution;
      yield { type: "system", subtype: "init", session_id: "sdk-session" };
      yield SUCCESS_RESULT;
    };

    await expect(
      runPlugin(context, execute, { consumeStdout: output.push.bind(output) }),
    ).resolves.toMatchObject({ reason: "exit", exitCode: 0, timedOut: false });

    expect(output.map((line) => JSON.parse(line))).toEqual([
      { type: "system", subtype: "init", session_id: "sdk-session" },
      SUCCESS_RESULT,
    ]);
    expect(observedExecution).toMatchObject({
      promptContext: context.promptContext,
      systemPrompt: "Follow host policy.\nKeep credentials private.",
    });
  });

  it.each([
    [{ kind: "internal_system", sourceTool: "exec" }, "host"],
    [{ kind: "inter_session", sourceTool: "subagent_announce" }, "host"],
    [{ kind: "external_user", sourceTool: "exec" }, undefined],
    [undefined, undefined],
  ] as const)(
    "preserves input provenance instead of classifying prompt text (%j)",
    async (provenance, origin) => {
      const { context } = await createExecution();
      context.params.inputProvenance = provenance;
      let observedExecution: CliBackendExecuteContextV2 | undefined;
      const execute: CliBackendExecuteV2 = async function* (execution) {
        observedExecution = execution;
        yield { type: "system", subtype: "init", session_id: "sdk-session" };
        yield SUCCESS_RESULT;
      };

      await runPlugin(context, execute);

      expect(observedExecution?.promptOrigin).toBe(origin);
    },
  );

  it.each([
    ["onBlockReply", false],
    ["onBlockReply", true],
    ["onToolResult", false],
  ] as const)(
    "finishes plugin user questions shown through %s after caller authority changes (revoked=%s)",
    async (route, revoked) => {
      const { context } = await createExecution({
        runId: "plugin-user-input",
        nativeTools: ["AskUserQuestion"],
      });
      context.params.sessionKey = "main";
      const revoke = setCallerAuthority(context);
      context.params.runtimePolicySessionKey =
        "agent:main:telegram:default:direct:canonical-sender";
      const promptDelivered = createDeferred();
      const show = vi.fn(async () => {
        promptDelivered.resolve();
      });
      context.params[route] = show;
      mockCallGatewayTool.mockImplementation(async (method, _opts, rawParams) => {
        const params = rawParams as { id: string; sessionKey?: string };
        if (method === "question.request") {
          expect(params.sessionKey).toBe(context.params.sessionKey);
          expect(params.id).toBe("claude-question:0");
          return { id: params.id };
        }
        if (method === "question.waitAnswer") {
          await promptDelivered.promise;
          if (revoked) {
            revoke();
          }
          return { status: "answered", answers: { answers: { one: ["one"] } } };
        }
        if (method === "question.resolve") {
          return { status: "cancelled" };
        }
        throw new Error(`Unexpected Gateway method: ${method}`);
      });
      const result = await runTurn(context, (execution) =>
        execution.requestUserInput({
          toolName: "AskUserQuestion",
          toolCallId: "claude-question",
          questions: [
            {
              id: "one",
              header: "One",
              question: "First question?",
              isOther: true,
              options: [{ label: "A" }, { label: "B" }],
            },
          ],
        }),
      );

      expect(result).toEqual({ status: "answered", answers: { one: ["one"] } });
      expect(show).toHaveBeenCalledOnce();
    },
  );

  it.each(["reseed", "resume-capable", "no-resume"])(
    "restarts only truly fresh sessions: %s",
    async (mode) => {
      const { context } = await createExecution({
        resumeArgs: mode === "no-resume" ? [] : ["--resume", "{sessionId}"],
      });
      if (mode === "reseed") {
        context.openClawHistoryPrompt = "Previously recorded conversation.";
      }
      const session = await registerOwnerSession(context, "previous-session");
      await runTurn(
        context,
        (execution) => {
          expect(execution.liveSession?.current()).toBe(
            mode === "no-resume" ? session.handle : undefined,
          );
        },
        { liveSession: true, useResume: false, forceNewSession: mode === "reseed" },
      );
      if (mode === "no-resume") {
        expect(session.close).not.toHaveBeenCalled();
      } else {
        expect(session.close).toHaveBeenCalledWith("restart");
      }
    },
  );

  async function fillLiveSessions(owner: PreparedCliRunContext, length = 16) {
    const busy = [];
    for (let index = 0; index < length; index++) {
      owner.params.sessionId = `busy-${index}`;
      busy.push(await registerOwnerSession(owner, owner.params.sessionId, false));
    }
    return busy;
  }

  function setCapacity(
    gib: number,
    cpus: number,
    memoryLimitSource: "host" | "cgroup-v2" = "cgroup-v2",
  ) {
    vi.spyOn(resourceProfile, "getGatewayResourceProfile").mockReturnValue({
      configured: "auto",
      profile: "standard",
      reason: "capacity",
      memoryLimitBytes: gib * 1024 ** 3,
      memoryLimitSource,
      cpus,
    });
  }

  it("preserves the first CLI launch in a 768 MiB container with ample host memory", async () => {
    setCapacity(768 / 1024, 2);
    hostMemory.availableBytes.mockReturnValue(LOW_MEMORY);
    const { context } = await createExecution();
    const launched = vi.fn();
    await runTurn(context, launched, { liveSession: true });
    expect(launched).toHaveBeenCalledOnce();
  });

  it.each([
    [10_000, undefined],
    [4_000, 4_000],
    [25_000, 25_000],
  ])("bounds the internal wait to %i ms with a %s ms setting", async (waitMs, setting) => {
    vi.useFakeTimers();
    setCapacity(64, 16);
    const { context: owner } = await createExecution();
    await fillLiveSessions(owner);
    const { context } = await createExecution({
      timeoutMs: 60_000,
      ...(setting ? { config: { timeouts: { "agent.cli-session-slot": setting } } } : {}),
    });
    context.params.trigger = "cron";
    const launched = vi.fn();
    hostMemory.availableBytes.mockReturnValue(LOW_MEMORY);
    const settled = vi.fn();
    const result = runTurn(context, launched, { liveSession: true })
      .catch((error: unknown) => error)
      .finally(settled);
    await vi.advanceTimersByTimeAsync(1_000);
    hostMemory.availableBytes.mockReturnValue(undefined);
    await vi.advanceTimersByTimeAsync(waitMs - 1_001);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ code: "cli_live_session_limit" });
    hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(launched).not.toHaveBeenCalled();
    await runTurn(context, launched, { liveSession: true });
    expect(launched).toHaveBeenCalledOnce();
  });

  it("rechecks an old unconfirmed exit when only launch memory blocks a waiter", async () => {
    vi.useFakeTimers();
    setCapacity(64, 16);
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner);
    assert(first);
    const exit = vi
      .spyOn(first.handle, "waitForExit")
      .mockRejectedValue(new Error("not confirmed"));
    first.handle.close("abort");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(vi.getTimerCount()).toBe(0);
    hostMemory.availableBytes.mockReturnValue(2 * 1024 ** 3);
    const controller = new AbortController();
    const { context } = await createExecution({ abortSignal: controller.signal });
    context.params.trigger = "user";
    const launched = vi.fn();
    const pending = runTurn(context, launched, { liveSession: true }).catch(
      (error: unknown) => error,
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(launched).not.toHaveBeenCalled();
      exit.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(launched).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      exit.mockResolvedValue(undefined);
      await pending;
      await disposeAllCliLiveSessions();
    }
  });

  it.each(["user", "cron"] as const)(
    "keeps a %s turn queued for ordinary capacity below the extra process floor",
    async (trigger) => {
      vi.useFakeTimers();
      setCapacity(64, 16, "host");
      hostMemory.freeBytes.mockReturnValue(10 * 1024 ** 3);
      hostMemory.availableBytes.mockReturnValue(LOW_MEMORY);
      const { context: owner } = await createExecution();
      const [first] = await fillLiveSessions(owner);
      assert(first);
      const { context } = await createExecution();
      context.params.trigger = trigger;
      const launched = vi.fn();
      const settled = vi.fn();
      const result = runTurn(context, launched, { liveSession: true })
        .catch((error: unknown) => error)
        .finally(settled);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).not.toHaveBeenCalled();
      expect(launched).not.toHaveBeenCalled();
      first.handle.close("abort");
      await expect(result).resolves.toBeUndefined();
      expect(launched).toHaveBeenCalledOnce();
    },
  );

  it("checks process headroom for extra launches even when sizing comes from host RAM", async () => {
    vi.useFakeTimers();
    setCapacity(64, 16, "host");
    hostMemory.freeBytes.mockReturnValue(10 * 1024 ** 3);
    hostMemory.availableBytes.mockReturnValue(2 * 1024 ** 3);
    const { context: owner } = await createExecution();
    await fillLiveSessions(owner);
    expect(hostMemory.availableBytes).not.toHaveBeenCalled();
    const { context } = await createExecution();
    context.params.trigger = "user";
    const launched = vi.fn();
    const settled = vi.fn();
    const result = runTurn(context, launched, { liveSession: true }).finally(settled);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(launched).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
    expect(launched).toHaveBeenCalledOnce();
  });

  it.each(["exit", "recovery", "stop"] as const)(
    "waits at the ordinary floor when only extra headroom is missing: %s",
    async (outcome) => {
      vi.useFakeTimers();
      setCapacity(64, 16);
      const { context: owner } = await createExecution();
      const [first] = await fillLiveSessions(owner);
      assert(first);
      hostMemory.freeBytes.mockReturnValue(2 * 1024 ** 3);
      const controller = new AbortController();
      const { context } = await createExecution({ abortSignal: controller.signal });
      context.params.trigger = "user";
      const launched = vi.fn();
      const settled = vi.fn();
      const result = runTurn(context, launched, { liveSession: true })
        .catch((error: unknown) => error)
        .finally(settled);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(settled).not.toHaveBeenCalled();
      expect(launched).not.toHaveBeenCalled();
      if (outcome === "recovery") {
        hostMemory.freeBytes.mockReturnValue(3 * 1024 ** 3);
      } else {
        if (outcome === "stop") {
          controller.abort();
        }
        first.handle.close("abort");
      }
      await vi.advanceTimersByTimeAsync(1_000);
      if (outcome === "stop") {
        expect(await result).toMatchObject({ name: "AbortError" });
        expect(launched).not.toHaveBeenCalled();
      } else {
        await result;
        expect(launched).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(["delayed", "rechecked"] as const)(
    "retains startup memory after Stop until %s exit confirmation",
    async (outcome) => {
      vi.useFakeTimers();
      setCapacity(64, 16);
      const { context: owner } = await createExecution();
      await fillLiveSessions(owner);
      hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
      const { context } = await createExecution();
      const controller = new AbortController();
      const signal = controller.signal;
      await prepareCliLiveSessionStart(context, signal);
      const capability = createCliLiveSessionCapability({
        context,
        argv: ["claude"],
        env: {},
        beginCapture: () => {},
        abortSignal: signal,
      });
      const exited = createDeferred();
      const waitForExit = vi.fn(() => exited.promise);
      if (outcome === "rechecked") {
        waitForExit.mockRejectedValueOnce(new Error("exit not confirmed"));
      }
      const handle: CliBackendLiveSessionHandle = {
        generation: "starting",
        fingerprint: capability.fingerprint,
        isIdle: () => false,
        close: () => capability.remove(handle),
        waitForExit,
      };
      capability.register(handle);
      capability.activate(handle);
      const { context: other } = await createExecution();
      other.params.trigger = "user";
      other.params.sessionId = "second-extra";
      const launched = vi.fn();
      const pending = runTurn(other, launched, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(launched).not.toHaveBeenCalled();
        controller.abort();
        handle.close("abort");
        finishCliLiveSessionTurn(signal);
        await vi.advanceTimersByTimeAsync(1_100);
        expect(launched).not.toHaveBeenCalled();
      } finally {
        exited.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await pending;
      }
      expect(launched).toHaveBeenCalledOnce();
    },
  );

  it("reclaims one idle slot when a pending launch consumes the extra headroom", async () => {
    vi.useFakeTimers();
    setCapacity(64, 16);
    const { context: owner } = await createExecution();
    await fillLiveSessions(owner, 13);
    owner.params.sessionId = "older";
    const older = await registerOwnerSession(owner, "older");
    owner.params.sessionId = "recent";
    const recent = await registerOwnerSession(owner, "recent");
    const exited = createDeferred();
    vi.mocked(older.handle.waitForExit).mockReturnValue(exited.promise);
    hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
    const signal = new AbortController().signal;
    owner.params.sessionId = "starting";
    await prepareCliLiveSessionStart(owner, signal);
    const { context } = await createExecution();
    const launched = vi.fn();
    const turn = runTurn(context, launched, { liveSession: true });
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(older.close).toHaveBeenCalledWith("idle");
      expect(launched).not.toHaveBeenCalled();
      exited.resolve();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(launched).toHaveBeenCalledOnce();
      expect(recent.close).not.toHaveBeenCalled();
    } finally {
      exited.resolve();
      finishCliLiveSessionTurn(signal);
      await turn;
    }
  });

  it.each(["status", "startup record"] as const)(
    "keeps launch memory charged after an early %s",
    async (event) => {
      vi.useFakeTimers();
      setCapacity(64, 16);
      const { context: owner } = await createExecution();
      await fillLiveSessions(owner);
      hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
      const { context: first } = await createExecution();
      const { context: second } = await createExecution();
      first.params.sessionId = "starting";
      second.params.sessionId = "waiting";
      const release = createDeferred();
      const initializing = vi.fn();
      const launched = vi.fn();
      const primary = runPlugin(
        first,
        async function* ({ liveSession, registerTurnStatus }) {
          assert(liveSession);
          const handle: CliBackendLiveSessionHandle = {
            generation: "initializing",
            fingerprint: liveSession.fingerprint,
            isIdle: () => false,
            close: () => liveSession.remove(handle),
            waitForExit: async () => {},
          };
          liveSession.register(handle);
          activeSessions.add(handle);
          liveSession.activate(handle);
          if (event === "status") {
            registerTurnStatus?.({ capture: () => undefined });
          } else {
            yield { type: "system", subtype: "init", session_id: "starting" };
          }
          initializing();
          await release.promise;
          yield SUCCESS_RESULT;
        },
        { liveSession: true },
      );
      const secondary = runTurn(second, launched, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1_100);
        expect(initializing).toHaveBeenCalledOnce();
        expect(launched).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([primary, secondary]);
      }
      expect(launched).toHaveBeenCalledOnce();
    },
  );

  it.each(["ready", "cancel"] as const)(
    "bounds additional concurrent starts until the first is %s",
    async (outcome) => {
      vi.useFakeTimers();
      setCapacity(64, 16);
      const { context: owner } = await createExecution();
      await fillLiveSessions(owner);
      hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
      const controller = new AbortController();
      const { context: first } = await createExecution({ abortSignal: controller.signal });
      const { context: second } = await createExecution();
      first.params.sessionId = "first-extra";
      second.params.sessionId = "second-extra";
      first.params.trigger = "user";
      second.params.trigger = "user";
      const release = createDeferred();
      let markReady: (() => void) | undefined;
      const launched = vi.fn();
      const primary = runPlugin(
        first,
        async function* ({ liveSession }) {
          assert(liveSession);
          const handle: CliBackendLiveSessionHandle = {
            generation: "launching",
            fingerprint: liveSession.fingerprint,
            isIdle: () => false,
            close: () => liveSession.remove(handle),
            waitForExit: async () => {},
          };
          liveSession.register(handle);
          activeSessions.add(handle);
          liveSession.activate(handle);
          markReady = () => liveSession.markReady?.(handle);
          await release.promise;
          yield SUCCESS_RESULT;
        },
        { liveSession: true },
      ).catch((error: unknown) => error);
      const secondary = runTurn(second, launched, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1_100);
        assert(markReady);
        expect(launched).not.toHaveBeenCalled();
        if (outcome === "cancel") {
          controller.abort();
          expect(markReady).toThrow();
        } else {
          markReady();
          await vi.advanceTimersByTimeAsync(1);
          expect(launched).toHaveBeenCalledOnce();
        }
      } finally {
        release.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([primary, secondary]);
      }
      if (outcome === "cancel") {
        expect(await primary).toMatchObject({ name: "AbortError" });
      }
      expect(launched).toHaveBeenCalledOnce();
    },
  );

  it.each(["notice", "command", "rejected command"] as const)(
    "protects a selected warm process across a pending %s handoff",
    async (phase) => {
      vi.useFakeTimers();
      setCapacity(8, 4);
      const { context: busy } = await createExecution();
      await fillLiveSessions(busy, 15);
      const { context } = await createExecution();
      const owner = await registerOwnerSession(context, "selected");
      const releaseTimer = vi.fn();
      owner.handle.holdIdleTimeout = vi.fn(() => releaseTimer);
      const gate = createDeferred();
      const hold = vi.fn(() => gate.promise);
      const activated = vi.fn();
      const waiting = vi.fn();
      const { context: other } = await createExecution();
      other.params.sessionId = "competing";
      if (phase !== "notice") {
        context.params.onCommandStart = hold;
      }
      const resumed = withScheduledNoticePrompt(
        context.params.runId,
        phase === "notice" ? hold : undefined,
        () =>
          runTurn(
            context,
            ({ liveSession }) => {
              assert(liveSession);
              expect(liveSession.current()).toBe(owner.handle);
              liveSession.activate(owner.handle);
              activated();
            },
            { liveSession: true, useResume: true },
          ),
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1);
      expect(hold).toHaveBeenCalledOnce();
      const competitor = runTurn(other, waiting, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1_100);
        expect(owner.close).not.toHaveBeenCalled();
        expect(waiting).not.toHaveBeenCalled();
        expect(releaseTimer).not.toHaveBeenCalled();
      } finally {
        if (phase === "rejected command") {
          gate.reject(new Error("start rejected"));
        } else {
          gate.resolve();
        }
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([resumed, competitor]);
      }
      if (phase === "rejected command") {
        expect(await resumed).toMatchObject({ message: "start rejected" });
        expect(activated).not.toHaveBeenCalled();
      } else {
        expect(await resumed).toBeUndefined();
        expect(activated).toHaveBeenCalledBefore(waiting);
      }
      expect(releaseTimer).toHaveBeenCalledOnce();
      expect(waiting).toHaveBeenCalledOnce();
    },
  );

  it("awaits command admission before a synchronous live backend can submit input", async () => {
    const { context } = await createExecution();
    const { handle } = await registerOwnerSession(context, "warm");
    const order: string[] = [];
    const start = vi.fn(async () => {
      await Promise.resolve();
      order.push("started");
    });
    context.params.onCommandStart = start.mockRejectedValueOnce(new Error("start rejected"));
    const submit = ({ liveSession }: CliBackendExecuteContextV2) => {
      assert(liveSession);
      expect(liveSession.activate(handle)).toBeUndefined();
      order.push("submitted");
    };
    const options = { liveSession: true, useResume: true };
    await expect(runTurn(context, submit, options)).rejects.toThrow("start rejected");
    expect(order).toEqual([]);
    await runTurn(context, submit, options);
    expect(order).toEqual(["started", "submitted"]);
  });

  it("keeps the reserved slot for an addressed request ahead of passive room activity", async () => {
    vi.useFakeTimers();
    setCapacity(64, 16);
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner, 31);
    assert(first);
    const starts: string[] = [];
    const send = async (kind: "room_event" | "user_request") => {
      const { context } = await createExecution({ runId: kind });
      context.params.sessionId = kind;
      context.params.trigger = "user";
      context.params.currentInboundEventKind = kind;
      context.params.inputProvenance = { kind: "external_user", sourceChannel: "discord" };
      return runTurn(context, () => starts.push(kind), { liveSession: true });
    };
    const passive = send("room_event");
    await vi.advanceTimersByTimeAsync(1_000);
    const addressed = send("user_request");
    await vi.advanceTimersByTimeAsync(1_000);
    try {
      expect(starts).toEqual(["user_request"]);
    } finally {
      first.handle.close("abort");
      await Promise.all([passive, addressed]);
    }
    expect(starts).toEqual(["user_request", "room_event"]);
  });

  it.each([
    { gib: 8, cpus: 4, total: 16 },
    { gib: 16, cpus: 16, total: 16 },
    { gib: 64, cpus: 16, total: 32 },
    { gib: 512, cpus: 32, total: 64 },
    { gib: 512, cpus: 12, total: 24 },
    { gib: 512, cpus: 96, total: 64 },
  ])(
    "allows $total live sessions with $gib GiB and $cpus CPUs, reserving only extra capacity for users",
    async ({ gib, cpus, total }) => {
      vi.useFakeTimers();
      setCapacity(gib, cpus);
      const { context: owner } = await createExecution();
      const [first] = await fillLiveSessions(owner, total > 16 ? total - 1 : total);
      assert(first);
      const starts: string[] = [];
      const queue = async (trigger: "event" | "user") => {
        const { context } = await createExecution({ runId: trigger });
        context.params.sessionId = trigger;
        context.params.trigger = trigger;
        context.params.sessionEntry = { sessionId: trigger, updatedAt: 1, swarmCollector: true };
        context.params.spawnedBy = "agent:main:creator";
        context.params.currentInboundEventKind = "user_request";
        if (trigger === "event") {
          context.params.inputProvenance = { kind: "external_user", sourceTool: "sessions_send" };
        }
        return runTurn(context, () => starts.push(trigger), { liveSession: true });
      };
      const internal = queue("event");
      await vi.advanceTimersByTimeAsync(1);
      const user = queue("user");
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual(total > 16 ? ["user"] : []);
      first.handle.close("abort");
      await Promise.all([user, internal]);
      expect(starts).toEqual(["user", "event"]);
    },
  );

  it.each(["resume", "stop"] as const)(
    "rechecks a plugin that becomes idle without another turn event: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first] = await fillLiveSessions(owner);
      assert(first);
      const controller = new AbortController();
      const { context } = await createExecution({ abortSignal: controller.signal });
      context.params.trigger = "user";
      const launched = vi.fn();
      const result = runTurn(context, launched, { liveSession: true }).catch(
        (error: unknown) => error,
      );
      try {
        await vi.advanceTimersByTimeAsync(100);
        expect(launched).not.toHaveBeenCalled();
        if (outcome === "stop") {
          controller.abort();
          expect(await result).toMatchObject({ name: "AbortError" });
        }
        vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(launched).toHaveBeenCalledTimes(outcome === "resume" ? 1 : 0);
        expect(first.close).toHaveBeenCalledTimes(outcome === "resume" ? 1 : 0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        controller.abort();
        await result;
      }
    },
  );

  it("gives idle CLI slots to uncancelled user turns first without counting the wait as silence", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const busy = await fillLiveSessions(owner);
    const starts: string[] = [];
    const queue = async (name: string, trigger: "event" | "user") => {
      const controller = new AbortController();
      const { context } = await createExecution({ runId: name, abortSignal: controller.signal });
      context.params.sessionId = name;
      context.params.trigger = trigger;
      const run = runTurn(context, () => starts.push(name), {
        liveSession: true,
        noOutputTimeoutMs: 100,
      });
      return { run, controller };
    };
    const internal = await queue("internal", "event");
    const stopped = await queue("stopped", "user");
    const first = await queue("first", "user");
    const second = await queue("second", "user");
    await vi.advanceTimersByTimeAsync(300);
    expect(starts).toEqual([]);
    stopped.controller.abort();
    await expect(stopped.run).rejects.toMatchObject({ name: "AbortError" });
    const last = busy.at(-1);
    assert(last);
    await runTurn(owner, () => vi.spyOn(last.handle, "isIdle").mockReturnValue(true), {
      liveSession: true,
      useResume: true,
    });
    expect(last.close).toHaveBeenCalledWith("idle");
    await Promise.all([internal.run, first.run, second.run]);
    expect(starts).toEqual(["first", "second", "internal"]);
  });

  it.each(["notice", "notice and command", "SDK only"] as const)(
    "does not expose a prompt before replacement admission: %s",
    async (path) => {
      vi.useFakeTimers();
      const { context } = await createExecution({ timeoutMs: 250 });
      if (path === "SDK only") {
        context.params.provider = "fixture-sdk";
        context.backendResolved.id = context.params.provider;
        context.backendResolved.pluginId = "fixture-sdk";
      }
      const owner = await registerOwnerSession(context, "old");
      const exit = createDeferred();
      vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
      context.systemPrompt = "Changed prompt";
      const started = vi.fn(async () => {});
      context.params.onCommandStart = path === "notice and command" ? started : undefined;
      const exposed = vi.fn(async () => {});
      const execute = vi.fn(async function* () {
        yield SUCCESS_RESULT;
      });
      try {
        const run = () => runPlugin(context, execute, { liveSession: true, useResume: true });
        const pending = (
          path === "SDK only"
            ? run()
            : withScheduledNoticePrompt(context.params.runId, exposed, run)
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(250);
        expect(await pending).toMatchObject({ code: CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE });
        expect(owner.close).toHaveBeenCalledWith("restart");
        expect(exposed).not.toHaveBeenCalled();
        expect(started).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
      } finally {
        exit.resolve();
        await closeCliLiveSession(context, "restart");
      }
    },
  );

  it("checks warm compatibility before an SDK encoder reads the prompt", async () => {
    vi.useFakeTimers();
    const { context } = await createExecution({ timeoutMs: 250 });
    const exit = createDeferred();
    const encodeArgs = vi.fn(() => ["-p", "--image-input"]);
    const exposed = vi.fn(async () => {});
    context.params.beforePrompt = exposed;
    const start = vi.fn(async () => {});
    context.params.onCommandStart = start;
    const submit = vi.fn();
    const run = () =>
      runPlugin(
        context,
        async function* ({ liveSession }) {
          assert(liveSession);
          let handle = liveSession.current();
          if (!handle) {
            const created: CliBackendLiveSessionHandle = {
              generation: "encoded",
              fingerprint: liveSession.fingerprint,
              isIdle: () => true,
              close: () => liveSession.remove(created),
              waitForExit: () => exit.promise,
            };
            liveSession.register(created);
            activeSessions.add(created);
            handle = created;
          }
          liveSession.activate(handle);
          submit(handle);
          yield SUCCESS_RESULT;
        },
        { liveSession: true, useResume: true, encodeArgs },
      );
    try {
      await run();
      await run();
      expect(submit.mock.calls[1]?.[0]).toBe(submit.mock.calls[0]?.[0]);
      context.systemPrompt = "Changed prompt";
      const failure = run().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(250);
      expect(await failure).toMatchObject({ code: CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE });
      expect(encodeArgs).toHaveBeenCalledTimes(2);
      expect(exposed).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(2);
      expect(submit).toHaveBeenCalledTimes(2);
    } finally {
      exit.resolve();
      await closeCliLiveSession(context, "restart");
    }
  });

  it("marks the deadline before aborting a warm replacement inside the plugin iterator", async () => {
    vi.useFakeTimers();
    const { context } = await createExecution({ timeoutMs: 250 });
    const owner = await registerOwnerSession(context, "old");
    const exit = createDeferred();
    vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
    context.systemPrompt = "Changed prompt";
    const stop = vi.fn();
    const sent = vi.fn();
    try {
      const pending = runPlugin(
        context,
        async function* (request) {
          const live = request.liveSession;
          assert(live && request.abortSignal);
          expect(live.current()?.fingerprint).not.toBe(live.fingerprint);
          request.abortSignal.addEventListener(
            "abort",
            () => stop(hasModelFallbackStop(request.abortSignal?.reason)),
            { once: true },
          );
          await live.restart();
          sent();
          yield SUCCESS_RESULT;
        },
        { liveSession: true, useResume: true },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(250);
      const failure = await pending;
      expect(owner.close).toHaveBeenCalledWith("restart");
      expect(stop).toHaveBeenCalledExactlyOnceWith(true);
      expect(failure).toMatchObject({ code: CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE });
      expect(hasModelFallbackStop(failure)).toBe(true);
      expect(sent).not.toHaveBeenCalled();
    } finally {
      exit.resolve();
      await closeCliLiveSession(context, "restart");
    }
  });

  it("stops fallback when the overall deadline interrupts required predecessor cleanup", async () => {
    vi.useFakeTimers();
    const { context } = await createExecution({ timeoutMs: 250 });
    const owner = await registerOwnerSession(context, "retiring");
    const exit = createDeferred();
    vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
    owner.handle.close("idle");
    const execute = vi.fn(async function* () {
      yield SUCCESS_RESULT;
    });
    try {
      const pending = runPlugin(context, execute, { liveSession: true, useResume: true }).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(250);
      const failure = await pending;
      expect(failure).toMatchObject({ code: CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE });
      expect(hasModelFallbackStop(failure)).toBe(true);
      expect(
        resolveReplyFailureSummary({
          error: failure,
          message: String(failure),
          facts: resolveReplyFailoverFacts(failure, String(failure)),
        })?.text,
      ).toContain("previous session for this chat did not finish closing");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      exit.resolve();
      await closeCliLiveSession(context, "restart");
    }
  });

  it("reports host capacity if the turn deadline expires before launch", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    await fillLiveSessions(owner);
    const { context } = await createExecution({ timeoutMs: 250 });
    const execute = vi.fn(async function* () {
      yield SUCCESS_RESULT;
    });
    const waiting = runPlugin(context, execute, { liveSession: true, noOutputTimeoutMs: 100 });
    const refused = expect(waiting).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    await vi.advanceTimersByTimeAsync(250);
    await refused;
    await expect(runPlugin(context, execute, { liveSession: true })).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["release", "fallback", "stop"] as const)(
    "leaves time for a Gateway fallback after preparation: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first] = await fillLiveSessions(owner);
      assert(first);
      const controller = new AbortController();
      const { context } = await createExecution({
        timeoutMs: 30_000,
        abortSignal: controller.signal,
      });
      context.params.trigger = "user";
      const deadline = performance.now() + 30_000;
      context.params.getFallbackQueueDeadlineAtMs = () => deadline;
      await vi.advanceTimersByTimeAsync(6_000);
      const submitted = vi.fn();
      const refused = vi.fn();
      const pending = runTurn(context, submitted, { liveSession: true }).catch(refused);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(submitted).not.toHaveBeenCalled();
      expect(refused).not.toHaveBeenCalled();
      if (outcome === "release") {
        first.handle.close("idle");
      } else if (outcome === "stop") {
        controller.abort();
      }
      try {
        await vi.advanceTimersByTimeAsync(1);
        if (outcome === "fallback") {
          expect(refused).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE }),
          );
        } else if (outcome === "stop") {
          expect(refused).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "AbortError" }),
          );
        } else {
          expect(refused).not.toHaveBeenCalled();
        }
      } finally {
        if (outcome !== "release") {
          first.handle.close("idle");
        }
        await vi.advanceTimersByTimeAsync(1);
        await pending;
      }
      expect(submitted).toHaveBeenCalledTimes(outcome === "release" ? 1 : 0);
    },
  );

  it("does not spend the reserved Gateway fallback time on a second CLI wait", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner);
    assert(first);
    const { context } = await createExecution({ timeoutMs: 30_000 });
    context.params.trigger = "user";
    const deadline = performance.now() + 30_000;
    context.params.getFallbackQueueDeadlineAtMs = () => deadline;
    const started = vi.fn();
    const refused = vi.fn();
    const run = () => runTurn(context, started, { liveSession: true }).catch(refused);
    const primary = run();
    await vi.advanceTimersByTimeAsync(15_000);
    await primary;
    expect(refused).toHaveBeenCalledOnce();
    const next = run();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toHaveBeenCalledTimes(2);
      expect(started).not.toHaveBeenCalled();
    } finally {
      first.handle.close("idle");
      await vi.advanceTimersByTimeAsync(0);
      await next;
    }
    await run();
    expect(started).toHaveBeenCalledOnce();
  });

  it("keeps unrelated idle handles when an expired CLI fallback cannot start immediately", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first, idle] = await fillLiveSessions(owner);
    assert(first && idle);
    const { context } = await createExecution({ timeoutMs: 30_000 });
    context.params.trigger = "user";
    const deadline = performance.now() + 30_000;
    context.params.getFallbackQueueDeadlineAtMs = () => deadline;
    const started = vi.fn();
    const primary = expect(runTurn(context, started, { liveSession: true })).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await primary;
    first.handle.close("idle");
    await vi.advanceTimersByTimeAsync(1);
    vi.spyOn(idle.handle, "isIdle").mockReturnValue(true);
    hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
    const fallback = { ...context, modelId: "alternate-cli" };
    try {
      const failure = await runTurn(fallback, started, { liveSession: true }).catch(
        (error: unknown) => error,
      );
      expect(idle.close).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
      expect(failure).toMatchObject({ code: "cli_live_session_host_memory" });
    } finally {
      hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
    }
    await runTurn(fallback, started, { liveSession: true });
    expect(started).toHaveBeenCalledOnce();
    expect(idle.close).not.toHaveBeenCalled();
  });

  it("reserves Gateway fallback time after required replacement cleanup", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution({ timeoutMs: 30_000 });
    const handles = await fillLiveSessions(owner);
    const last = handles.at(-1);
    assert(last);
    const exit = createDeferred();
    vi.spyOn(last.handle, "waitForExit").mockReturnValue(exit.promise);
    owner.params.trigger = "user";
    const deadline = performance.now() + 30_000;
    owner.params.getFallbackQueueDeadlineAtMs = () => deadline;
    const { context: other } = await createExecution({ timeoutMs: 30_000 });
    other.params.trigger = "user";
    const hold = createDeferred();
    const competing = runTurn(other, () => hold.promise, {
      liveSession: true,
      noOutputTimeoutMs: 30_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    const started = vi.fn();
    const refused = vi.fn();
    const replacement = runTurn(owner, started, { liveSession: true, forceNewSession: true }).catch(
      refused,
    );
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      expect(last.close).toHaveBeenCalledWith("restart");
      exit.resolve();
      await vi.advanceTimersByTimeAsync(12_999);
      expect(refused).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(refused).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE }),
      );
      expect(hasModelFallbackStop(refused.mock.calls[0]?.[0])).toBe(false);
    } finally {
      exit.resolve();
      hold.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([competing, replacement]);
    }
    expect(started).not.toHaveBeenCalled();
  });

  it("shares an expired foreground wait across CLI candidates but not across turns", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first, second] = await fillLiveSessions(owner);
    assert(first && second);
    const { context } = await createExecution({ timeoutMs: 30_000 });
    context.params.trigger = "user";
    const started = vi.fn();
    const refused = vi.fn();
    const run = (candidate: PreparedCliRunContext) =>
      runTurn(candidate, started, { liveSession: true }).catch(refused);
    const primary = run(context);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(refused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await primary;
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE }),
    );
    const fallback = run({ ...context, modelId: "another-cli-model" });
    const { context: fresh } = await createExecution({ timeoutMs: 30_000 });
    fresh.params.trigger = "user";
    const freshTurn = run(fresh);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toHaveBeenCalledTimes(2);
      expect(started).not.toHaveBeenCalled();
      first.handle.close("idle");
      await vi.advanceTimersByTimeAsync(0);
      await freshTurn;
      expect(started).toHaveBeenCalledOnce();
      await run(context);
      expect(started).toHaveBeenCalledTimes(2);
      expect(refused).toHaveBeenCalledTimes(2);
    } finally {
      second.handle.close("idle");
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all([fallback, freshTurn]);
    }
  });

  it("unblocks all 16 parents waiting without deadlines but keeps a user queued", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const parents: PreparedCliRunContext[] = [];
    const children: PreparedCliRunContext[] = [];
    for (let index = 0; index < 16; index++) {
      const { context: parent } = await createExecution({ timeoutMs: 0 });
      parent.params.sessionKey = `agent:main:parent-${index}`;
      await registerOwnerSession(parent, `holder-${index}`, false);
      parents.push(parent);
      const { context: child } = await createExecution({ timeoutMs: 0 });
      child.params.sessionKey = `agent:main:child-${index}`;
      child.params.trigger = "user";
      if (index % 4 !== 3) {
        child.params.currentInboundEventKind = "user_request";
      }
      switch (index % 4) {
        case 0:
          child.params.lane = "subagent";
          break;
        case 1:
          child.params.inputProvenance = { kind: "external_user", sourceTool: "sessions_send" };
          break;
        case 2:
          child.params.inputProvenance = {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: parent.params.sessionKey,
          };
          break;
        default:
          child.params.spawnedBy = parent.params.sessionKey;
      }
      children.push(child);
    }
    const execute = vi.fn(async function* () {
      yield SUCCESS_RESULT;
    });
    const settled = vi.fn();
    const joins = parents.map((parent, index) =>
      runTurn(
        parent,
        async () => {
          const child = children[index];
          assert(child);
          const result = await runPlugin(child, execute, { liveSession: true }).catch(
            (error: unknown) => error,
          );
          settled(result);
          return result;
        },
        { liveSession: true, useResume: true, noOutputTimeoutMs: 0 },
      ),
    );
    const { context: user } = await createExecution({ timeoutMs: 0 });
    user.params.trigger = "user";
    user.params.spawnedBy = "agent:main:creator";
    user.params.sessionEntry = {
      sessionId: user.params.sessionId,
      updatedAt: 1,
      swarmCollector: true,
    };
    user.params.currentInboundEventKind = "user_request";
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: Date.now(),
      isCurrent: () => true,
      readPhase: () => "active",
      requestStop: () => "settled",
      expireCleanup: () => "settled",
    });
    onTestFinished(() => watchdog.close());
    user.params.diagnosticOwner = createDiagnosticEmbeddedRunOwner({
      ...user.params,
      watchdogAttempt: watchdog.attachAttempt({ assertCurrent() {} }),
    });
    const userStarted = vi.fn(() => watchdog.decide().action);
    const interactive = runTurn(user, userStarted, { liveSession: true });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(16);
    const refusal = {
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
      reason: "overloaded",
      status: undefined,
    };
    for (const result of await Promise.all(joins)) {
      expect(result).toMatchObject(refusal);
      expect(hasModelFallbackStop(result)).toBe(false);
    }
    const [retry] = children;
    assert(retry);
    await expect(runPlugin(retry, execute, { liveSession: true })).rejects.toMatchObject(refusal);
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(watchdog.decide().action).toBe("observe");
    expect(userStarted).not.toHaveBeenCalled();
    for (const parent of parents) {
      await closeCliLiveSession(parent, "restart");
    }
    await expect(interactive).resolves.toBe("observe");
    expect(userStarted).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    await runPlugin(retry, execute, { liveSession: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(["unconfirmed", "stalled"] as const)(
    "keeps a %s exit charged and admits the waiter only after another idle process exits",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first, second] = await fillLiveSessions(owner);
      assert(first && second);
      vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
      const stalled = createDeferred();
      const exit = vi.spyOn(first.handle, "waitForExit");
      if (outcome === "stalled") {
        exit.mockReturnValueOnce(stalled.promise);
      } else {
        exit.mockRejectedValue(new Error("exit unconfirmed"));
      }
      vi.spyOn(second.handle, "isIdle").mockReturnValue(true);
      const confirmed = createDeferred();
      vi.spyOn(second.handle, "waitForExit").mockReturnValueOnce(confirmed.promise);
      const { context } = await createExecution();
      const started = vi.fn();
      const waiting = runTurn(context, started, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(first.close).toHaveBeenCalledWith("idle");
        if (outcome === "stalled") {
          expect(second.close).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1_000);
        }
        expect(started).not.toHaveBeenCalled();
        expect(second.close).toHaveBeenCalledWith("idle");
      } finally {
        confirmed.resolve();
        await waiting;
        stalled.resolve();
        exit.mockResolvedValue(undefined);
        await disposeAllCliLiveSessions();
        const { context: retry } = await createExecution();
        retry.params.sessionId = "busy-0";
        await restartCliLiveSession(retry);
      }
      expect(started).toHaveBeenCalledOnce();
    },
  );

  it.each(["probe", "close"])(
    "preserves a finished reply if a queued idle %s throws",
    async (failure) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first, second] = await fillLiveSessions(owner);
      assert(first && second);
      const { context } = await createExecution();
      const started = vi.fn();
      const waiting = runTurn(context, started, { liveSession: true });
      const confirmed = createDeferred();
      vi.spyOn(second.handle, "waitForExit").mockReturnValue(confirmed.promise);
      const broken = vi.fn((): never => {
        throw new Error("plugin eviction failed");
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(started).not.toHaveBeenCalled();
        const reply = await runTurn(
          owner,
          () => {
            if (failure === "probe") {
              vi.spyOn(first.handle, "isIdle").mockImplementationOnce(broken);
            } else {
              vi.spyOn(first.handle, "isIdle").mockReturnValueOnce(true);
              first.close.mockImplementationOnce(broken);
            }
            vi.spyOn(second.handle, "isIdle").mockReturnValue(true);
            return "completed once";
          },
          { liveSession: true, useResume: true },
        );
        expect(reply).toBe("completed once");
        expect(broken).toHaveBeenCalledOnce();
        expect(first.capability.current()).toBe(first.handle);
        expect(second.close).toHaveBeenCalledExactlyOnceWith("idle");
        expect(started).not.toHaveBeenCalled();
      } finally {
        confirmed.resolve();
        if (!second.close.mock.calls.length) {
          second.handle.close("idle");
        }
        await waiting;
      }
      expect(started).toHaveBeenCalledOnce();
    },
  );

  it("reclaims another idle slot when an ordinary plugin stalls on its exit recheck", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first, second] = await fillLiveSessions(owner);
    assert(first && second);
    vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
    vi.spyOn(second.handle, "isIdle").mockReturnValue(true);
    const confirmation = createDeferred();
    const exit = vi
      .spyOn(first.handle, "waitForExit")
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockReturnValue(confirmation.promise);
    const { context } = await createExecution({ timeoutMs: 0 });
    context.params.trigger = "user";
    const started = vi.fn();
    const pending = runTurn(context, started, { liveSession: true });
    try {
      await vi.advanceTimersByTimeAsync(999);
      expect(started).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(second.close).toHaveBeenCalledWith("idle");
      expect(started).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(exit).toHaveBeenCalledTimes(2);
    } finally {
      confirmation.resolve();
      await pending;
      await disposeAllCliLiveSessions();
    }
  });

  it("rechecks a one-off process exit once for a waiting conversation without overbooking", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner);
    assert(first);
    vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
    const confirmed = createDeferred();
    const exit = vi
      .spyOn(first.handle, "waitForExit")
      .mockRejectedValueOnce(new Error("uncertain"))
      .mockReturnValueOnce(confirmed.promise);
    const { context } = await createExecution();
    const started = vi.fn();
    const waiting = runTurn(context, started, { liveSession: true });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(started).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledTimes(2);
    } finally {
      confirmed.resolve();
      await waiting;
    }
    expect(started).toHaveBeenCalledOnce();
  });

  it("reserves a retiring user's slot ahead of an earlier internal waiter", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    await fillLiveSessions(owner);
    owner.params.trigger = "user";
    const { context: internal } = await createExecution();
    internal.params.trigger = "event";
    const starts: string[] = [];
    const pending = runTurn(internal, () => starts.push("internal"), { liveSession: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([]);
    await runTurn(owner, () => starts.push("user"), { liveSession: true, forceNewSession: true });
    await pending;
    expect(starts).toEqual(["user", "internal"]);
  });

  it.each(["exit", "external recovery", "still low", "stop"] as const)(
    "keeps the last memory eviction pending after one second: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      owner.params.sessionId = "last-idle";
      const idle = await registerOwnerSession(owner, "last-idle");
      const exit = createDeferred();
      vi.spyOn(idle.handle, "waitForExit").mockReturnValue(exit.promise);
      const controller = new AbortController();
      const { context } = await createExecution({
        timeoutMs: 5_000,
        abortSignal: controller.signal,
      });
      context.params.trigger = "user";
      hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
      const started = vi.fn();
      const settled = vi.fn();
      const pending = runTurn(context, started, { liveSession: true, noOutputTimeoutMs: 100 }).then(
        () => settled("launched"),
        settled,
      );
      try {
        await vi.advanceTimersByTimeAsync(1_500);
        expect(idle.close).toHaveBeenCalledExactlyOnceWith("idle");
        expect(started).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
        if (outcome === "stop") {
          controller.abort();
        } else {
          if (outcome !== "still low") {
            hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
          }
          if (outcome !== "external recovery") {
            exit.resolve();
          }
        }
        await vi.advanceTimersByTimeAsync(500);
        if (outcome === "stop") {
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "AbortError" }),
          );
        } else if (outcome === "still low") {
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ code: "cli_live_session_host_memory" }),
          );
        } else {
          expect(settled).toHaveBeenCalledExactlyOnceWith("launched");
        }
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        exit.resolve();
        await pending;
        await closeCliLiveSession(owner, "restart");
      }
      expect(started).toHaveBeenCalledTimes(
        outcome === "exit" || outcome === "external recovery" ? 1 : 0,
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["recovered", "second idle", "first exits last", "second fails", "still low"] as const)(
    "rechecks foreground memory during a stalled eviction: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      owner.params.sessionId = "slow-idle";
      const first = await registerOwnerSession(owner, "slow-idle");
      const exit = createDeferred();
      vi.spyOn(first.handle, "waitForExit").mockReturnValue(exit.promise);
      const { context: other } = await createExecution();
      other.params.sessionId = "second-idle";
      const second = await registerOwnerSession(other, "second-idle");
      if (outcome === "second idle") {
        vi.spyOn(second.handle, "waitForExit").mockImplementation(async () => {
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        });
      }
      if (outcome === "second fails") {
        vi.spyOn(second.handle, "waitForExit").mockRejectedValueOnce(new Error("exit unconfirmed"));
      }
      const { context } = await createExecution({ timeoutMs: 0 });
      context.params.trigger = "user";
      hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
      const started = vi.fn();
      const settled = vi.fn();
      const pending = runTurn(context, started, { liveSession: true, noOutputTimeoutMs: 100 }).then(
        () => settled("launched"),
        settled,
      );
      try {
        await vi.advanceTimersByTimeAsync(999);
        expect(first.close).toHaveBeenCalledWith("idle");
        expect(second.close).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
        if (outcome === "recovered") {
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(second.close).toHaveBeenCalledTimes(outcome === "recovered" ? 0 : 1);
        if (
          outcome === "first exits last" ||
          outcome === "second fails" ||
          outcome === "still low"
        ) {
          await vi.advanceTimersByTimeAsync(500);
          expect(started).not.toHaveBeenCalled();
          expect(settled).not.toHaveBeenCalled();
          if (outcome === "first exits last" || outcome === "second fails") {
            hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
          }
          exit.resolve();
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(started).toHaveBeenCalledTimes(outcome === "still low" ? 0 : 1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          outcome === "still low"
            ? expect.objectContaining({ code: "cli_live_session_host_memory" })
            : "launched",
        );
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        exit.resolve();
        await pending;
        await closeCliLiveSession(owner, "restart");
        if (outcome === "second fails") {
          await disposeAllCliLiveSessions();
        }
      }
    },
  );

  it.each(["free memory", "second idle"] as const)(
    "resumes an internal memory wait during stalled cleanup via %s",
    async (recovery) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      owner.params.sessionId = "internal-blocked";
      const first = await registerOwnerSession(owner, "internal-blocked");
      const exit = createDeferred();
      vi.spyOn(first.handle, "waitForExit").mockReturnValue(exit.promise);
      const { context: other } = await createExecution();
      other.params.sessionId = "internal-other";
      const second = await registerOwnerSession(other, "internal-other");
      vi.spyOn(second.handle, "waitForExit").mockImplementation(async () => {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
      });
      const { context } = await createExecution({ timeoutMs: 0 });
      context.params.trigger = "event";
      hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
      const started = vi.fn();
      const pending = runTurn(context, started, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(999);
        expect(first.close).toHaveBeenCalledExactlyOnceWith("idle");
        expect(started).not.toHaveBeenCalled();
        if (recovery === "free memory") {
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(second.close).toHaveBeenCalledTimes(recovery === "second idle" ? 1 : 0);
        expect(started).toHaveBeenCalledOnce();
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        exit.resolve();
        await pending;
        await closeCliLiveSession(owner, "restart");
      }
    },
  );

  it("bounds a memory-driven retirement even when the internal turn has no overall timeout", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    owner.params.sessionId = "memory-held";
    const idle = await registerOwnerSession(owner, "memory-held");
    const confirmed = createDeferred();
    vi.spyOn(idle.handle, "waitForExit").mockReturnValueOnce(confirmed.promise);
    const { context } = await createExecution({ timeoutMs: 0 });
    context.params.trigger = "event";
    hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
    const started = vi.fn();
    const settled = vi.fn();
    const pending = runTurn(context, started, { liveSession: true, noOutputTimeoutMs: 0 }).then(
      () => settled("launched"),
      settled,
    );
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(idle.close).toHaveBeenCalledWith("idle");
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE }),
      );
    } finally {
      hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
      confirmed.resolve();
      await pending;
      await closeCliLiveSession(owner, "restart");
    }
    expect(started).not.toHaveBeenCalled();
  });

  it.each(["recovery", "low", "stop", "stopped holders"] as const)(
    "joins a second capacity eviction while the first waiter needs memory: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first, second] = await fillLiveSessions(owner);
      assert(first && second);
      const a = createDeferred();
      const b = createDeferred();
      const stopped = outcome === "stopped holders";
      vi.spyOn(first.handle, "isIdle").mockReturnValue(!stopped);
      vi.spyOn(second.handle, "isIdle").mockReturnValue(!stopped);
      vi.spyOn(first.handle, "waitForExit").mockReturnValue(a.promise);
      vi.spyOn(second.handle, "waitForExit").mockReturnValue(b.promise);
      const controller = new AbortController();
      const starts: string[] = [];
      const failures: unknown[] = [];
      const submit = async (name: string, signal?: AbortSignal) => {
        const { context } = await createExecution({ abortSignal: signal });
        context.params.trigger = "user";
        context.params.sessionId = name;
        await runTurn(context, () => starts.push(name), { liveSession: true }).catch(
          (error: unknown) => failures.push(error),
        );
      };
      const one = submit("first", controller.signal);
      await vi.advanceTimersByTimeAsync(1);
      const two = submit("second");
      try {
        await vi.advanceTimersByTimeAsync(1);
        if (stopped) {
          first.handle.close("abort");
          second.handle.close("abort");
        }
        expect(first.close).toHaveBeenCalledExactlyOnceWith(stopped ? "abort" : "idle");
        expect(second.close).toHaveBeenCalledExactlyOnceWith(stopped ? "abort" : "idle");
        hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
        a.resolve();
        await vi.advanceTimersByTimeAsync(500);
        expect(failures).toEqual([]);
        expect(starts).toEqual([]);
        if (outcome === "stop") {
          controller.abort();
          await one;
        }
        if (outcome !== "low") {
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        }
        b.resolve();
        await Promise.all([one, two]);
        if (outcome === "low") {
          const low = expect.objectContaining({ code: "cli_live_session_host_memory" });
          expect(failures).toEqual([low, low]);
          expect(starts).toEqual([]);
        } else if (outcome === "stop") {
          expect(failures).toEqual([expect.objectContaining({ name: "AbortError" })]);
          expect(starts).toEqual(["second"]);
        } else {
          expect(failures).toEqual([]);
          expect(starts).toEqual(["first", "second"]);
        }
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        a.resolve();
        b.resolve();
        await Promise.all([one, two]);
      }
    },
  );

  it("rechecks host memory after a slot opens and releases a failed reservation", async () => {
    const { context: owner } = await createExecution();
    const busy = await fillLiveSessions(owner);
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { context } = await createExecution({ timeoutMs: 0 });
    const execute = vi.fn(async function* () {
      yield SUCCESS_RESULT;
    });
    const waiting = runPlugin(context, execute, { liveSession: true });
    await vi.advanceTimersByTimeAsync(9_000);
    hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
    const [first] = busy;
    assert(first);
    first.handle.close("abort");
    await expect(waiting).rejects.toMatchObject({ code: "cli_live_session_host_memory" });
    expect(execute).not.toHaveBeenCalled();
    hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
    owner.params.sessionId = "replacement";
    const replacement = await registerOwnerSession(owner, "replacement", false);
    const settled = vi.fn();
    const retry = runPlugin(context, execute, { liveSession: true }).finally(settled);
    const refused = expect(retry).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    replacement.handle.close("abort");
    await replacement.handle.waitForExit();
    await vi.advanceTimersByTimeAsync(0);
    await runPlugin(context, execute, { liveSession: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("starts at the configured CLI memory floor without evicting an idle process", async () => {
    const owner = await createExecution();
    owner.context.params.sessionId = "other-owner";
    owner.context.params.sessionKey = "agent:main:other-owner";
    const idle = await registerOwnerSession(owner.context, "idle");
    const { context } = await createExecution({
      config: { agents: { defaults: { cliLiveSessionMinFreeMiB: 512 } } },
    });
    hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);

    await expect(
      runTurn(context, (execution) => Boolean(execution.liveSession), { liveSession: true }),
    ).resolves.toBe(true);
    expect(idle.close).not.toHaveBeenCalled();
  });

  it("allows a first session with the CLI memory floor disabled", async () => {
    const { context } = await createExecution({
      config: { agents: { defaults: { cliLiveSessionMinFreeMiB: 0 } } },
    });
    hostMemory.freeBytes.mockReturnValue(0);

    await expect(
      runTurn(context, (execution) => Boolean(execution.liveSession), { liveSession: true }),
    ).resolves.toBe(true);
  });

  it("refuses a new process below a raised CLI memory floor", async () => {
    const { context } = await createExecution({
      config: { agents: { defaults: { cliLiveSessionMinFreeMiB: 2048 } } },
    });
    hostMemory.freeBytes.mockReturnValue(2048 * 1024 ** 2 - 1);

    await expect(runTurn(context, () => {}, { liveSession: true })).rejects.toMatchObject({
      code: "cli_live_session_host_memory",
    });
  });

  it("closes the least recently used idle process before low memory starts another", async () => {
    const owner = async (name: string) => {
      const { context } = await createExecution({ runId: `memory-${name}` });
      context.params.sessionId = `memory-${name}`;
      context.params.sessionKey = `agent:main:memory-${name}`;
      return registerOwnerSession(context, name, name !== "busy");
    };
    const older = await owner("older");
    const busy = await owner("busy");
    const recent = await owner("recent");
    older.capability.activate(older.handle);
    const { context } = await createExecution({ runId: "memory-new" });
    context.params.sessionId = "memory-new";
    context.params.sessionKey = "agent:main:memory-new";
    hostMemory.freeBytes.mockReturnValueOnce(LOW_MEMORY);

    await runTurn(
      context,
      (execution) => {
        const capability = execution.liveSession;
        const handle: CliBackendLiveSessionHandle = {
          generation: "new",
          fingerprint: capability?.fingerprint ?? "",
          isIdle: () => true,
          close: () => capability?.remove(handle),
          waitForExit: async () => {},
        };
        capability?.register(handle);
        activeSessions.add(handle);
      },
      { liveSession: true },
    );
    expect(recent.close).toHaveBeenCalledWith("idle");
    expect(older.close).not.toHaveBeenCalled();
    expect(busy.close).not.toHaveBeenCalled();
  });

  it("fails over with host-memory copy when low memory leaves only busy processes", async () => {
    const owner = await createExecution({ runId: "memory-busy" });
    owner.context.params.sessionId = "memory-busy";
    owner.context.params.sessionKey = "agent:main:memory-busy";
    const busy = await registerOwnerSession(owner.context, "busy", false);
    const { context } = await createExecution({ runId: "memory-starved" });
    context.params.sessionId = "memory-starved";
    context.params.sessionKey = "agent:main:memory-starved";
    hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
    const execute = vi.fn(async function* () {
      yield SUCCESS_RESULT;
    });

    const error = await runPlugin(context, execute, { liveSession: true }).catch(
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ reason: "overloaded", code: "cli_live_session_host_memory" });
    expect(execute).not.toHaveBeenCalled();
    expect(busy.close).not.toHaveBeenCalled();
    expect(
      resolveReplyFailureSummary({
        error,
        message: String(error),
        facts: resolveReplyFailoverFacts(error, String(error)),
      })?.text,
    ).toBe(
      "⚠️ This host is low on memory, so it could not start another session. Try again after active conversations finish.",
    );
  });

  it("rejects missing or replaced required generations but permits a deliberate cold recovery", async () => {
    const { context } = await createExecution({ runId: "plugin-required-generation" });
    context.requiredClaudeLiveSessionGeneration = "original-generation";
    const requireCurrentSession: CliBackendExecuteV2 = async function* (execution) {
      execution.liveSession?.current();
      yield SUCCESS_RESULT;
    };
    const resumedOptions = {
      liveSession: true,
      useResume: true,
      requiredGeneration: "original-generation",
    };

    await expect(runPlugin(context, requireCurrentSession, resumedOptions)).rejects.toMatchObject({
      reason: "session_expired",
      code: "cli_live_session_missing",
    });

    const replacement = await registerOwnerSession(context, "replacement-generation");
    await expect(runPlugin(context, requireCurrentSession, resumedOptions)).rejects.toMatchObject({
      reason: "session_expired",
      code: "cli_live_session_changed",
    });
    expect(replacement.close).not.toHaveBeenCalled();

    context.openClawHistoryPrompt = "Recovered conversation history.";
    await expect(
      runPlugin(context, requireCurrentSession, {
        liveSession: true,
        useResume: false,
        forceNewSession: true,
      }),
    ).resolves.toMatchObject({ reason: "exit" });
    expect(replacement.close).toHaveBeenCalledWith("restart");
  });

  it("recovers an invalidated control-only resume", async () => {
    const { context } = await createExecution();
    const session = await registerOwnerSession(context, "required-generation");
    const run = runPlugin(
      context,
      async function* () {
        yield { type: "system", subtype: "init", session_id: "sdk-session" };
        session.handle.close("abort");
      },
      { requiredGeneration: "required-generation" },
    );

    await expect(run).rejects.toMatchObject({
      reason: "session_expired",
      code: "cli_live_session_missing",
      cause: new Error("CLI plugin runtime completed without a terminal result."),
    });
  });

  it("does not replay an invalidated resume while operator input is pending", async () => {
    const { context } = await createExecution({ nativeTools: ["AskUserQuestion"] });
    const session = await registerOwnerSession(context, "required-generation");
    const answer = createDeferred<{ status: "cancelled" }>();
    mockCallGatewayTool.mockImplementation(async (method, _opts, rawParams) => {
      const params = rawParams as { id: string };
      if (method === "question.request") {
        return { id: params.id };
      }
      if (method === "question.waitAnswer") {
        return await answer.promise;
      }
      return { status: "cancelled" };
    });
    const streamError = new Error("SDK stream failed during operator input");
    let pending: ReturnType<CliBackendExecuteContextV2["requestUserInput"]> | undefined;

    const run = runPlugin(
      context,
      async function* (execution) {
        pending = execution.requestUserInput({
          toolName: "AskUserQuestion",
          questions: [{ id: "choice", header: "Continue", question: "Continue?" }],
        });
        await vi.waitFor(() => expect(mockCallGatewayTool).toHaveBeenCalledTimes(2));
        yield { type: "system", subtype: "init", session_id: "sdk-session" };
        session.handle.close("abort");
        throw streamError;
      },
      {
        requiredGeneration: "required-generation",
      },
    );

    await expect(run).rejects.toBe(streamError);
    answer.resolve({ status: "cancelled" });
    await pending;
  });

  it("claims prepared resources only for the original process and cleans after its exit", async () => {
    const first = await createExecution({ runId: "plugin-prepared-resource-owner" });
    const cleanup = vi.fn(async () => {});
    first.context.preparedBackend.claimLiveSessionResources = vi.fn(() => cleanup);
    const exited = createDeferred();
    let handle: CliBackendLiveSessionHandle | undefined;

    await runPlugin(
      first.context,
      async function* (execution) {
        const capability = execution.liveSession;
        if (!capability) {
          throw new Error("Expected a reusable plugin execution capability.");
        }
        const session: CliBackendLiveSessionHandle = {
          generation: "prepared-resource-process",
          fingerprint: capability.fingerprint,
          isIdle: () => true,
          close: vi.fn(() => capability.remove(session)),
          waitForExit: () => exited.promise,
        };
        handle = session;
        capability.register(session);
        activeSessions.add(session);
        yield SUCCESS_RESULT;
      },
      { liveSession: true },
    );

    expect(first.context.preparedBackend.claimLiveSessionResources).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();

    const resumed = await createExecution({ runId: "plugin-prepared-resource-reuse" });
    const unusedResourceClaim = vi.fn(() => vi.fn(async () => {}));
    resumed.context.preparedBackend.claimLiveSessionResources = unusedResourceClaim;

    await runPlugin(
      resumed.context,
      async function* (execution) {
        expect(execution.liveSession?.current()).toBe(handle);
        yield SUCCESS_RESULT;
      },
      { liveSession: true },
    );

    expect(unusedResourceClaim).not.toHaveBeenCalled();
    const closing = closeCliLiveSession(first.context, "restart");
    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();

    exited.resolve();
    await closing;
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("allows an available native tool without an OpenClaw exec approval", async () => {
    const { context } = await createExecution({
      config: { tools: { exec: { security: "allowlist", ask: "off" } } },
      nativeTools: ["Read"],
    });
    const decision = await runTurn(context, (execution) =>
      requestNativeTool(execution, "Read", { file_path: "/tmp/example.png" }),
    );

    expect(decision).toMatchObject({
      behavior: "allow",
      updatedInput: { file_path: "/tmp/example.png" },
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("fails closed for unnamed and unavailable native tools before requesting approval", async () => {
    const { context } = await createExecution({ nativeTools: ["Read"] });
    const decisions: CliBackendToolPermissionResult[] = [];

    await runTurn(context, async (execution) => {
      decisions.push(await requestNativeTool(execution, "   "));
      decisions.push(await requestNativeTool(execution, "Bash"));
    });

    expect(decisions).toEqual([
      expect.objectContaining({ behavior: "deny", message: expect.stringContaining("unnamed") }),
      expect.objectContaining({
        behavior: "deny",
        message: expect.stringContaining("unavailable"),
      }),
    ]);
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("fences a retained permission callback as soon as its turn finishes", async () => {
    const { context } = await createExecution();
    const requestToolPermission = await runTurn(
      context,
      (execution) => execution.requestToolPermission,
    );

    await expect(
      requestToolPermission?.({ toolName: "Bash", toolInput: { command: "echo stale" } }),
    ).resolves.toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("no longer active"),
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("preserves a provider-error subtype if the plugin throws while draining", async () => {
    const { context } = await createExecution();
    const output: string[] = [];
    const terminal = {
      type: "result",
      subtype: "error_during_execution",
      is_error: false,
      api_error_status: 529,
      errors: ["Anthropic API overloaded (529)."],
    };

    await expect(
      runPlugin(
        context,
        async function* () {
          yield terminal;
          yield SUCCESS_RESULT;
          throw new Error("SDK stream closed after the provider error");
        },
        { consumeStdout: output.push.bind(output) },
      ),
    ).resolves.toMatchObject({ reason: "exit", exitCode: 0 });

    expect(output.map((line) => JSON.parse(line))).toEqual([terminal, SUCCESS_RESULT]);
  });

  it("rejects an interim result without its continuation final", async () => {
    const { context } = await createExecution();

    await expect(
      runPlugin(context, async function* () {
        yield { ...SUCCESS_RESULT, openclaw_interim_result: true };
      }),
    ).rejects.toThrow("without a terminal result");
  });

  it("never replays substantive assistant output after a no-output timeout", async () => {
    vi.useFakeTimers();
    const timeout = vi.fn();
    const { run } = await startBlockedRun({
      timeoutMs: 5_000,
      event: { type: "assistant", message: { content: [{ type: "text", text: "started" }] } },
      useResume: true,
      onNoOutputTimeout: timeout,
    });
    await vi.advanceTimersByTimeAsync(100);

    await expect(run).resolves.toMatchObject({ reason: "no-output-timeout" });
    expect(timeout).toHaveBeenCalledOnce();
    expect(timeout.mock.calls[0]?.[0]).toMatchObject({ reason: "timeout" });
    expect(timeout.mock.calls[0]?.[0]?.code).toBeUndefined();
  });

  it("preserves streamed assistant output after the caller deadline expires", async () => {
    const controller = new AbortController();
    const output: string[] = [];
    const preserveOutput = vi.fn(() => output.length > 0);
    const { run } = await startBlockedRun({
      abortSignal: controller.signal,
      noOutputTimeoutMs: undefined,
      consumeStdout: output.push.bind(output),
      event: {
        type: "assistant",
        message: { content: [{ type: "text", text: "Here is the answer so far" }] },
      },
      onInterrupted: preserveOutput,
    });

    const timeout = new Error("caller deadline exceeded");
    timeout.name = "TimeoutError";
    controller.abort(timeout);

    await expect(run).resolves.toMatchObject({ reason: "manual-cancel", exitCode: null });
    expect(preserveOutput).toHaveBeenCalledExactlyOnceWith("timeout");
    expect(JSON.parse(output[0] ?? "{}")).toMatchObject({
      message: { content: [{ text: "Here is the answer so far" }] },
    });
  });
});

describe("plugin-owned CLI ask_user timeout", () => {
  it("keeps the earlier overall deadline authoritative", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 3_610_000;
    const { run } = await startBlockedRun({ timeoutMs: 150, getDeadline: () => deadline });

    await vi.advanceTimersByTimeAsync(150);
    await expect(run).resolves.toMatchObject({
      reason: "overall-timeout",
      timedOut: true,
      noOutputTimedOut: false,
    });
  });

  it("uses the exact question deadline", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 3_610_000;
    const { run, settled } = await startBlockedRun({
      timeoutMs: 4_000_000,
      getDeadline: () => deadline,
    });

    await vi.advanceTimersByTimeAsync(900_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_710_000);
    await expect(run).resolves.toMatchObject({
      reason: "no-output-timeout",
      timedOut: true,
      noOutputTimedOut: true,
    });
  });

  it("does not let a short question shrink the blocked-tool watchdog floor", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 40_000;
    const { run } = await startBlockedRun({
      timeoutMs: 2_000_000,
      getDeadline: () => deadline,
    });
    let completed = false;
    void run.then(() => {
      completed = true;
    });

    await vi.advanceTimersByTimeAsync(899_999);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run).resolves.toMatchObject({
      reason: "no-output-timeout",
      noOutputTimedOut: true,
    });
  });

  it("restores the remaining ordinary watchdog when ask_user clears early", async () => {
    vi.useFakeTimers();
    let deadline: number | undefined = Date.now() + 3_610_000;
    let onChange: (() => void) | undefined;
    const { run, settled } = await startBlockedRun({
      timeoutMs: 2_000_000,
      getDeadline: () => deadline,
      onChange: (listener) => {
        onChange = listener;
      },
    });

    await vi.advanceTimersByTimeAsync(200);
    deadline = undefined;
    onChange?.();
    await vi.advanceTimersByTimeAsync(899_799);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(run).resolves.toMatchObject({
      reason: "no-output-timeout",
      noOutputTimedOut: true,
    });
  });
});
