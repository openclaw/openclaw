import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  CLI_RESUME_WATCHDOG_DEFAULTS,
  type CliBackendExecuteContextV2,
  type CliBackendMessageInjection,
  type CliBackendToolPermissionResult,
  type CliBackendTurnStatus,
} from "openclaw/plugin-sdk/cli-backend";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as stdio from "openclaw/plugin-sdk/process-runtime";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  withinTest,
  type FixtureReceiptChannel,
} from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as cliProcess from "./cli-process.js";
import { CLAUDE_PROTOCOL_FIXTURE } from "./cli-runtime.protocol.test-support.js";
import {
  collectClaudeCli,
  createCliTestHarness,
  prepareClaudeCli,
  resultDetail,
  waitForProcessExit,
  withClaudeCliTestDeadline,
} from "./cli-runtime.test-support.js";
import { executeClaudeCli, type ClaudeCliExecuteContext } from "./cli.runtime.js";

const harness = createCliTestHarness("openclaw-claude-protocol-");
const IDLE_TIMEOUT_MS = 10 * 60 * 1_000;
const createLiveSession = harness.liveSession.bind(harness);
const INPUT = "synthetic user input";
const SYSTEM = "synthetic operator instructions";
const PRIVATE = "current private context";
const SESSION_ID = "a174e16f-b6e9-48da-ad5a-c437dfc2f9b4";
let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts.close();
});

afterEach(async () => {
  await harness.cleanup();
  vi.restoreAllMocks();
});

const denied = (): CliBackendToolPermissionResult => ({
  behavior: "deny",
  message: "Fixture denied.",
});
const allowInput: NonNullable<CliBackendExecuteContextV2["requestToolPermission"]> = async ({
  toolInput,
}) => ({ behavior: "allow", updatedInput: toolInput });
const permission = (
  handler: CliBackendExecuteContextV2["requestToolPermission"] = async () => denied(),
) => vi.fn(handler);
async function createContext(
  scenario = "normal",
  overrides: Partial<ClaudeCliExecuteContext> = {},
) {
  const liveSession = overrides.liveSession ?? createLiveSession();
  const context = await harness.context(
    fixtureReceiptClientSource(receipts.endpoint) + "\n" + CLAUDE_PROTOCOL_FIXTURE,
    {
      prompt: INPUT,
      systemPrompt: SYSTEM,
      liveSession,
      requestToolPermission: permission(),
      requestUserInput: vi.fn<CliBackendExecuteContextV2["requestUserInput"]>(async () => ({
        status: "cancelled",
        message: "No question expected.",
      })),
      ...overrides,
    },
    { CLAUDE_FIXTURE_SCENARIO: scenario },
  );
  return { ...context, liveSession };
}
const collect = (
  context: CliBackendExecuteContextV2,
  overrides?: Partial<CliBackendExecuteContextV2>,
) => collectClaudeCli(overrides ? { ...context, ...overrides } : context);
const runDetail = async (
  context: CliBackendExecuteContextV2,
  overrides?: Partial<CliBackendExecuteContextV2>,
) => resultDetail(await collect(context, overrides));
const fixtureFile = (context: CliBackendExecuteContextV2, name: string) =>
  path.join(context.cwd, name);
const readFixture = (context: CliBackendExecuteContextV2, name: string) =>
  readFile(fixtureFile(context, name), "utf8");
const releaseFixture = (context: CliBackendExecuteContextV2, name: string) =>
  writeFile(fixtureFile(context, `${name}.release`), "release");

it("sends opening input and approved images without rewriting mentions", async () => {
  const prompt = "@alice inspect @/private/config.json";
  const context = await createContext("normal", {
    prompt,
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  });
  expect((await runDetail(context)).user).toEqual([
    { type: "text", text: prompt },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
  ]);
});
function expectRetired(context: CliBackendExecuteContextV2, pid: number) {
  expect(context.liveSession?.current()).toBeUndefined();
  expect(() => process.kill(pid, 0)).toThrow();
}

function killRemaining(pids: number[]) {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function expectFinalResults(records: Record<string, unknown>[], count?: number) {
  const results = records.filter((record) => record.type === "result");
  if (count !== undefined) {
    expect(results).toHaveLength(count);
  }
  for (const interim of results.slice(0, -1)) {
    expect(interim).toHaveProperty("openclaw_interim_result", true);
  }
  expect(results.at(-1)).not.toHaveProperty("openclaw_interim_result");
}

async function expectWarmResume(
  context: CliBackendExecuteContextV2,
  detail: Record<string, unknown>,
  overrides: Partial<CliBackendExecuteContextV2> = {},
) {
  const handle = context.liveSession?.current();
  expect(handle?.isIdle()).toBe(true);
  const next = await runDetail(context, { prompt: "next input", useResume: true, ...overrides });
  expect(next).toMatchObject({ pid: detail.pid, turn: 2, user: overrides.prompt ?? "next input" });
  expect(context.liveSession?.current()).toBe(handle);
  expect(handle?.isIdle()).toBe(true);
  return next;
}

async function startInjection(
  scenario: string,
  overrides: Partial<CliBackendExecuteContextV2> = {},
) {
  let injection: CliBackendMessageInjection | undefined;
  const context = await createContext(scenario, {
    ...overrides,
    registerMessageInjection: (value) => {
      injection = value;
    },
  });
  const running = collect(context);
  void running.catch(() => {});
  await receipts.waitFor(fixtureFile(context, "turn.ready"), "ready");
  expect(injection?.isAvailable()).toBe(true);
  if (!injection) {
    throw new Error("Expected native message injection");
  }
  return { context, running, injection };
}

async function fixtureReadyBeforeSettlement(
  context: CliBackendExecuteContextV2,
  fileName: string,
  operation: PromiseLike<unknown>,
  signal: AbortSignal,
): Promise<void> {
  const readyPath = fixtureFile(context, fileName);
  const recorded = async () => {
    expect(await readFile(readyPath, "utf8")).toBe("ready");
  };
  const settled = Promise.resolve(operation).then(recorded, async (error: unknown) => {
    try {
      await recorded();
    } catch {
      throw error;
    }
  });
  await withinTest(Promise.race([receipts.waitFor(readyPath, "ready"), settled]), signal);
}

describe("Claude native stdio boundary", () => {
  it.for([
    { scenario: "shutdown-ignore", name: "native parent and child ignore EOF and SIGTERM" },
    { scenario: "shutdown-eof", name: "native parent exits immediately on EOF" },
  ])("reaps the native process tree when $name", async ({ scenario }, { signal }) => {
    const context = await createContext(scenario);
    const iterator = executeClaudeCli(withClaudeCliTestDeadline(context))[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({
      subtype: "fixture_shutdown",
      pid: expect.any(Number),
      descendantPid: expect.any(Number),
    });
    const pids = [Number(first.value?.pid), Number(first.value?.descendantPid)];
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    try {
      await withinTest(
        (async () => {
          await iterator.return?.();
          await waitForProcessExit(pids, deadline);
        })(),
        deadline,
      );
      expect(context.liveSession!.current()).toBeUndefined();
    } finally {
      killRemaining(pids);
    }
  });

  it.each([false, true])("joins cleanup before replacement (fails: %s)", async (fails) => {
    const gate = createDeferred<void>();
    const failure = new Error("artifact cleanup failed");
    const cleanupStarted = createDeferred<void>();
    const liveSession = createLiveSession(() => {
      cleanupStarted.resolve();
      return gate.promise;
    });
    const context = await createContext("normal", { liveSession, sessionId: SESSION_ID });
    const first = await runDetail(context);
    liveSession.fingerprint = "changed-authoritative-prompt";
    const pending = collect(context, {
      useResume: true,
      systemPrompt: "changed authoritative instructions",
    });
    void pending.catch(() => {});
    try {
      await cleanupStarted.promise;
      expect(liveSession.current()).toBeUndefined();
      if (fails) {
        gate.reject(failure);
        await expect(pending).rejects.toBe(failure);
      } else {
        gate.resolve();
        const second = resultDetail(await pending);
        expect(second.pid).not.toBe(first.pid);
        expect(second).toMatchObject({
          turn: 1,
          argv: expect.arrayContaining(["--resume", context.sessionId]),
          initialize: {
            systemPrompt: "changed authoritative instructions",
            systemPromptSnapshot: false,
          },
        });
      }
      expect(() => process.kill(Number(first.pid), 0)).toThrow();
      expect(liveSession.current() === undefined).toBe(fails);
    } finally {
      gate.resolve();
    }
  });
  it.each(["failed", "pending"])("retires %s OpenClaw MCP startup", async (status) => {
    const context = await createContext();
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = JSON.stringify([{ name: "openclaw", status }]);
    await expect(collect(context)).rejects.toThrow(
      `Claude Code started without the OpenClaw MCP server (status ${status}). The CLI process was retired; retry the request to start a fresh process.`,
    );
    const pid = Number(await readFixture(context, "fixture.pid"));
    expectRetired(context, pid);
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    const next = await runDetail(context, { useResume: true });
    expect(next.turn).toBe(1);
    expect(next.pid).not.toBe(pid);
    await expectWarmResume(context, next);
  });

  it.each([
    { status: "connected", reused: true },
    { status: "refused", reused: true },
    { status: "failed", reused: false },
  ])(
    "checks the OpenClaw MCP server before reusing a $status warm process",
    async ({ status, reused }) => {
      const context = await createContext("normal", { sessionId: SESSION_ID });
      context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
      const first = await runDetail(context);
      await writeFile(fixtureFile(context, "mcp.status"), status);
      if (reused) {
        await expectWarmResume(context, first);
        return;
      }
      const next = await runDetail(context, { prompt: "next input", useResume: true });
      expect(next).toMatchObject({
        turn: 1,
        user: "next input",
        argv: expect.arrayContaining(["--resume", context.sessionId]),
      });
      expect(next.pid).not.toBe(first.pid);
      expect(() => process.kill(Number(first.pid), 0)).toThrow();
    },
  );

  it("uses the configured MCP status deadline and keeps an unresponsive warm process", async () => {
    const context = await createContext("normal", { sessionId: SESSION_ID });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    const first = await runDetail(context);
    await writeFile(fixtureFile(context, "mcp.status"), "silent");
    vi.stubEnv("OPENCLAW_TIMEOUTS", '{"plugin.anthropic.cli-mcp-status":50}');
    try {
      const started = performance.now();
      await expectWarmResume(context, first);
      expect(performance.now() - started).toBeLessThan(4_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves time for the prompt when a short turn gets no MCP status", async () => {
    const context = await createContext("normal", { sessionId: SESSION_ID });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    const first = await runDetail(context);
    await writeFile(fixtureFile(context, "mcp.status"), "silent");
    context.timeoutMs = 2_000;
    const next = await runDetail(context, {
      useResume: true,
      abortSignal: AbortSignal.timeout(context.timeoutMs),
    });
    expect(next).toMatchObject({ turn: 2, pid: first.pid });
  });

  it("ends a long configured MCP status wait before the host sees a silent turn", async () => {
    const context = await createContext("normal", { sessionId: SESSION_ID });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    const first = await runDetail(context);
    await writeFile(fixtureFile(context, "mcp.status"), "silent");
    context.timeoutMs = 48 * 60 * 60 * 1_000;
    vi.stubEnv("OPENCLAW_TIMEOUTS", '{"plugin.anthropic.cli-mcp-status":240000}');
    const createTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((delayMs) => createTimeout(Math.ceil(delayMs / 50)));
    onTestFinished(() => {
      timeout.mockRestore();
      vi.unstubAllEnvs();
    });
    const watchdog = new AbortController();
    const timer = setTimeout(
      () => watchdog.abort(new Error("no output")),
      CLI_RESUME_WATCHDOG_DEFAULTS.minMs / 50,
    );
    onTestFinished(() => clearTimeout(timer));
    const next = await runDetail(context, { useResume: true, abortSignal: watchdog.signal });
    expect(next).toMatchObject({ turn: 2, pid: first.pid });
  });

  it("holds idle retirement during the MCP check and resumes it after cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const context = await createContext("normal", { sessionId: SESSION_ID });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    await runDetail(context);
    await writeFile(fixtureFile(context, "mcp.status"), "silent");
    const controller = new AbortController();
    const cancelled = new Error("synthetic cancel");
    const handle = context.liveSession.current();
    expect(handle?.isIdle()).toBe(true);
    const started = performance.now();
    const running = collect(context, { useResume: true, abortSignal: controller.signal });
    expect(handle?.isIdle()).toBe(false);
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
    expect(context.liveSession.current()).toBe(handle);
    controller.abort(cancelled);
    await expect(running).rejects.toBe(cancelled);
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(handle?.isIdle()).toBe(true);
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
    expect(context.liveSession.current()).toBeUndefined();
  });

  it("retires a failed process even when the host refuses to replace it", async () => {
    const liveSession = createLiveSession();
    const context = await createContext("normal", { liveSession, sessionId: SESSION_ID });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = '[{"name":"openclaw","status":"connected"}]';
    const first = await runDetail(context);
    const handle = liveSession.current();
    await writeFile(fixtureFile(context, "mcp.status"), "failed");
    const refused = new Error("Managed CLI live session is no longer reusable.");
    vi.spyOn(liveSession, "restart").mockRejectedValueOnce(refused);
    await expect(collect(context, { useResume: true })).rejects.toBe(refused);
    expect(liveSession.current()).toBeUndefined();
    await handle?.waitForExit();
    expectRetired(context, Number(first.pid));
  });

  it("cancels a turn whose initialize write is still blocked", async () => {
    const controller = new AbortController();
    const context = await harness.context("setInterval(() => {}, 1000);", {
      liveSession: createLiveSession(),
      systemPrompt: "x".repeat(4 * 1024 * 1024),
      abortSignal: controller.signal,
    });
    const running = collect(context);
    setTimeout(() => controller.abort(new Error("synthetic cancel")), 200);
    await expect(running).rejects.toThrow();
  });

  it.each(["capture", "missing command", "unconfirmed cleanup", "pre-aborted"] as const)(
    "preserves startup failure ownership for %s",
    async (failure) => {
      const cleanup = vi.fn(async () => {});
      const liveSession = createLiveSession(cleanup);
      const register = vi.spyOn(liveSession, "register");
      const reason =
        failure === "unconfirmed cleanup"
          ? new stdio.OwnedStdioCleanupError("synthetic startup cleanup was not confirmed")
          : new Error(`Synthetic startup failure: ${failure}.`);
      const createData = vi.fn(() => Buffer.from("synthetic unused credential"));
      if (failure === "capture") {
        liveSession.activate = () => {
          throw reason;
        };
      } else if (failure === "unconfirmed cleanup") {
        vi.spyOn(stdio, "createOwnedStdioProcess").mockRejectedValueOnce(reason);
        register.mockImplementation(() => {});
      }
      const context = await createContext("normal", { liveSession });
      if (failure === "pre-aborted") {
        context.abortSignal = AbortSignal.abort(reason);
      }
      if (failure === "missing command") {
        context.command = fixtureFile(context, "missing-claude");
        await expect(collect(context)).rejects.toMatchObject({ code: "ENOENT" });
        const next = await runDetail(await createContext("normal", { liveSession }));
        expect(next).toMatchObject({ turn: 1, user: INPUT });
        expect(cleanup).toHaveBeenCalledOnce();
      } else {
        await expect(collectClaudeCli(context, { fd: 3, createData })).rejects.toBe(reason);
        if (failure === "unconfirmed cleanup") {
          expect(register).toHaveBeenCalledOnce();
          await expect(register.mock.calls[0]?.[0].waitForExit()).rejects.toBe(reason);
        } else {
          expect(liveSession.current()).toBeUndefined();
          if (failure === "pre-aborted") {
            expect(createData).not.toHaveBeenCalled();
          }
          await expect(access(fixtureFile(context, "fixture.pid"))).rejects.toThrow();
        }
      }
    },
  );

  it.each([
    "background-success",
    "background-agent-subagent-bash-completed",
    "background-agent-subagent-bash-stopped",
    "background-parent-stopped-child-completed",
    "background-parent-stopped-child-stopped",
    "background-agent-foreground-bash",
    "background-agent-foreground-bash-run-ids",
  ])("preserves parent result ownership and warm reuse for %s", async (scenario) => {
    const release = createDeferred<CliBackendToolPermissionResult>();
    const decision = { behavior: "deny" as const, message: "Fixture released." };
    const context = await createContext(scenario, {
      requestToolPermission: () => release.promise,
    });
    const results: Record<string, unknown>[] = [];
    try {
      for await (const record of executeClaudeCli(withClaudeCliTestDeadline(context))) {
        if (record.type !== "result") {
          continue;
        }
        results.push(record);
        if (results.length === 1) {
          expect(record).toHaveProperty("openclaw_interim_result", true);
          expect(context.liveSession.current()?.isIdle()).toBe(false);
          release.resolve(decision);
        }
      }
    } finally {
      release.resolve(decision);
    }
    expectFinalResults(
      results,
      scenario.startsWith("background-parent-stopped")
        ? 4
        : scenario === "background-success" || scenario.startsWith("background-agent-foreground")
          ? 2
          : 3,
    );
    const detail = resultDetail(results);
    expect(detail.finalBackgroundAnswer).toBe(true);
    await expectWarmResume(context, detail);
  });

  it.each(["late-child", "late-child-run-ids"])(
    "retires the process when a prior turn's Agent child outlives it for %s",
    async (scenario) => {
      const context = await createContext(scenario);
      const first = await runDetail(context, { prompt: "first input" });
      expect(first.childLaunched).toBe(true);
      expect(context.liveSession.current()).toBeUndefined();
      const next = await runDetail(context, { prompt: "next input", useResume: true });
      expect(next).toMatchObject({ childLaunched: true, turn: 1 });
      expect(next.pid).not.toBe(first.pid);
    },
  );

  it("retires the process after a failed turn instead of keeping it warm", async () => {
    const context = await createContext("foreground-error");
    const records = await collect(context);
    expect(records.at(-1)).toMatchObject({ type: "result", is_error: true });
    expectRetired(context, Number(await readFixture(context, "fixture.pid")));
  });

  const allowRead = { behavior: "allow" as const, updatedInput: { file_path: "approved.txt" } };
  it.for([
    ["success", false, true, "local_bash"],
    ["batched", true, true, "local_bash"],
    ["early", true, true, "local_bash"],
    ["inline", true, true, "local_bash"],
    ["overlap", true, true, "local_bash"],
    ["overlap", true, false, "local_bash"],
    ["overlap", true, false, "local_agent"],
  ] as const)(
    "applies host policy for background Bash %s",
    async ([variant, allow, replayReceipts, taskType], { signal }) => {
      const scenario = `background-bash-${variant}`;
      const decision = allow ? allowRead : denied();
      const context = await createContext(scenario, {
        requestToolPermission: permission(async () => decision),
      });
      if (!replayReceipts) {
        context.env.CLAUDE_FIXTURE_REPLAY_RECEIPTS = "0";
      }
      context.env.CLAUDE_FIXTURE_TASK_TYPE = taskType;
      let settled = false;
      const running = collect(context).then((records) => {
        settled = true;
        return records;
      });
      void running.catch(() => {});
      try {
        await fixtureReadyBeforeSettlement(context, "background.ready", running, signal);
        expect(settled).toBe(false);
      } finally {
        await releaseFixture(context, "background");
      }
      const records = await withinTest(running, signal);
      expectFinalResults(records, scenario === "background-bash-overlap" ? 3 : undefined);
      const detail = resultDetail(records);
      expect(detail.finalBackgroundAnswer).toBe(true);
      if (!replayReceipts) {
        expect(records).not.toContainEqual(
          expect.objectContaining({ type: "user", isReplay: true }),
        );
        await expectWarmResume(context, detail, { requestToolPermission: async () => denied() });
      }
      expect(detail.notificationDecision).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision.behavior,
          ...(decision.behavior === "allow"
            ? { updatedInput: decision.updatedInput }
            : { permissionDecisionReason: decision.message }),
        },
      });
    },
  );

  it.for(["background-bash-captured-stopped", "background-bash-captured-stopped-overlap"])(
    "settles captured 2.1.286 shape for %s with same-process reuse",
    async (scenario, { signal }) => {
      const barrierReached = createDeferred<void>();
      const release = createDeferred<CliBackendToolPermissionResult>();
      const decision = { behavior: "deny" as const, message: "Fixture released." };
      const context = await createContext(scenario, {
        requestToolPermission: async ({ toolCallId, toolInput }) => {
          if (toolCallId !== "captured-release") {
            return { behavior: "allow", updatedInput: toolInput };
          }
          barrierReached.resolve();
          return release.promise;
        },
      });
      let settled = false;
      const running = collect(context).then((records) => {
        settled = true;
        return records;
      });
      void running.catch(() => {});
      try {
        await withinTest(Promise.race([barrierReached.promise, running]), signal);
        expect(settled).toBe(false);
      } finally {
        release.resolve(decision);
      }
      const records = await withinTest(running, signal);
      expectFinalResults(records, scenario.endsWith("-overlap") ? 2 : 1);
      const detail = resultDetail(records);
      expect(detail.capturedShapeAnswered).toBe(true);
      await expectWarmResume(context, detail);
    },
  );

  it.for([
    "background-bash-stopped-final",
    "background-bash-stopped-final-run-ids",
    "background-bash-stopped-final-slow",
    "background-bash-stopped-final-slow-run-ids",
  ])(
    "accepts the final answer after a TaskStopped auto-backgrounded Bash for %s",
    async (scenario, { signal }) => {
      const context = await createContext(scenario, {
        requestToolPermission: allowInput,
      });
      const records = await withinTest(collect(context), signal);
      expectFinalResults(records, 1);
      expect(records.at(-2)).toMatchObject({
        type: "assistant",
        message: { stop_reason: "end_turn" },
      });
      const detail = resultDetail(records);
      expect(detail).toMatchObject({ stoppedBashFinal: true, turn: 1 });
      await expectWarmResume(context, detail);
    },
  );

  it.each([false, true])("tracks first Bash (explicit: %s)", async (explicit) => {
    const context = await createContext("background-bash-first-seen", {
      requestToolPermission: allowInput,
    });
    context.env.CLAUDE_FIXTURE_EXPLICIT_BACKGROUND = explicit ? "1" : "0";
    const records = await collect(context);
    expectFinalResults(records, explicit ? 1 : 2);
    expect(context.liveSession?.current()?.isIdle()).toBe(true);
    if (explicit) {
      expect(await expectWarmResume(context, resultDetail(records))).toHaveProperty(
        "firstSeenBackground",
        true,
      );
    }
  });

  it.for(["abort", "process exit"])(
    "restarts fresh after pending Bash %s",
    async (termination, { signal }) => {
      const controller = new AbortController();
      let status: CliBackendTurnStatus | undefined;
      const context = await createContext("background-bash-success", {
        registerTurnStatus: (value) => {
          status = value;
        },
        abortSignal: controller.signal,
      });
      const { liveSession } = context;
      const running = collect(context);
      const outcome = running.catch((error: unknown) => error);
      let firstPid: number;
      try {
        await fixtureReadyBeforeSettlement(context, "background.ready", running, signal);
        firstPid = Number(await readFixture(context, "fixture.pid"));
        expect(liveSession.current()?.isIdle()).toBe(false);
        const assessment = status!.capture()!;
        if (termination === "abort") {
          controller.abort(new Error("Synthetic background turn cancelled."));
        } else {
          process.kill(firstPid, "SIGTERM");
        }
        expect(await withinTest(outcome, signal)).toBeInstanceOf(Error);
        expect(status!.capture() === undefined).toBe(termination === "abort");
        await expect(assessment.assess({ signal })).resolves.toEqual(
          termination === "process exit"
            ? { state: "closed", basis: "transport_closed" }
            : { state: "unknown", basis: "status_unsupported" },
        );
      } finally {
        controller.abort();
      }
      expectRetired(context, firstPid);
      const next = await runDetail(context, {
        useResume: true,
        env: { ...context.env, CLAUDE_FIXTURE_SCENARIO: "normal" },
        abortSignal: AbortSignal.timeout(10_000),
      });
      expect(next.turn).toBe(1);
      expect(next.pid).not.toBe(firstPid);
    },
  );

  it.for([
    { type: "token" as const, descriptor: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR" },
    { type: "api_key" as const, descriptor: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR" },
  ])(
    "uses a reopenable one-use $type descriptor and reaps its tree",
    async ({ type, descriptor }, { signal }) => {
      const context = await createContext("credential-tree");
      const credential = "synthetic-selected-descriptor-value";
      const prepared = await prepareClaudeCli(
        context,
        type === "token" ? { type, token: credential } : { type, key: credential },
      );
      Object.assign(context.env, prepared.env);
      const iterator = prepared.execute(withClaudeCliTestDeadline(context))[Symbol.asyncIterator]();
      let descendantPid: number | undefined;
      try {
        const first = await iterator.next();
        descendantPid = Number(first.value?.descendantPid);
        expect(context.env[descriptor]).toBe("3");
        expect(first.value).toMatchObject({
          subtype: "fixture_credential",
          descriptor: "3",
          digest: createHash("sha256").update(credential).digest("hex"),
          credentialInArgs: false,
          credentialInEnv: false,
        });
      } finally {
        await iterator.return?.();
        await prepared.cleanup();
      }
      try {
        await waitForProcessExit([descendantPid], signal);
      } finally {
        if (descendantPid) {
          killRemaining([descendantPid]);
        }
      }
    },
  );

  it.for([
    ["approval", "assertCurrent", "deny"],
    ["initialize", "assertCurrent", undefined],
    ["initialize", "prepareCredentialUse", undefined],
  ] as const)(
    "revalidates authority at %s with %s",
    async ([stage, check, decision], { signal }) => {
      let active = true;
      const reason = new Error("Synthetic admitted owner was released.");
      const approvalStarted = createDeferred<void>();
      const approval = createDeferred<CliBackendToolPermissionResult>();
      const assertActive = () => {
        if (!active) {
          throw reason;
        }
      };
      const context = await createContext(`revoked-${stage}`, {
        prompt: "Remember orange.",
        promptContext: { prependContext: "saved private context" },
        [check]: check === "prepareCredentialUse" ? async () => assertActive() : assertActive,
        requestToolPermission: async () => {
          approvalStarted.resolve();
          return stage === "approval" ? approval.promise : denied();
        },
      });
      const running = collect(context);
      const outcome = running.catch((error: unknown) => error);
      try {
        if (stage === "approval") {
          await withinTest(Promise.race([approvalStarted.promise, running]), signal);
        } else {
          await fixtureReadyBeforeSettlement(context, `${stage}.ready`, running, signal);
        }
        active = false;
      } finally {
        if (stage === "approval") {
          approval.resolve({ behavior: "allow", updatedInput: { file_path: "approved.txt" } });
        } else {
          await releaseFixture(context, stage);
        }
      }
      if (stage === "initialize") {
        expect(await withinTest(outcome, signal)).toBe(reason);
        expect(context.liveSession.current()).toBeUndefined();
        await expect(access(fixtureFile(context, "user.received"))).rejects.toThrow();
      } else {
        const detail = resultDetail(await withinTest(running, signal));
        expect(detail).toMatchObject({
          hookDecision: { hookSpecificOutput: { permissionDecision: decision } },
        });
        expect(detail.hookDecision).not.toHaveProperty("hookSpecificOutput.updatedInput");
      }
    },
  );

  it.each(["connected", undefined])("isolates warm turns with OpenClaw MCP %s", async (status) => {
    const context = await createContext("normal", {
      sessionId: SESSION_ID,
      useResume: true,
      promptContext: { prependContext: "private prefix", appendContext: "private suffix" },
      toolAvailability: { native: ["Read"], discovery: ["ToolSearch"], openClaw: ["message"] },
    });
    context.env.CLAUDE_FIXTURE_MCP_SERVERS = JSON.stringify([
      { name: "optional-server", status: "failed" },
      ...(status ? [{ name: "openclaw", status }] : []),
    ]);
    const nativeArgs = ["--fork-session", "--plugin-dir", "/tmp/synthetic-skills"];
    context.args = [
      ...context.args,
      ...nativeArgs,
      "--exclude-dynamic-system-prompt-sections",
      "--replay-user-messages",
      "--permission-mode",
      "bypassPermissions",
      "--allowedTools",
      "Bash",
      "mcp__openclaw__*",
    ];
    const detail = await runDetail(context);
    const args = detail.argv as string[];

    expect(args.slice(0, nativeArgs.length)).toEqual(nativeArgs);
    expect(args).toEqual(expect.arrayContaining(["--resume", context.sessionId]));
    expect(args).not.toContain("--session-id");
    expect(args).not.toContain(context.systemPrompt);
    expect(args.filter((arg) => arg === "--replay-user-messages")).toHaveLength(1);
    const flag = (name: string) => {
      const start = args.indexOf(name);
      if (start === -1) {
        return [];
      }
      const end = args.findIndex((value, index) => index > start && value.startsWith("--"));
      return args
        .slice(start + 1, end === -1 ? undefined : end)
        .flatMap((value) => value.split(","));
    };
    expect(args).not.toContain("bypassPermissions");
    expect([flag("--permission-mode"), flag("--tools"), flag("--allowedTools")]).toEqual([
      ["default"],
      ["Read", "ToolSearch"],
      ["mcp__openclaw__message"],
    ]);
    expect(detail).toMatchObject({
      initialize: { systemPrompt: SYSTEM, excludeDynamicSections: true },
      turn: 1,
      user: INPUT,
      synthetic: false,
      privateContext: "private prefix\n\nprivate suffix",
      permission: { behavior: "deny" },
    });
    expect(detail.initialize).not.toHaveProperty("appendSystemPrompt");
    expect(
      await expectWarmResume(context, detail, {
        prompt: "Which color?",
        promptContext: { prependContext: "second private context" },
        promptOrigin: "host",
      }),
    ).toMatchObject({ synthetic: true, privateContext: "second private context" });
  });

  it("keeps private context above Claude Code's hook limit readable", async () => {
    const framing = "completion framing";
    const appendContext = `${"r".repeat(9_822)}🦞${"<".repeat(4_000)}CHILD-RESULT-TAIL`;
    const detail = await runDetail(
      await createContext("hook-context-limit", {
        promptContext: { prependContext: framing, appendContext },
      }),
    );
    const hookContexts = detail.hookContexts as string[];

    expect(detail.modelContext).toContain("CHILD-RESULT-TAIL");
    const segments = [
      ...String(detail.modelContext).matchAll(
        /<system-reminder>\nUserPromptSubmit hook additional context: OpenClaw private context segment \d+[^\n]*\n(".*")\n<\/system-reminder>/g,
      ),
    ].map((match) => JSON.parse(expectDefined(match[1], "encoded context segment")) as string);
    expect(segments.join("")).toBe(`${framing}\n\n${appendContext}`);
    expect(hookContexts.map((value) => value.length <= 10_000)).not.toContain(false);
    expect(segments[1]?.startsWith("🦞")).toBe(true);
    expect(segments.every((segment) => segment.isWellFormed())).toBe(true);
  });

  it.each([
    [
      "mcp-hook",
      "hookDecision",
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { file_path: "fixture.txt" },
        },
      },
    ],
    ["mcp-elicitation", "elicitation", { action: "decline" }],
  ] as const)("leaves %s controls outside host permissions", async (scenario, field, expected) => {
    const context = await createContext(scenario);
    const detail = await runDetail(context);
    expect(detail[field]).toEqual(expected);
    expect(context.requestUserInput).not.toHaveBeenCalled();
    expect(context.requestToolPermission).not.toHaveBeenCalled();
  });

  it("ignores replayed records until the current input UUID starts", async () => {
    const context = await createContext("input-lifecycle", {
      requestToolPermission: permission(allowInput),
    });
    for (const prompt of ["first input", "second input"]) {
      const records = await collect(context, {
        prompt,
        promptContext: { prependContext: PRIVATE },
      });
      expect(records.filter((record) => record.type === "result")).toHaveLength(1);
      expect(records).not.toContainEqual(expect.objectContaining({ type: "assistant" }));
      expect(records).not.toContainEqual(expect.objectContaining({ type: "stream_event" }));
      expect(records).not.toContainEqual(
        expect.objectContaining({ user_message_uuid: "prior-turn" }),
      );
      const detail = resultDetail(records);
      expect(detail).toMatchObject({ user: prompt, matchedInputUuid: expect.any(String) });
      if (prompt === "second input") {
        expect(detail.priorResponses).toMatchObject({
          "prior-pre": { hookSpecificOutput: { permissionDecision: "deny" } },
          "prior-permission": { behavior: "deny" },
        });
        expect((detail.priorResponses as Record<string, unknown>)["prior-context"]).toEqual({});
      }
    }
    expect(context.requestToolPermission).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: "steer-merged", results: 1 },
    { scenario: "steer-merged", results: 1, samePrompt: true },
    { scenario: "steer-hook-repeat", results: 1 },
    { scenario: "steer-hook-rewrite", results: 1 },
    { scenario: "steer-after-result", results: 2 },
    { scenario: "steer-idle-trailer", results: 1 },
    { scenario: "steer-notification-replay", results: 2 },
    { scenario: "steer-completed-notification-replay", results: 2 },
  ])(
    "isolates steering context ($scenario, same prompt: $samePrompt)",
    async ({ scenario, results, samePrompt }) => {
      let status: CliBackendTurnStatus | undefined;
      const { context, running, injection } = await startInjection(scenario, {
        promptContext: { prependContext: PRIVATE },
        registerTurnStatus: (value) => {
          status = value;
        },
      });
      const captured = status!.capture()!;
      expect(captured.isCurrent()).toBe(true);
      await expect(captured.assess({ signal: new AbortController().signal })).resolves.toEqual({
        state: "unknown",
        basis: "process_present",
      });
      const notificationReplay = scenario.includes("notification-replay");
      const input = samePrompt
        ? context.prompt
        : notificationReplay
          ? "<task-notification><task-id>background-agent</task-id></task-notification>"
          : "steering input";
      const hook = scenario.startsWith("steer-hook-");
      const steering = { promptContext: { prependContext: "STEERING_PRIVATE_CONTEXT" } };
      await injection.queueMessage(
        input,
        async (submit) => {
          submit();
          expect(captured.isCurrent()).toBe(false);
        },
        hook ? steering : undefined,
      );
      const records = await running;
      const tagged = records.filter((record) => record.user_message_uuid !== undefined);
      expect(tagged.map((record) => record.type)).toEqual(
        expect.arrayContaining(["stream_event", "assistant", "result"]),
      );
      expect(new Set(tagged.map((record) => record.user_message_uuid)).size).toBe(1);
      expectFinalResults(records, results);
      const detail = resultDetail(records);
      expect(detail).toMatchObject({ user: input, privateContext: PRIVATE });
      if (scenario === "steer-merged") {
        expect(detail.hostFrames).toEqual([
          "control_request:initialize",
          "user",
          "control_response",
          "user",
          "control_response",
        ]);
      }
      expect(status!.capture()).toBeUndefined();
      if (notificationReplay) {
        expect(detail.finalBackgroundAnswer).toBe(true);
      }
      const additionalContext = steering.promptContext.prependContext;
      const expected = hook
        ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }
        : {};
      expect(detail.injectedContext).toEqual(expected);
      expect(detail.injectedRerunContext).toEqual(hook ? expected : undefined);
      expect(injection.isAvailable()).toBe(false);
    },
  );

  it.each([
    { text: "look at this", textBlocks: [{ type: "text", text: "look at this" }] },
    { text: "", textBlocks: [] },
  ])(
    "sends same-turn images as native image blocks (text: '$text')",
    async ({ text, textBlocks }) => {
      const { running, injection } = await startInjection("steer-merged");
      expect(injection.acceptsImages).toBe(true);
      await injection.queueMessage(text, async (submit) => submit(), {
        images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
      });
      expect(resultDetail(await running).user).toEqual([
        ...textBlocks,
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      ]);
    },
  );

  it("rejects steering before admitted private context is submitted", async () => {
    let injection: CliBackendMessageInjection | undefined;
    const context = await createContext("steer-prompt-pending", {
      promptContext: { prependContext: PRIVATE },
      registerMessageInjection: (value) => {
        injection = value;
      },
    });
    const iterator = executeClaudeCli(withClaudeCliTestDeadline(context))[Symbol.asyncIterator]();
    try {
      expect((await iterator.next()).value).toMatchObject({ type: "system", subtype: "init" });
      expect(injection?.isAvailable()).toBe(false);
      await expect(
        injection!.queueMessage(context.prompt, async (submit) => submit()),
      ).rejects.toThrow("The Claude CLI turn cannot accept more input.");
    } finally {
      await iterator.return?.();
    }
  });

  it("rejects same-turn input the native process never started", async () => {
    const { running, injection } = await startInjection("steer-exit");
    await expect(
      injection.queueMessage("lost input", async (submit) => submit()),
    ).rejects.toThrow();
    await expect(running).rejects.toThrow();
  });

  it.each(["cancelled", "discarded", "refused", "completed"])(
    "settles %s input and releases held results",
    async (state) => {
      const { running, injection } = await startInjection(`steer-${state}`);
      const receipt = injection.queueMessage("terminal input", async (submit) => submit());
      if (state === "completed") {
        await expect(receipt).resolves.toBeUndefined();
      } else {
        await expect(receipt).rejects.toThrow(`Claude CLI ${state} the injected input.`);
      }
      expectFinalResults(await running, 1);
    },
  );

  it("reports written input before Claude settles it", async () => {
    const { injection } = await startInjection("steer-refused");
    const onInputWritten = vi.fn();
    await expect(
      injection.queueMessage("late input", async (submit) => submit(), { onInputWritten }),
    ).rejects.toThrow("Claude CLI refused the injected input.");
    expect(onInputWritten).toHaveBeenCalledOnce();
  });

  it("does not report input whose native write fails", async () => {
    const createOwner = cliProcess.createClaudeCliProcessOwner;
    let child: Awaited<ReturnType<ReturnType<typeof createOwner>["spawn"]>> | undefined;
    vi.spyOn(cliProcess, "createClaudeCliProcessOwner").mockImplementation((...args) => {
      const owner = createOwner(...args);
      const spawn = owner.spawn.bind(owner);
      vi.spyOn(owner, "spawn").mockImplementation(
        async (options) => (child = await spawn(options)),
      );
      return owner;
    });
    const { injection } = await startInjection("steer-refused");
    expectDefined(child?.stdin, "Claude CLI input pipe").destroy?.();
    const onInputWritten = vi.fn();
    await expect(
      injection.queueMessage("lost input", async (submit) => submit(), { onInputWritten }),
    ).rejects.toThrow("stdin is not writable");
    expect(onInputWritten).not.toHaveBeenCalled();
  });

  it("rejects injected input when authority fails at the write", async () => {
    const { context, injection } = await startInjection("steer-merged");
    await expect(
      injection.queueMessage("revoked input", async () => {
        throw new Error("revoked");
      }),
    ).rejects.toThrow("revoked");
    expect(await readFixture(context, "user.received")).toBe(INPUT);
  });

  it("deduplicates native user questions across hook and permission callbacks", async () => {
    const requestUserInput = vi.fn(async () => ({
      status: "answered" as const,
      answers: { question_1: ["Shared flow"] },
    }));
    const context = await createContext("user-question", { requestUserInput });
    const detail = await runDetail(context);

    expect(detail.permission).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Which path should Claude take?": "Shared flow" } },
    });
    expect(requestUserInput).toHaveBeenCalledOnce();
    expect(context.requestToolPermission).not.toHaveBeenCalled();
  });

  it("cancels native permissions without blocking the protocol reader", async () => {
    let cancelled = false;
    const context = await createContext("cancel-permission", {
      requestToolPermission: permission(async ({ toolInput, abortSignal }) => {
        if (toolInput.file_path === "cancel.txt") {
          await new Promise<void>((resolve) => {
            if (abortSignal?.aborted) {
              resolve();
            } else {
              abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            }
          });
          cancelled = true;
        }
        return denied();
      }),
    });

    const detail = await runDetail(context);

    expect(cancelled).toBe(true);
    expect(detail.cancelledDecision).toMatchObject({ behavior: "deny" });
  });

  it("fences background permission decisions after the next turn starts", async () => {
    const approval = createDeferred<CliBackendToolPermissionResult>();
    const context = await createContext("background-bash-late-approval", {
      requestToolPermission: permission(async ({ toolCallId }) =>
        toolCallId === "late-tool" ? approval.promise : denied(),
      ),
    });
    context.env.CLAUDE_FIXTURE_REPLAY_RECEIPTS = "0";
    await releaseFixture(context, "background");
    await collect(context);
    const records: Record<string, unknown>[] = [];
    for await (const record of executeClaudeCli(
      withClaudeCliTestDeadline({
        ...context,
        prompt: "next admitted turn",
        useResume: true,
      }),
    )) {
      records.push(record);
      if (record.subtype === "fixture_second_turn") {
        approval.resolve({ behavior: "allow", updatedInput: { command: "echo late" } });
      }
    }

    expect(resultDetail(records).lateDecision).toMatchObject({
      behavior: "deny",
      message: "The OpenClaw run is no longer active.",
    });
  });

  it("frames large records across UTF-8 byte boundaries", async () => {
    const records = await collect(await createContext("large-split-record"));
    expect(records).toContainEqual({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "🦞" + "x".repeat(300_000) + "🦞" }],
      },
    });
    expect(resultDetail(records).turn).toBe(1);
  });

  it("keeps the turn when one tool result echoes a large image batch", async () => {
    const records = await collect(await createContext("large-image-tool-result"));
    const echo = records.find((record) => record.type === "user");
    expect(JSON.stringify(echo).length).toBeGreaterThan(12_000_000);
    expect(records.at(-1)).toMatchObject({ type: "result", result: "inspected" });
  });

  it.each([
    {
      scenario: "background-bash-queued-error",
      expected: { is_error: true, errors: ["fixture background turn failed"] },
    },
    {
      scenario: "background-bash-queued-raw-result",
      expected: { result: expect.stringContaining('<invoke name="Read">') },
    },
  ])("ends $scenario even with listed native background work", async ({ scenario, expected }) => {
    const context = await createContext(scenario);
    let previousPid: number | undefined;
    for (const useResume of [false, true]) {
      const records = await collect(context, { useResume });
      expect(records.at(-1)).toMatchObject({ type: "result", ...expected });
      expect(records.at(-1)).not.toHaveProperty("openclaw_interim_result");
      const pid = Number(await readFixture(context, "fixture.pid"));
      expectRetired(context, pid);
      expect(pid).not.toBe(previousPid);
      previousPid = pid;
    }
  });
});
