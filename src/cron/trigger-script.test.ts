import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import { runCodeModeScriptHeadless, type CodeModeHeadlessResult } from "../agents/code-mode.js";
import { createAgentPluginRuntimeRefresh } from "../agents/plugin-runtime-refresh.js";
import { clearToolSearchCatalog } from "../agents/tool-search.js";
import { jsonResult, type AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createScheduledGatewayRunner } from "../gateway/scheduled-run-gateway-context.js";
import {
  type DiagnosticEventPayload,
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import {
  captureCronNoticeTrace,
  registerDiagnosticTracePropagationBridge,
  runWithCronAttemptTrace,
} from "../infra/diagnostic-trace-propagation.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";

type EvaluatorDeps = Parameters<typeof createCronScriptRuntime>[0];
type HeadlessParams = Parameters<NonNullable<EvaluatorDeps["runHeadless"]>>[0];

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function completed(value: unknown, output: unknown[] = []): CodeModeHeadlessResult {
  return { status: "completed", value, output, toolCallCount: 0 };
}

function createPreparedRuntime(config: OpenClawConfig, tools?: AnyAgentTool[]) {
  const context = { config, agentId: "main", sessionKey: "cron:test:trigger" };
  const tool = wrapToolWithBeforeToolCallHook(makeTool("probe", vi.fn()), context);
  return { createTools: async () => tools ?? [tool], context, scheduledToolPolicy: undefined };
}

function makeTool(name: string, execute: AnyAgentTool["execute"]): AnyAgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute,
  };
}

function createEvaluator(
  result: CodeModeHeadlessResult | NonNullable<EvaluatorDeps["runHeadless"]> = completed({
    fire: false,
  }),
  deps: Partial<Omit<EvaluatorDeps, "runHeadless">> = {},
) {
  const config = deps.config ?? {};
  const runHeadless = vi.fn(async (params: HeadlessParams) =>
    typeof result === "function" ? result(params) : result,
  );
  const prepareRuntime = vi.fn<NonNullable<EvaluatorDeps["prepareRuntime"]>>(
    deps.prepareRuntime ?? (async () => createPreparedRuntime(config)),
  );
  const runtime = createCronScriptRuntime({ ...deps, config, runHeadless, prepareRuntime });
  type Input = Partial<Parameters<typeof runtime.evaluateTrigger>[0]>;
  return {
    evaluate: (input: Input = {}) => runtime.evaluateTrigger({ ...INPUT, ...input }),
    executePayload: (input: Input = {}) => runtime.executePayload({ ...INPUT, ...input }),
    prepareRuntime,
    runHeadless,
  };
}

const INPUT = { jobId: "probe", script: "return result", state: null };
const INTERNAL_ERROR = expect.objectContaining({ kind: "error", code: "internal_error" });

it("returns a nested cron tool result as trigger state", async () => {
  const details = {
    rows: Array.from({ length: 40 }, (_, snapshotRow) => ({ snapshotRow, state: "ready" })),
  };
  const probe = makeTool("snapshot_probe", async () => jsonResult(details));
  const { evaluate } = createEvaluator(runCodeModeScriptHeadless, {
    prepareRuntime: async ({ runtimeConfig }) => createPreparedRuntime(runtimeConfig, [probe]),
  });
  await expect(
    evaluate({ script: "return { fire: true, state: await snapshot_probe({}) };" }),
  ).resolves.toMatchObject({ kind: "evaluated", fire: true, state: details });
});

function execEvaluator(host: "auto" | "node" | "gateway", node?: string) {
  return createCronScriptRuntime({
    config: {
      agents: { defaults: { workspace: tempDirs.make("openclaw-cron-exec-") } },
      tools: { exec: { host, node, security: "full", ask: "off" } },
    },
  }).evaluateTrigger;
}

it("uses the scheduled tool catalog when the turn that queued a trigger has ended", async () => {
  const schedule = createScheduledGatewayRunner();
  const turn = createAgentPluginRuntimeRefresh();
  const evaluate = execEvaluator("gateway");
  const pending = turn.run(() =>
    schedule(async () => {
      await Promise.resolve();
      return evaluate({
        ...INPUT,
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        toolsAllow: ["exec"],
        script:
          'const check = await exec({ command: "printf ready" }); return { fire: false, state: check.aggregated };',
      });
    }),
  );
  turn.close();
  await expect(pending).resolves.toEqual({ kind: "evaluated", fire: false, state: "ready" });
});

function triggerNamespace(entries: Array<[string, unknown]>) {
  return [
    {
      id: "cron:trigger",
      globalName: "trigger",
      scope: {
        kind: "object",
        entries: entries.map(([name, value]) => [name, { kind: "value", value }]),
      },
    },
  ];
}

it("cancels the real headless worker and bridge when its evaluation catalog closes", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const config: OpenClawConfig = {};
  let context: HeadlessParams["ctx"] | undefined;
  let aborts = 0;
  const prepared = createPreparedRuntime(config);
  const gate = {
    ...(await prepared.createTools())[0],
    ...makeTool("gate", async (_id, _args, signal) => {
      signal?.addEventListener("abort", () => aborts++, { once: true });
      entered.resolve();
      await release.promise;
      return jsonResult(true);
    }),
  };
  const { evaluate } = createEvaluator(
    (params) => {
      context = params.ctx;
      return runCodeModeScriptHeadless(params);
    },
    { config, prepareRuntime: async () => ({ ...prepared, createTools: async () => [gate] }) },
  );
  const evaluation = evaluate({
    script: 'await gate({}); text("STALE AFTER CLOSE"); return { fire: true };',
  });
  try {
    await entered.promise;
    if (!context) {
      throw new Error("Expected the real headless context");
    }
    expect(context.abortSignal?.aborted).toBe(false);
    clearToolSearchCatalog(context);
    expect(aborts).toBe(1);
    await expect(evaluation).resolves.toMatchObject({ kind: "error", code: "aborted" });
    expect(context.catalogRef?.onDispose).toBeUndefined();
    release.resolve();
    await expect(evaluate({ script: "return { fire: false };" })).resolves.toMatchObject({
      kind: "evaluated",
      fire: false,
    });
    expect(context.catalogRef?.onDispose?.size ?? 0).toBe(0);
  } finally {
    release.resolve();
    await evaluation;
  }
});

it("does not scaffold an implicit ACP workspace during trigger execution (#92015)", async () => {
  const parentRepo = tempDirs.make("openclaw-cron-acp-workspace-");
  expect(spawnSync("git", ["init", "-q"], { cwd: parentRepo }).status).toBe(0);
  const workspaceDir = path.join(parentRepo, ".openclaw", "workspace");
  const config: OpenClawConfig = {
    agents: {
      defaults: { workspace: workspaceDir },
      entries: { codex: { runtime: { type: "acp", acp: { agent: "codex", cwd: parentRepo } } } },
    },
    plugins: { enabled: false },
  };
  const runtime = createCronScriptRuntime({
    config,
    runHeadless: async () => completed({ fire: false }),
  });
  await runtime.evaluateTrigger({
    ...INPUT,
    agentId: "codex",
    script: "return { fire: false }",
    toolsAllow: [],
  });
  expect(fs.existsSync(path.join(workspaceDir, "AGENTS.md"))).toBe(false);
  expect(fs.existsSync(path.join(workspaceDir, ".git"))).toBe(false);
  expect(spawnSync("git", ["add", "-A"], { cwd: parentRepo }).status).toBe(0);
});

it.each([
  { host: "auto", expected: { kind: "evaluated", fire: false } },
  {
    host: "node",
    expected: {
      kind: "error",
      code: "internal_error",
      error: expect.stringContaining(
        "exec host not allowed (requested gateway; configured host is node",
      ),
    },
  },
] as const)(
  "honors current host $host for a canonically captured pinned exec cap",
  async ({ host, expected }) => {
    const evaluate = execEvaluator(host, "configured-node-must-not-run");
    const input = {
      ...INPUT,
      toolsAllow: ["exec", "process"],
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      execTarget: { version: 1, host: "gateway" },
    } satisfies Parameters<typeof evaluate>[0];

    await expect(
      evaluate({
        ...input,
        script:
          'await exec({ command: "printf openclaw-canonical-ok", host: "node", node: "remote" }); return { fire: false };',
      }),
    ).resolves.toEqual({
      kind: "error",
      code: "internal_error",
      error: expect.stringContaining(
        "exec is pinned to host=gateway; the requested host or node is not allowed for this job.",
      ),
    });
    await expect(
      evaluate({
        ...input,
        script: 'await exec({ command: "printf openclaw-canonical-ok" }); return { fire: false };',
      }),
    ).resolves.toEqual(expected);
  },
);

it("keeps an uncanonicalized alias-name cap fail-closed for exec", async () => {
  const evaluate = execEvaluator("gateway");

  const result = await evaluate({
    ...INPUT,
    script: 'await exec({ command: "printf must-not-run" }); return { fire: false };',
    toolsAllow: ["gateway_exec"],
    scheduledToolPolicy: { version: 1, mode: "trusted" },
  });

  expect(result).toEqual({
    kind: "error",
    code: "invalid_input",
    error:
      "Trigger cannot use exec: payload.toolsAllow does not grant it. Add exec to payload.toolsAllow or remove the call.",
  });
});

it("names the job grant when an empty toolsAllow leaves out exec", async () => {
  const evaluate = execEvaluator("gateway");
  const script = 'await exec({ command: "printf must-not-run" }); return { fire: false };';

  await expect(evaluate({ ...INPUT, script, toolsAllow: [] })).resolves.toEqual({
    kind: "error",
    code: "invalid_input",
    error:
      "Trigger cannot use exec: payload.toolsAllow is empty. Add exec to payload.toolsAllow or remove the call.",
  });
  await expect(
    evaluate({
      ...INPUT,
      script: "await not_a_tool({}); return { fire: false };",
      toolsAllow: [],
    }),
  ).resolves.toMatchObject({
    kind: "error",
    code: "internal_error",
    error: expect.stringContaining("not_a_tool is not defined"),
  });
});

it.each(["root", "parent", "off"])("keeps trigger exec under its tool span: %s", async (mode) => {
  const events: DiagnosticEventPayload[] = [];
  onTestFinished(onInternalDiagnosticEvent((event) => events.push(event)));
  if (mode !== "off") {
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        prepareEvent: () => undefined,
        resolveTraceContext: () => undefined,
      }),
    );
  }
  const parent = mode === "parent" ? createDiagnosticTraceContext() : undefined;
  const result = await runWithDiagnosticTraceContext(parent, () =>
    execEvaluator("gateway")({
      ...INPUT,
      toolsAllow: ["exec"],
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      script: 'return { fire: (await exec({ command: "printf ready" })).exitCode === 0 };',
    }),
  );
  expect(result).toEqual({ kind: "evaluated", fire: true });
  await waitForDiagnosticEventsDrained();
  const starts = events.filter((event) => event.type === "tool.execution.started");
  const completions = events.filter((event) => event.type === "exec.process.completed");
  expect(starts).toHaveLength(1);
  const trace = starts[0]?.trace;
  if (mode === "off") {
    expect(trace).toBeUndefined();
  } else {
    expect(trace?.spanId).toBeTruthy();
    expect(trace?.parentSpanId).toBe(parent?.spanId);
    if (parent) {
      expect(trace?.traceId).toBe(parent.traceId);
    }
  }
  expect(completions.map((event) => event.trace)).toEqual([trace]);
});

it("parents the failure notice to the trigger attempt, not a successful cleanup exec", async () => {
  const events: DiagnosticEventPayload[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event) => events.push(event), {
      include: ["tool.execution.completed"],
    }),
  );
  const record = vi.fn<(trace: ReturnType<typeof createDiagnosticTraceContext>) => void>();
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      prepareEvent: () => {},
      recordCronFailure: record,
      resolveTraceContext: (trace) => trace,
    }),
  );
  const startedAt = Date.now();
  const notice = await runWithCronAttemptTrace(INPUT.jobId, startedAt, async () => {
    const result = await execEvaluator("gateway")({
      ...INPUT,
      toolsAllow: ["exec"],
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      script:
        'try { JSON.parse((await exec({ command: "printf malformed" })).aggregated); } finally { await exec({ command: "printf cleaned" }); } return { fire: false };',
    });
    expect(result).toMatchObject(INTERNAL_ERROR);
    await waitForDiagnosticEventsDrained();
    expect(events).toHaveLength(2);
    return captureCronNoticeTrace(INPUT.jobId, { startedAt, endedAt: Date.now(), kind: "run" })(
      getActiveDiagnosticTraceContext,
    );
  });
  expect(record).toHaveBeenCalledOnce();
  const parent = record.mock.calls[0]![0];
  expect(notice).toMatchObject({ traceId: parent.traceId, parentSpanId: parent.spanId });
});

it("projects typed exec details into trigger scripts without content wrappers", async () => {
  const evaluate = execEvaluator("gateway");

  await expect(
    evaluate({
      ...INPUT,
      toolsAllow: ["exec"],
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      script: `
        const result = await exec({ command: "printf watcher-ready" });
        return {
          fire:
            result.status === "completed" &&
            result.exitCode === 0 &&
            result.aggregated === "watcher-ready" &&
            result.content === undefined,
        };
      `,
    }),
  ).resolves.toEqual({ kind: "evaluated", fire: true });
});

it.skipIf(process.platform === "win32")(
  "waits for a slow trigger command instead of handing back a running process",
  async () => {
    await expect(
      execEvaluator("gateway")({
        ...INPUT,
        toolsAllow: ["exec", "process"],
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        script: `
          const result = await exec({ command: "sleep 0.5; printf '[]'", yieldMs: 10 });
          if (result.status !== "completed" || result.exitCode !== 0) {
            throw new Error("GitHub search failed: " + JSON.stringify(result).slice(0, 200));
          }
          return { fire: false, state: JSON.parse(result.aggregated) };
        `,
      }),
    ).resolves.toEqual({ kind: "evaluated", fire: false, state: [] });
  },
);

async function readChildPid(pidFile: string): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim() : "";
    if (text) {
      return Number(text);
    }
    await delay(20);
  }
  throw new Error("the background child never recorded its pid");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function execPayload() {
  return createCronScriptRuntime({
    config: {
      agents: { defaults: { workspace: tempDirs.make("openclaw-cron-exec-") } },
      tools: { exec: { host: "gateway", security: "full", ask: "off" } },
    },
  }).executePayload;
}

it.skipIf(process.platform === "win32").each([
  {
    name: "after the script ends",
    after:
      "return { state: { fast: ms < 1500, status: r.status ?? null, sessionId: r.sessionId ?? null, pid: r.pid ?? null } };",
    code: undefined,
  },
  {
    name: "after a script timeout",
    after: 'await exec({ host: "gateway", command: "sleep 30" });',
    code: "timeout",
  },
] as const)(
  "returns an explicit background exec at once and keeps it running $name (#210803)",
  async ({ after, code }) => {
    const pidFile = path.join(tempDirs.make("openclaw-cron-bg-"), "child.pid");
    const command = `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 30`;
    let pid: number | undefined;
    try {
      const result = await execPayload()({
        ...INPUT,
        toolsAllow: ["exec", "process"],
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        timeoutSeconds: 4,
        script: `
          const t0 = Date.now();
          const r = await exec({ host: "gateway", command: ${JSON.stringify(command)},
                                 background: true, timeoutSeconds: 0, yieldMs: 1000 });
          const ms = Date.now() - t0;
          ${after}
        `,
      });
      pid = await readChildPid(pidFile);
      expect(result).toMatchObject(
        code
          ? { kind: "error", code }
          : {
              kind: "completed",
              state: { fast: true, status: "running", sessionId: expect.any(String), pid },
            },
      );
      expect(isAlive(pid)).toBe(true);
    } finally {
      if (pid !== undefined && isAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps an explicit background exec in the foreground when the script has no process tool",
  async () => {
    await expect(
      execPayload()({
        ...INPUT,
        toolsAllow: ["exec"],
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        script: `
          const r = await exec({ command: "sleep 0.3; printf fg-done", background: true, yieldMs: 10 });
          return { state: { status: r.status, out: r.aggregated, warning: r.warningText ?? null } };
        `,
      }),
    ).resolves.toMatchObject({
      kind: "completed",
      state: {
        status: "completed",
        out: "fg-done",
        warning: expect.stringContaining(
          "Warning: continuation options are unavailable; running synchronously.",
        ),
      },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "gives a trigger only the command's output when the command leaves a process running",
  async () => {
    const command = `printf '{"ok":true}\\n'; (sleep 5 >/dev/null 2>&1 &)`;

    await expect(
      execEvaluator("gateway")({
        ...INPUT,
        toolsAllow: ["exec", "process"],
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        script: `
          const result = await exec({ command: ${JSON.stringify(command)} });
          // Where the host hands a survivor off, the script can still stop it.
          const left = / as session ([^\\s,.]+)/.exec(result.warningText ?? "");
          if (left) {
            await process({ action: "kill", sessionId: left[1] });
          }
          return { fire: false, state: JSON.parse(result.aggregated) };
        `,
      }),
    ).resolves.toEqual({ kind: "evaluated", fire: false, state: { ok: true } });
  },
);

it.each([
  [
    "prefers the return value",
    completed({ fire: true, message: "changed", state: { revision: 2 } }, [
      { type: "json", value: { fire: false, state: { revision: 1 } } },
    ]),
    { kind: "evaluated", fire: true, message: "changed", state: { revision: 2 } },
  ],
  [
    "falls back to the last JSON entry",
    completed({ ignored: true }, [
      { type: "json", value: { fire: false, state: { old: true } } },
      { type: "text", text: "ignored" },
      { type: "json", value: { fire: true, state: { current: true } } },
    ]),
    { kind: "evaluated", fire: true, state: { current: true } },
  ],
  ["rejects a nonboolean fire", completed({ fire: "yes" }), INTERNAL_ERROR],
  ["rejects a nonstring message", completed({ fire: true, message: 42 }), INTERNAL_ERROR],
  [
    "rejects oversized state",
    completed({ fire: false, state: { value: "x".repeat(16 * 1024) } }),
    {
      kind: "error",
      code: "output_limit_exceeded",
      error: "cron trigger state exceeds the 16KB limit",
    },
  ],
] as const)("%s and injects trigger state", async (_name, result, expected) => {
  const { evaluate, runHeadless } = createEvaluator(result);
  await expect(evaluate({ state: { revision: 1 } })).resolves.toEqual(expected);
  expect(runHeadless).toHaveBeenCalledOnce();
  expect(runHeadless).toHaveBeenCalledWith(
    expect.objectContaining({
      extraNamespaces: triggerNamespace([["state", { revision: 1 }]]),
    }),
  );
});

it("starts cold after cancellation without waiting for the old preparation to settle", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const controller = new AbortController();
  let first = true;
  const { evaluate } = createEvaluator(undefined, {
    prepareRuntime: async (params) => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
        params.signal?.throwIfAborted();
      }
      return createPreparedRuntime(params.runtimeConfig);
    },
  });
  const cancelled = evaluate({ abortSignal: controller.signal });
  let next: ReturnType<typeof evaluate> | undefined;
  try {
    await entered.promise;
    controller.abort();
    await expect(cancelled).resolves.toMatchObject({ kind: "error", code: "aborted" });
    next = evaluate();
    release.resolve();
    await expect(next).resolves.toMatchObject({ kind: "evaluated", fire: false });
  } finally {
    controller.abort();
    release.resolve();
    await Promise.allSettled([cancelled, ...(next ? [next] : [])]);
  }
});

it("reuses a preparation that outlives its first evaluation's deadline", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const release = createDeferred();
  let first = true;
  const { evaluate, prepareRuntime } = createEvaluator(undefined, {
    prepareRuntime: async (params) => {
      if (first) {
        first = false;
        await release.promise;
        params.signal?.throwIfAborted();
      }
      return createPreparedRuntime(params.runtimeConfig);
    },
  });
  try {
    const timedOut = evaluate();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(timedOut).resolves.toMatchObject({ kind: "error", code: "timeout" });

    release.resolve();
    await expect(evaluate()).resolves.toMatchObject({ kind: "evaluated", fire: false });
    expect(prepareRuntime).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
});

it("keeps preparation past the trigger deadline and evicts it at its own limit", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const signals: AbortSignal[] = [];
  const release = createDeferred();
  const dispose = vi.fn();
  const { evaluate, prepareRuntime } = createEvaluator(undefined, {
    prepareRuntime: async (params) => {
      if (params.signal) {
        signals.push(params.signal);
      }
      if (signals.length === 1) {
        await release.promise;
        return { ...createPreparedRuntime(params.runtimeConfig), [Symbol.dispose]: dispose };
      }
      return createPreparedRuntime(params.runtimeConfig);
    },
  });
  try {
    const timedOut = evaluate();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(timedOut).resolves.toMatchObject({ kind: "error", code: "timeout" });
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(signals[0]?.aborted).toBe(true);
    await expect(evaluate()).resolves.toMatchObject({ kind: "evaluated", fire: false });
    expect(prepareRuntime).toHaveBeenCalledTimes(2);
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
});

it("keeps shared preparation when a later waiter is cancelled", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const release = createDeferred();
  const controller = new AbortController();
  let first = true;
  const { evaluate, prepareRuntime } = createEvaluator(undefined, {
    prepareRuntime: async (params) => {
      if (first) {
        first = false;
        await release.promise;
        params.signal?.throwIfAborted();
      }
      return createPreparedRuntime(params.runtimeConfig);
    },
  });
  try {
    const timedOut = evaluate();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(timedOut).resolves.toMatchObject({ kind: "error", code: "timeout" });

    const cancelled = evaluate({ abortSignal: controller.signal });
    controller.abort();
    await expect(cancelled).resolves.toMatchObject({ kind: "error", code: "aborted" });

    release.resolve();
    await expect(evaluate()).resolves.toMatchObject({ kind: "evaluated", fire: false });
    expect(prepareRuntime).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
});

it("lets a script payload prepare for its whole budget", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const { executePayload } = createEvaluator(completed({}), {
    prepareRuntime: async (params) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 150_000);
      });
      params.signal?.throwIfAborted();
      return createPreparedRuntime(params.runtimeConfig);
    },
  });
  try {
    const result = executePayload({ timeoutSeconds: 300 });
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(result).resolves.toMatchObject({ kind: "completed" });
  } finally {
    vi.useRealTimers();
  }
});

it("forwards scheduled provenance and invalidates cached authority when it changes", async () => {
  const { evaluate, prepareRuntime } = createEvaluator();

  const policies = (
    [
      ["a", "alpha"],
      ["b", "beta"],
    ] as const
  ).map(([suffix, ownerAccountId]) => ({
    version: 1 as const,
    mode: "account" as const,
    ownerSessionKey: `agent:main:discord:group:${suffix}`,
    ownerAccountId,
  }));
  for (const scheduledToolPolicy of policies) {
    await evaluate({ toolsAllow: ["write"], scheduledToolPolicy });
  }

  expect(prepareRuntime.mock.calls.map(([params]) => params.scheduledToolPolicy)).toEqual(policies);
});

it.each(["policy change", "capacity eviction"] as const)(
  "retains an active runtime through %s and disposes it after its last evaluation",
  async (retirement) => {
    const entered = createDeferred();
    const release = createDeferred();
    const disposed: number[] = [];
    let generation = 0;
    const prepareRuntime: NonNullable<EvaluatorDeps["prepareRuntime"]> = async ({
      runtimeConfig,
    }) => {
      const current = ++generation;
      return {
        ...createPreparedRuntime(runtimeConfig, []),
        [Symbol.dispose]: () => disposed.push(current),
      };
    };
    let first = true;
    const { evaluate, prepareRuntime: prepare } = createEvaluator(
      async () => {
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return completed({ fire: false });
      },
      { prepareRuntime },
    );
    const active = evaluate();
    try {
      await entered.promise;
      if (retirement === "policy change") {
        await evaluate({ toolsAllow: [] });
        await evaluate({ toolsAllow: [] });
        expect(prepare).toHaveBeenCalledTimes(2);
      } else {
        for (let index = 0; index < 128; index++) {
          await evaluate({ jobId: `cache-${index}` });
        }
      }
      expect(disposed).toEqual([]);
      release.resolve();
      await expect(active).resolves.toMatchObject({ kind: "evaluated", fire: false });
      expect(disposed).toEqual([1]);
    } finally {
      release.resolve();
      await active;
    }
  },
);

it.each(["preparation", "headless"] as const)("survives a clock jump during %s", async (phase) => {
  const now = Date.now();
  let jump = 0;
  const wallClock = vi.spyOn(Date, "now").mockImplementation(() => now + jump);
  try {
    const shiftClock = makeTool(
      "shift_clock",
      vi.fn(async () => {
        jump = 60_000;
        return jsonResult({ shifted: true });
      }),
    );
    const observeClock = makeTool(
      "observe_clock",
      vi.fn(async () => jsonResult({ observed: true })),
    );
    const { evaluate, runHeadless } = createEvaluator(
      async (params) =>
        phase === "headless" ? runCodeModeScriptHeadless(params) : completed({ fire: false }),
      {
        prepareRuntime: async ({ runtimeConfig }) => {
          if (phase === "preparation") {
            jump = 60_000;
            await Promise.resolve();
          }
          return createPreparedRuntime(runtimeConfig, [shiftClock, observeClock]);
        },
      },
    );
    await expect(
      evaluate({
        script:
          "await Promise.all([shift_clock({}), observe_clock({})]); await observe_clock({}); return { fire: true };",
      }),
    ).resolves.toMatchObject({ kind: "evaluated", fire: phase === "headless" });
    expect(runHeadless).toHaveBeenCalledOnce();
    if (phase === "preparation") {
      const delegatedBudgetMs = runHeadless.mock.calls[0]?.[0]?.wallClockMs;
      expect(Number.isSafeInteger(delegatedBudgetMs)).toBe(true);
      expect(delegatedBudgetMs).toBeGreaterThan(15_000);
      expect(delegatedBudgetMs).toBeLessThanOrEqual(30_000);
    } else {
      expect(shiftClock.execute).toHaveBeenCalledOnce();
      expect(observeClock.execute).toHaveBeenCalledTimes(2);
    }
  } finally {
    wallClock.mockRestore();
  }
});

it("uses payload-grade capped budgets and exposes frozen trigger state", async () => {
  const { executePayload, runHeadless } = createEvaluator(
    completed({
      notify: "queue changed",
      checks: [{ id: "replies", requestRepair: "Reader stopped" }],
      wake: "now",
      state: { revision: 2, dropped: undefined, nonFinite: Number.NaN },
      nextCheck: "5m",
    }),
  );

  await expect(
    executePayload({
      state: { revision: 1 },
      streamBatch: "line one\nline two",
      timeoutSeconds: 10_000,
      toolBudget: 10_000,
    }),
  ).resolves.toEqual({
    kind: "completed",
    sessionKey: "cron:test:trigger",
    notify: "queue changed",
    checks: [{ id: "replies", requestRepair: "Reader stopped" }],
    wake: "now",
    stateChanged: true,
    state: { revision: 2, nonFinite: null },
    nextCheck: { delayMs: 300_000 },
  });
  expect(runHeadless).toHaveBeenCalledWith(
    expect.objectContaining({
      maxToolCalls: 200,
      extraNamespaces: triggerNamespace([
        ["state", { revision: 1 }],
        ["streamBatch", "line one\nline two"],
      ]),
    }),
  );
  const headlessParams = runHeadless.mock.calls[0]?.[0];
  expect(headlessParams?.wallClockMs).toBeGreaterThanOrEqual(899_000);
  expect(headlessParams?.wallClockMs).toBeLessThanOrEqual(900_000);
});

it.each([
  [{ checks: [{ id: "reader", verified: true, requestRepair: "Broken" }] }, "checks require"],
  ["Time to stretch", "must return an object"],
  [undefined, "must return an object"],
  [{ notify: 42 }, "notify must be a string"],
  [{ result: { outcome: "needs_attention" } }, "valid automation result"],
  [{ wake: "later" }, 'wake must be "now" or "next-heartbeat"'],
  [{ nextCheck: "tomorrowish" }, "nextCheck must be a positive duration"],
  [{ state: "x".repeat(17 * 1024) }, "state exceeds the 16KB limit"],
] as const)("rejects an invalid result %#", async (value, error) => {
  const runtime = createEvaluator(completed(value));

  await expect(runtime.executePayload()).resolves.toMatchObject({
    kind: "error",
    error: expect.stringContaining(error),
  });
});
