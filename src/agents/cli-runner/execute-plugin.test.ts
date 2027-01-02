import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveReplyFailureSummary } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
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
  readLinuxFreeSwapBytes: () => 2 * 1024 ** 3,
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

  it.each([
    { gib: 8, cpus: 4, total: 16 },
    { gib: 64, cpus: 16, total: 32 },
    { gib: 512, cpus: 64, total: 64 },
    { gib: 8, cpus: 4, total: 17, max: 17 },
  ])(
    "sizes capacity to $total sessions ($gib GiB, $cpus CPUs) and reserves extra capacity for addressed user turns",
    async ({ gib, cpus, total, max }) => {
      vi.useFakeTimers();
      setCapacity(gib, cpus);
      const config =
        max === undefined ? undefined : { agents: { defaults: { cliLiveSessionMax: max } } };
      const { context: owner } = await createExecution({ config });
      const [first] = await fillLiveSessions(owner, total > 16 ? total - 1 : total);
      assert(first);
      const starts: string[] = [];
      const queue = async (name: string, overrides: Partial<PreparedCliRunContext["params"]>) => {
        const { context } = await createExecution({ runId: name, config });
        context.params.sessionId = name;
        Object.assign(context.params, overrides);
        return runTurn(context, () => starts.push(name), { liveSession: true });
      };
      const passive = queue("room", {
        trigger: "user",
        currentInboundEventKind: "room_event",
        inputProvenance: { kind: "external_user", sourceChannel: "discord" },
      });
      const internal = queue("internal", {
        trigger: "event",
        currentInboundEventKind: "user_request",
        inputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
      });
      await vi.advanceTimersByTimeAsync(1);
      const user = queue("user", {
        trigger: "user",
        spawnedBy: "agent:main:creator",
        sessionEntry: { sessionId: "user", updatedAt: 1, swarmCollector: true },
        currentInboundEventKind: "user_request",
      });
      await vi.advanceTimersByTimeAsync(1);
      try {
        expect(starts).toEqual(total > 16 ? ["user"] : []);
      } finally {
        first.handle.close("abort");
        await Promise.all([user, passive, internal]);
      }
      expect(starts).toEqual(["user", "room", "internal"]);
    },
  );

  async function queueBehindTwoBusySessions(bound?: number) {
    vi.useFakeTimers();
    const config = {
      agents: { defaults: { cliLiveSessionMax: 2 } },
      timeouts: bound === undefined ? undefined : { "agent.cli-session-slot-user": bound },
    };
    const { context: owner } = await createExecution({ config });
    const [first, second] = await fillLiveSessions(owner, 2);
    assert(first && second);
    const { context } = await createExecution({ config, timeoutMs: 0 });
    context.params.trigger = "user";
    return { context, first, second };
  }

  it.each([
    { bound: undefined, releaseAt: 60_000 },
    { bound: 3_500, releaseAt: 2_500 },
  ])(
    "starts a queued user once on release at $releaseAt ms (bound=$bound)",
    async ({ bound, releaseAt }) => {
      const { context, first, second } = await queueBehindTwoBusySessions(bound);
      const launch = vi.fn(() => "answer");
      const pending = runTurn(context, launch, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(releaseAt);
        expect(launch).not.toHaveBeenCalled();
        expect(second.close).not.toHaveBeenCalled();
      } finally {
        first.handle.close("abort");
        await pending;
      }
      await expect(pending).resolves.toBe("answer");
      expect(launch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { queueMs: undefined, waitMs: 3_500 },
    { queueMs: 12_000, waitMs: 3_500 },
    { queueMs: 4_000, waitMs: 2_000 },
  ])(
    "refuses a busy user turn at $waitMs ms (fallback queue=$queueMs)",
    async ({ queueMs, waitMs }) => {
      const { context, first } = await queueBehindTwoBusySessions(3_500);
      if (queueMs !== undefined) {
        const deadline = performance.now() + queueMs;
        context.params.getFallbackQueueDeadlineAtMs = () => deadline;
      }
      const launch = vi.fn();
      const refused = vi.fn();
      const pending = runTurn(context, launch, { liveSession: true }).catch(refused);
      try {
        await vi.advanceTimersByTimeAsync(waitMs - 1);
        expect(refused).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(refused).toHaveBeenCalledOnce();
        const error: unknown = refused.mock.calls[0]?.[0];
        expect(error).toMatchObject({ code: "cli_live_session_limit" });
        expect(
          resolveReplyFailureSummary({
            error,
            message: String(error),
            facts: resolveReplyFailoverFacts(error, String(error)),
          })?.text,
        ).toContain("No session slot opened in time");
      } finally {
        first.handle.close("abort");
        await pending;
      }
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { before: 2, after: 1 },
    { before: 1, after: 2 },
    { before: 1, after: undefined },
  ])("applies a cap change from $before to $after to queued starts", async ({ before, after }) => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const busy = await fillLiveSessions(owner, before);
    const { context } = await createExecution({
      config: { agents: { defaults: { cliLiveSessionMax: before } } },
    });
    context.params.trigger = "user";
    const launched = vi.fn(() => "answer");
    const pending = runTurn(context, launched, { liveSession: true });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(launched).not.toHaveBeenCalled();
      setRuntimeConfigSnapshot(
        after === undefined ? {} : { agents: { defaults: { cliLiveSessionMax: after } } },
      );
      if (before === 2) {
        busy[0]!.handle.close("abort");
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(launched).toHaveBeenCalledTimes(after === 1 ? 0 : 1);
      expect(busy.at(-1)?.close).not.toHaveBeenCalled();
    } finally {
      busy.at(-1)?.handle.close("abort");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
    }
    await expect(pending).resolves.toBe("answer");
  });

  it.each([
    { trigger: "event", max: 2, first: "chat" },
    { trigger: "user", max: 2, first: "waiting" },
    { trigger: "event", max: 3, first: "both" },
  ] as const)(
    "ranks a new chat with a queued $trigger turn when the cap rises from one to $max",
    async ({ trigger, max, first }) => {
      vi.useFakeTimers();
      const config = { agents: { defaults: { cliLiveSessionMax: 1 } } };
      const { context: owner } = await createExecution({ config });
      const [busy] = await fillLiveSessions(owner, 1);
      assert(busy);
      const { context: waiting } = await createExecution({ config });
      waiting.params.trigger = trigger;
      waiting.params.sessionId = "waiting";
      const { context: chat } = await createExecution({ config });
      chat.params.trigger = "user";
      chat.params.sessionId = "chat";
      const release = createDeferred();
      const starts: string[] = [];
      const start = (context: PreparedCliRunContext) =>
        runTurn(
          context,
          async () => {
            starts.push(context.params.sessionId);
            await release.promise;
          },
          { liveSession: true },
        );
      const queued = start(waiting);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual([]);
      setRuntimeConfigSnapshot({ agents: { defaults: { cliLiveSessionMax: max } } });
      const arriving = start(chat);
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(starts.toSorted()).toEqual(first === "both" ? ["chat", "waiting"] : [first]);
      } finally {
        release.resolve();
        busy.handle.close("abort");
        await Promise.all([queued, arriving]);
      }
      expect(starts.toSorted()).toEqual(["chat", "waiting"]);
    },
  );

  it("admits uncancelled user turns in FIFO order ahead of internal turns without tripping silence watchdog", async () => {
    vi.useFakeTimers();
    const config = {
      agents: { defaults: { cliLiveSessionMax: 2 } },
      timeouts: { "agent.cli-session-slot-user": 3_500 },
    };
    const { context: owner } = await createExecution({ config });
    const busy = await fillLiveSessions(owner, 2);
    const starts: string[] = [];
    const queue = async (name: string, trigger: "event" | "user") => {
      const controller = new AbortController();
      const { context } = await createExecution({
        runId: name,
        abortSignal: controller.signal,
        config,
      });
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
    vi.spyOn(last.handle, "isIdle").mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(last.close).toHaveBeenCalledWith("idle");
    await Promise.all([internal.run, first.run, second.run]);
    expect(starts).toEqual(["first", "second", "internal"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [10_000, undefined],
    [4_000, 4_000],
  ])("bounds internal slot waits to %i ms (setting=%s)", async (waitMs, setting) => {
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
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE });
    hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(launched).not.toHaveBeenCalled();
    await runTurn(context, launched, { liveSession: true });
    expect(launched).toHaveBeenCalledOnce();
  });

  it("unblocks all 16 parents waiting on internal children while keeping a foreground user queued", async ({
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
      if (index % 3 === 0) {
        child.params.lane = "subagent";
        child.params.currentInboundEventKind = "user_request";
      } else if (index % 3 === 1) {
        child.params.currentInboundEventKind = "user_request";
        child.params.inputProvenance = { kind: "external_user", sourceTool: "sessions_send" };
      } else {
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
    for (const result of await Promise.all(joins)) {
      expect(result).toMatchObject({
        code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
        reason: "overloaded",
      });
      expect(hasModelFallbackStop(result)).toBe(false);
    }
    const [retry] = children;
    assert(retry);
    await expect(runPlugin(retry, execute, { liveSession: true })).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(watchdog.decide().action).toBe("observe");
    expect(userStarted).not.toHaveBeenCalled();
    for (const parent of parents) {
      await closeCliLiveSession(parent, "restart");
    }
    await expect(interactive).resolves.toBe("observe");
    expect(userStarted).toHaveBeenCalledOnce();
    await runPlugin(retry, execute, { liveSession: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    { bound: undefined, firstWait: 100 },
    { bound: 3_500, firstWait: 100 },
    { bound: 50, firstWait: 50 },
  ])(
    "keeps an exhausted fallback window from replacing a live process (user limit=$bound)",
    async ({ bound, firstWait }) => {
      const { context, first } = await queueBehindTwoBusySessions(bound);
      const queueDeadline = performance.now() + 200;
      context.params.getFallbackQueueDeadlineAtMs = () => queueDeadline;
      const launch = vi.fn();
      const refusal = { code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE };
      const pending = expect(runTurn(context, launch, { liveSession: true })).rejects.toMatchObject(
        refusal,
      );
      await vi.advanceTimersByTimeAsync(firstWait);
      await pending;
      if (firstWait === 50) {
        await vi.advanceTimersByTimeAsync(151);
        await expect(runTurn(context, launch, { liveSession: true })).rejects.toMatchObject(
          refusal,
        );
      }
      first.handle.close("abort");
      await vi.advanceTimersByTimeAsync(0);
      const owner = await registerOwnerSession(context, "fallback");
      context.params.getFallbackQueueDeadlineAtMs = undefined;
      await expect(
        runTurn(context, launch, { liveSession: true, forceNewSession: true }),
      ).rejects.toMatchObject(refusal);
      expect(owner.close).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it.each(["release", "fallback", "stop"] as const)(
    "reserves half of the remaining Gateway queue window for fallback and shares expiration: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first, idle] = await fillLiveSessions(owner);
      assert(first && idle);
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
          await runTurn(context, submitted, { liveSession: true }).catch(refused);
          expect(refused).toHaveBeenCalledTimes(2);
          first.handle.close("idle");
          await vi.advanceTimersByTimeAsync(1);
          vi.spyOn(idle.handle, "isIdle").mockReturnValue(true);
          hostMemory.freeBytes.mockReturnValue(LOW_MEMORY);
          await expect(
            runTurn({ ...context, modelId: "alternate-cli" }, submitted, { liveSession: true }),
          ).rejects.toMatchObject({ code: "cli_live_session_host_memory" });
          expect(idle.close).not.toHaveBeenCalled();
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
          await runTurn({ ...context, modelId: "alternate-cli" }, submitted, { liveSession: true });
          expect(submitted).toHaveBeenCalledOnce();
        } else if (outcome === "stop") {
          expect(refused).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "AbortError" }),
          );
          expect(submitted).not.toHaveBeenCalled();
        } else {
          expect(refused).not.toHaveBeenCalled();
          expect(submitted).toHaveBeenCalledOnce();
        }
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        if (outcome !== "release") {
          first.handle.close("idle");
        }
        await vi.advanceTimersByTimeAsync(1);
        await pending;
      }
    },
  );

  it("reports cli_live_session_limit when a turn deadline expires before launch and shares it across same-turn candidates", async () => {
    vi.useFakeTimers();
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner);
    assert(first);
    const { context } = await createExecution({ timeoutMs: 250 });
    context.params.trigger = "user";
    const started = vi.fn();
    const waiting = runTurn(context, started, { liveSession: true, noOutputTimeoutMs: 100 });
    const refused = expect(waiting).rejects.toMatchObject({
      code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    });
    await vi.advanceTimersByTimeAsync(250);
    await refused;
    await expect(
      runTurn({ ...context, modelId: "another-cli" }, started, { liveSession: true }),
    ).rejects.toMatchObject({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE });
    const { context: fresh } = await createExecution({ timeoutMs: 250 });
    fresh.params.trigger = "user";
    const freshTurn = runTurn(fresh, started, { liveSession: true });
    first.handle.close("idle");
    await vi.advanceTimersByTimeAsync(0);
    await freshTurn;
    expect(started).toHaveBeenCalledOnce();
  });

  it.each([
    {
      hostMiB: 512,
      processMiB: 512,
      weight: 0.5,
      waits: false,
      code: "cli_live_session_host_memory",
    },
    { hostMiB: 1536, processMiB: 3072, weight: 1, waits: true, code: "cli_live_session_limit" },
  ])(
    "keeps the seventeenth session's RAM guard at $hostMiB MiB with swap",
    async ({ hostMiB, processMiB, weight, waits, code }) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      await fillLiveSessions(owner);
      hostMemory.freeBytes.mockReturnValue(hostMiB * 1024 ** 2);
      hostMemory.availableBytes.mockReturnValue(processMiB * 1024 ** 2);
      const { context } = await createExecution({
        config: {
          agents: { defaults: { cliLiveSessionMax: 20, cliLiveSessionSwapWeight: weight } },
        },
      });
      context.params.trigger = "user";
      const deadline = performance.now() + 500;
      context.params.getFallbackQueueDeadlineAtMs = () => deadline;
      const waiting = vi.fn();
      const signal = new AbortController().signal;
      try {
        const start = prepareCliLiveSessionStart(context, signal, waiting).catch(
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(250);
        expect(await start).toMatchObject({ code });
        expect(waiting.mock.calls).toEqual(waits ? [[true]] : []);
      } finally {
        finishCliLiveSessionTurn(signal);
      }
    },
  );

  it("uses host free memory up to 16 slots and checks process headroom above 16", async () => {
    vi.useFakeTimers();
    setCapacity(768 / 1024, 2);
    hostMemory.availableBytes.mockReturnValue(LOW_MEMORY);
    const { context: small } = await createExecution();
    const smallLaunched = vi.fn();
    await runTurn(small, smallLaunched, { liveSession: true });
    expect(smallLaunched).toHaveBeenCalledOnce();
    await closeCliLiveSession(small, "restart");

    setCapacity(64, 16, "host");
    hostMemory.freeBytes.mockReturnValue(10 * 1024 ** 3);
    hostMemory.availableBytes.mockReturnValue(2 * 1024 ** 3);
    const { context: owner } = await createExecution();
    const [first] = await fillLiveSessions(owner);
    assert(first);
    const { context: extra } = await createExecution();
    extra.params.trigger = "user";
    const launched = vi.fn();
    const pending = runTurn(extra, launched, { liveSession: true });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(launched).not.toHaveBeenCalled();
    hostMemory.availableBytes.mockReturnValue(3 * 1024 ** 3);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(launched).toHaveBeenCalledOnce();
    first.handle.close("abort");
  });

  it.each(["ready", "cancel"] as const)(
    "reserves 2 GiB startup headroom per extra launch until %s and confirmed exit",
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
      const exited = createDeferred();
      let markReady: (() => void) | undefined;
      const launched = vi.fn();
      const primary = runPlugin(
        first,
        async function* ({ liveSession, registerTurnStatus }) {
          assert(liveSession);
          const handle: CliBackendLiveSessionHandle = {
            generation: "launching",
            fingerprint: liveSession.fingerprint,
            isIdle: () => false,
            close: () => liveSession.remove(handle),
            waitForExit: () => exited.promise,
          };
          liveSession.register(handle);
          activeSessions.add(handle);
          liveSession.activate(handle);
          registerTurnStatus?.({ capture: () => undefined });
          yield { type: "system", subtype: "init", session_id: "first-extra" };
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
          for (const handle of activeSessions) {
            if (handle.generation === "launching") {
              handle.close("abort");
            }
          }
          await vi.advanceTimersByTimeAsync(1_100);
          expect(launched).not.toHaveBeenCalled();
          exited.resolve();
          await vi.advanceTimersByTimeAsync(1);
        } else {
          markReady();
          await vi.advanceTimersByTimeAsync(1);
          expect(launched).toHaveBeenCalledOnce();
        }
      } finally {
        release.resolve();
        exited.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([primary, secondary]);
      }
      expect(launched).toHaveBeenCalledOnce();
    },
  );

  it.each(["recovered", "second idle", "still low", "stop"] as const)(
    "waits on low-memory idle eviction until recovery or failure: %s",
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
      const controller = new AbortController();
      const { context } = await createExecution({ timeoutMs: 0, abortSignal: controller.signal });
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
        if (outcome === "recovered") {
          hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        } else if (outcome === "stop") {
          controller.abort();
        }
        await vi.advanceTimersByTimeAsync(1);
        if (outcome === "still low") {
          expect(second.close).toHaveBeenCalledWith("idle");
          exit.resolve();
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ code: "cli_live_session_host_memory" }),
          );
        } else if (outcome === "stop") {
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "AbortError" }),
          );
        } else {
          expect(second.close).toHaveBeenCalledTimes(outcome === "second idle" ? 1 : 0);
          expect(settled).toHaveBeenCalledExactlyOnceWith("launched");
        }
      } finally {
        hostMemory.freeBytes.mockReturnValue(8 * 1024 ** 3);
        exit.resolve();
        await pending;
        await closeCliLiveSession(owner, "restart");
      }
      expect(started).toHaveBeenCalledTimes(
        outcome === "recovered" || outcome === "second idle" ? 1 : 0,
      );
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

  it.each([
    { state: "live", timedOut: false, cap: 2 },
    { state: "retiring", timedOut: false, cap: 2 },
    { state: "live", timedOut: true, cap: 2 },
    { state: "retiring", timedOut: true, cap: 2 },
    { state: "live", timedOut: false, cap: 1 },
    { state: "retiring", timedOut: true, cap: 1 },
  ])(
    "retries immediately if a slot opens after $state cleanup at cap $cap (timedOut=$timedOut)",
    async ({ state, timedOut, cap }) => {
      const { context, first } = await queueBehindTwoBusySessions(100);
      const initial = runTurn(context, () => "first", { liveSession: true }).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(timedOut ? 100 : 50);
      first.handle.close("abort");
      await vi.advanceTimersByTimeAsync(0);
      if (timedOut) {
        expect(await initial).toMatchObject({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE });
      } else {
        expect(await initial).toBe("first");
      }
      const owner = await registerOwnerSession(context, state);
      const exit = createDeferred();
      vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
      if (state === "retiring") {
        owner.handle.close("idle");
      }
      await vi.advanceTimersByTimeAsync(100);
      const launch = vi.fn(() => "answer");
      const settled = vi.fn();
      const retry = runTurn(context, launch, { liveSession: true, forceNewSession: true })
        .catch((error: unknown) => error)
        .finally(settled);
      await vi.advanceTimersByTimeAsync(1);
      setRuntimeConfigSnapshot({ agents: { defaults: { cliLiveSessionMax: cap } } });
      exit.resolve();
      expect(owner.close).toHaveBeenCalledWith(state === "live" ? "restart" : "idle");
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledOnce();
      const result = await retry;
      if (cap === 2) {
        expect(result).toBe("answer");
        expect(launch).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({ code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE });
        expect(hasModelFallbackStop(result)).toBe(false);
        expect(launch).not.toHaveBeenCalled();
      }
    },
  );

  it("lets a user replace a session when required cleanup outlasts the slot limit", async () => {
    vi.useFakeTimers();
    const config = {
      agents: { defaults: { cliLiveSessionMax: 1 } },
      timeouts: { "agent.cli-session-slot-user": 100 },
    };
    const { context } = await createExecution({ config });
    context.params.trigger = "user";
    const owner = await registerOwnerSession(context, "old");
    const exit = createDeferred();
    vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
    context.systemPrompt = "Changed prompt";
    context.params.onCommandStart = vi.fn(async () => {});
    const launch = vi.fn(() => "answer");
    const pending = runTurn(context, launch, { liveSession: true, useResume: true }).catch(
      (error: unknown) => error,
    );
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(owner.close).toHaveBeenCalledWith("restart");
      expect(launch).not.toHaveBeenCalled();
    } finally {
      exit.resolve();
    }
    await expect(pending).resolves.toBe("answer");
    expect(launch).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(150);
    const { context: other } = await createExecution({ config });
    const [busy] = await fillLiveSessions(other, 1);
    assert(busy);
    const retry = runTurn(context, launch, { liveSession: true }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50);
    busy.handle.close("abort");
    expect(launch).toHaveBeenCalledOnce();
    await expect(retry).resolves.toBe("answer");
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it.each(["pre-handoff", "sdk-encoder", "iterator-restart"] as const)(
    "stops fallback with cleanup timeout when predecessor replacement stalls (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const { context } = await createExecution({ timeoutMs: 250 });
      const exit = createDeferred();
      const exposed = vi.fn(async () => {});
      const started = vi.fn(async () => {});
      const encodeArgs = mode === "sdk-encoder" ? vi.fn(() => ["-p", "--image-input"]) : undefined;
      let ownerClose: ReturnType<typeof vi.fn> | undefined;
      if (mode === "sdk-encoder") {
        context.params.beforePrompt = exposed;
        context.params.onCommandStart = started;
        await runPlugin(
          context,
          async function* ({ liveSession }) {
            assert(liveSession);
            const created: CliBackendLiveSessionHandle = {
              generation: "encoded",
              fingerprint: liveSession.fingerprint,
              isIdle: () => true,
              close: () => liveSession.remove(created),
              waitForExit: () => exit.promise,
            };
            liveSession.register(created);
            activeSessions.add(created);
            liveSession.activate(created);
            yield SUCCESS_RESULT;
          },
          { liveSession: true, useResume: true, encodeArgs },
        );
      } else {
        const owner = await registerOwnerSession(context, "old");
        ownerClose = owner.close;
        vi.spyOn(owner.handle, "waitForExit").mockReturnValue(exit.promise);
      }
      context.systemPrompt = "Changed prompt";
      const sent = vi.fn();
      const execute: CliBackendExecuteV2 = async function* (request) {
        if (mode === "iterator-restart") {
          assert(request.liveSession);
          await request.liveSession.restart();
        }
        sent();
        yield SUCCESS_RESULT;
      };
      try {
        const run = () =>
          runPlugin(context, execute, { liveSession: true, useResume: true, encodeArgs });
        const pending = (
          mode === "pre-handoff"
            ? withScheduledNoticePrompt(context.params.runId, exposed, run)
            : run()
        ).catch((error: unknown) => error);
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
        expect(sent).not.toHaveBeenCalled();
        if (ownerClose) {
          expect(ownerClose).toHaveBeenCalledWith("restart");
        }
        if (mode === "sdk-encoder") {
          expect(encodeArgs).toHaveBeenCalledOnce();
          expect(exposed).toHaveBeenCalledOnce();
        } else if (mode === "pre-handoff") {
          expect(exposed).not.toHaveBeenCalled();
        }
      } finally {
        exit.resolve();
        await closeCliLiveSession(context, "restart");
      }
    },
  );

  it.each(["unconfirmed", "stalled", "throwing-probe"] as const)(
    "keeps %s idle eviction safe and falls back to another idle session",
    async (outcome) => {
      vi.useFakeTimers();
      const { context: owner } = await createExecution();
      const [first, second] = await fillLiveSessions(owner);
      assert(first && second);
      const stalled = createDeferred();
      const exit = vi.spyOn(first.handle, "waitForExit");
      if (outcome === "stalled") {
        vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
        exit.mockReturnValueOnce(stalled.promise);
      } else if (outcome === "unconfirmed") {
        vi.spyOn(first.handle, "isIdle").mockReturnValue(true);
        exit.mockRejectedValue(new Error("exit unconfirmed"));
      } else {
        vi.spyOn(first.handle, "isIdle").mockImplementationOnce(() => {
          throw new Error("plugin probe failed");
        });
      }
      vi.spyOn(second.handle, "isIdle").mockReturnValue(true);
      const confirmed = createDeferred();
      vi.spyOn(second.handle, "waitForExit").mockReturnValueOnce(confirmed.promise);
      const { context } = await createExecution();
      const started = vi.fn();
      const waiting = runTurn(context, started, { liveSession: true });
      try {
        await vi.advanceTimersByTimeAsync(1);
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
      expect(vi.getTimerCount()).toBe(0);
    },
  );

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

  it("ignores a retained yield callback after its attempt finishes", async () => {
    const { context } = await createExecution();
    const completeYieldTurn = vi.fn(() => true);
    const retained = await runTurn(
      context,
      (execution) => {
        expect(execution.completeYieldTurn?.()).toBe(true);
        return execution.completeYieldTurn;
      },
      { mcpCapture: { beginCapture: () => {}, completeYieldTurn } },
    );

    expect(retained?.()).toBe(false);
    expect(completeYieldTurn).toHaveBeenCalledOnce();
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
