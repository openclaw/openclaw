import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  resolveRuntimeWorkerArgv,
  runCommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import { createAutoReviewTool } from "./tool.js";

// mock-isolation: Exercise tool admission without starting host child processes.
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  resolveRuntimeWorkerArgv: (
    await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()
  ).resolveRuntimeWorkerArgv,
  runCommandWithTimeout: vi.fn(),
}));
type CommandOptions = Exclude<Parameters<typeof runCommandWithTimeout>[1], number>;
type Tool = NonNullable<ReturnType<typeof createAutoReviewTool>>;
const command = vi.mocked(runCommandWithTimeout);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const admitted = vi.fn<(selection: { model: string | null; explicit: boolean }) => void>();
const params = { mode: "local" as const };
const prompt = "Review the frozen shipping change.";
const report = { findings: [{ title: "[P2] Finding" }], verdict: "request_changes" };
const reportDetails = (model: string) => ({ report, status: { effective_models: [model] } });
const toolPolicy = (provider: string, allow: string[] = [], alsoAllow: string[] = []) => {
  const grants = { allow, alsoAllow };
  return { ...grants, byProvider: { [provider]: grants }, sandbox: { tools: grants } };
};
const rootTools = toolPolicy("FIXTURE", ["exec"], ["process"]);
const callerTools = {
  ...toolPolicy("Fixture/Preferred", ["write"], ["autoreview"]),
  codeMode: { enabled: true },
};
function scope(signal: AbortSignal, model = "fixture/preferred") {
  return { model, agentId: "caller", signal, assertCurrent: signal.throwIfAborted.bind(signal) };
}
const baseRequest = {
  protocol: "autoreview-exec-v1",
  run_id: "fixture-run",
  pass: 1,
  passes: 1,
  prompt,
  prompt_bytes: Buffer.byteLength(prompt),
  prompt_sha256: createHash("sha256").update(prompt).digest("hex"),
  model: "fixture/preferred",
  thinking: null,
  max_result_bytes: 2_000_000,
  admitted_model: true,
};
let request: typeof baseRequest & Record<string, unknown>;
let next: Record<string, unknown>;
let result: ReturnType<typeof commandResult>;
let helperFailure: string;
let submissionFailure: "exit" | "throw" | undefined;
let captureStall: boolean;
let helperKillError: Error | undefined;
let helperHang: boolean;
type Response = { pass: number; status: string; output: string | null; model: string | null };
let response: Response | undefined;
let cwd: string | undefined;
let helperArgv: readonly string[] | undefined;
let guestKind: "python" | "native" | "invalid";
let guestCommands: string[][];
let context: OpenClawPluginToolContext<2>;
function json(data: unknown, code = 0, stderr = "") {
  return { code, stdout: JSON.stringify(data), stderr };
}
const abortError = new DOMException("Cancelled", "AbortError");
function rejectOnAbort(signal: AbortSignal | undefined, error: Error = abortError) {
  return new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(error), { once: true });
  });
}
function execute(input: Parameters<Tool["execute"]>[1] = params, signal?: AbortSignal) {
  return createAutoReviewTool(context)!.execute("review", input, signal);
}
beforeEach(() => {
  request = { ...baseRequest };
  next = {};
  result = commandResult({ stdout: "complete", cleanup: "normal" });
  helperFailure = "";
  submissionFailure = undefined;
  captureStall = false;
  helperKillError = undefined;
  helperHang = false;
  response = undefined;
  cwd = undefined;
  helperArgv = undefined;
  guestKind = "python";
  guestCommands = [];
  admitted.mockClear();
  command.mockReset().mockImplementation(async (_argv, options) => {
    assert(typeof options !== "number");
    cwd = options.cwd;
    expect(await fs.readdir(cwd!)).toEqual([]);
    return result;
  });
  const helper = Promise.withResolvers<ReturnType<typeof json>>();
  context = {
    assertInvocationCurrent() {},
    assertCompleteResult() {},
    runtimeConfig: { tools: rootTools, agents: { entries: { caller: { tools: callerTools } } } },
    modelExecution: {
      cliEntryPath: "/host/openclaw/openclaw.mjs",
      async run(selection, action, signal) {
        admitted(selection);
        return action(scope(signal!, selection.model ?? "fixture/default"));
      },
    },
    sandbox: {
      workspaceDir: "/guest/current-repo",
      installedSkillRoots: { autoreview: "/protected/autoreview" },
      async run({ argv: commandArgs, input, signal }) {
        let argv = commandArgs;
        if (argv[3] === "autoreview-capture") {
          expect(argv.slice(0, 3)).toEqual([
            "/bin/sh",
            "-c",
            'export TMPDIR="$1" TMP="$1" TEMP="$1"; shift; exec "$@"',
          ]);
          expect(argv.slice(5)).toContain(argv[4]);
          argv = argv.slice(5);
        } else if (argv[0] === "/bin/sh") {
          return { code: guestKind === "invalid" ? 1 : 0, stdout: guestKind, stderr: "" };
        }
        guestCommands.push([...argv]);
        if (argv.includes("--native-handoff") || (argv[1] === "guest" && argv[2] === "run")) {
          helperArgv = argv;
          return Promise.race([
            helperKillError ? rejectOnAbort(signal, helperKillError) : helper.promise,
            rejectOnAbort(signal),
          ]);
        }
        if (argv.includes("--native-submit") || (argv[1] === "guest" && argv[2] === "respond")) {
          response = JSON.parse(input!);
          const done = response?.status === "done";
          if (
            !helperHang &&
            (!done || response?.pass === request.passes) &&
            (!submissionFailure || helperFailure)
          ) {
            const details = helperFailure ? {} : reportDetails(request.model);
            helper.resolve(json({ code: 1, ...details }, done ? 1 : 2, helperFailure));
          }
          if (submissionFailure) {
            await setImmediate();
            if (submissionFailure === "throw") {
              throw new Error("response exchange was removed");
            }
            return { code: 1, stdout: "", stderr: "FileNotFoundError: response exchange" };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (captureStall) {
          return rejectOnAbort(signal);
        }
        return json(
          (
            argv[1] === "guest"
              ? argv[2] === "request" && argv[4] === "1"
              : argv.some((arg) => arg.endsWith("/1.request.json"))
          )
            ? request
            : { ...request, pass: 2, ...next },
        );
      },
    },
  };
});

it("uses the selected native guest for capture, reads and response delivery", async () => {
  guestKind = "native";
  await execute({ mode: "commit", commit: "HEAD", sourceContextFiles: ["policy.md"] });
  expect(guestCommands.map((argv) => argv.slice(0, 3))).toEqual(
    ["run", "request", "respond"].map((subcommand) => [
      "/protected/autoreview/scripts/autoreview",
      "guest",
      subcommand,
    ]),
  );
  const directory = guestCommands[0]![3]!;
  expect(guestCommands[0]!.slice(4)).toEqual([
    "--mode",
    "commit",
    "--commit",
    "HEAD",
    "--source-context-file",
    "policy.md",
  ]);
  expect(guestCommands[1]!.slice(3)).toEqual([directory, "1"]);
  expect(guestCommands[2]!.slice(3)).toEqual([directory, "1"]);
  expect(response?.model).toBe("fixture/preferred");
});

it("reports an incompatible guest before attempting model admission", async () => {
  guestKind = "invalid";
  await expect(execute()).rejects.toThrow("sandbox OS and architecture");
  expect(guestCommands).toEqual([]);
  expect(admitted).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32").each([
  { format: "native", python: false },
  ...(existsSync("/usr/bin/python3")
    ? [
        { format: "native", python: true },
        { format: "python", python: true },
      ]
    : []),
])(
  "selects a receipt-less $format helper with Python installed: $python",
  async ({ format, python }) => {
    const root = tempDirs.make("autoreview-guest-");
    await fs.mkdir(path.join(root, "scripts"));
    const helper = path.join(root, "scripts/autoreview");
    const bytes =
      format === "python" ? "#!/usr/bin/env python3\n" : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    await fs.writeFile(helper, bytes, { mode: 0o755 });
    const sandbox = context.sandbox!;
    const run = vi.spyOn(sandbox, "run").mockImplementationOnce(async ({ argv }) => {
      const [shell, ...selector] = argv.slice(0, 4);
      const interpreter = python ? argv[6]! : path.join(root, "no-python");
      const probe = spawnSync(shell!, [...selector, root, helper, interpreter], {
        encoding: "utf8",
        env: { PATH: "" },
      });
      return { code: probe.status ?? 1, stdout: probe.stdout, stderr: probe.stderr };
    });
    if (format === "python") {
      await execute();
      expect(admitted).toHaveBeenCalledTimes(1);
      return;
    }
    await expect(execute()).rejects.toThrow("missing skill.json");
    expect(run).toHaveBeenCalledTimes(1);
    expect(admitted).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  },
);

it("preserves settings, isolation, and complete output", async () => {
  const output = "x".repeat(100000);
  result.stdout = output;
  request.config_override = { models: { providers: { x: { localService: { command: "/bad" } } } } };
  request.agent_override = { skills: ["private-host-skill"] };
  const text = JSON.stringify(reportDetails("fixture/preferred"));
  expect((await execute()).content).toEqual([{ type: "text", text }]);
  expect(response).toMatchObject({ status: "done", output, model: "fixture/preferred" });
  const overrides = /^(--model|--thinking|--engine-timeout-seconds|--max-review-passes)$/;
  expect(helperArgv?.filter((arg) => overrides.test(arg))).toEqual([]);
  const [launched, options] = command.mock.calls[0]!;
  // The host CLI child keeps the host's runtime launch policy ahead of its entry.
  const launch = resolveRuntimeWorkerArgv(pathToFileURL("/host/openclaw/openclaw.mjs"));
  expect(launched.slice(0, launch.length + 1)).toEqual([process.execPath, ...launch]);
  const argv = [launched[0]!, ...launched.slice(launch.length)];
  expect(argv.slice(0, 10).join(" ")).toBe(
    `${process.execPath} ${launch.at(-1)} agent exec --json --code-mode direct --message-file - --config-override`,
  );
  expect(argv.slice(11)).toEqual(["--cwd", cwd]);
  assert(typeof options !== "number");
  expect(options.baseEnv).toBeUndefined();
  expect(options.input).toBe(prompt);
  expect(options).toMatchObject({ killProcessTree: true, killGraceMs: 5_000 });
  const { tools, agents, ...rest } = JSON.parse(argv[10]!);
  expect(rest).toEqual({});
  expect(tools).toEqual({
    ...toolPolicy("FIXTURE"),
    deny: ["*"],
    toolSearch: false,
    codeMode: { enabled: false },
  });
  const caller = {
    skills: [],
    contextInjection: "never",
    nativeRuntimeConsent: [],
    model: { primary: "fixture/preferred", fallbacks: [] },
    tools: toolPolicy("Fixture/Preferred"),
  };
  expect(agents).toEqual({ defaults: { systemAgent: { agentId: "caller" } }, entries: { caller } });
  await expect(fs.stat(path.dirname(cwd!))).rejects.toMatchObject({ code: "ENOENT" });
});

const substituted = "substituted prepared pass";
const invalidArguments = "Invalid Auto Review arguments";
it.each([
  [{ passes: 2 }, { model: "other" }, {}, substituted, 1],
  [{ passes: 2 }, { passes: 3 }, {}, substituted, 1],
  [{ admitted_model: undefined }, {}, {}, "update the Auto Review skill", 0],
  [{ model: "other" }, {}, { model: "preferred" }, substituted, 0],
  [{ thinking: "--container=sandbox" }, {}, {}, substituted, 0],
  [{ thinking: "--profile" }, {}, { thinking: "--profile" }, substituted, 0],
  [{}, {}, { passes: 0 }, invalidArguments, 0],
  [{}, {}, { timeoutSeconds: 0 }, invalidArguments, 0],
  [{}, {}, { openclawBin: "/untrusted" }, invalidArguments, 0],
] as const)("rejects preparation %j / %j / %j", async (change, following, input, error, calls) => {
  Object.assign(request, change);
  next = following;
  await expect(execute({ ...params, ...input })).rejects.toThrow(error);
  expect(command).toHaveBeenCalledTimes(calls);
});
it.each([
  [{ code: 1, termination: "exit" }, "exit 1, exit, cleanup normal"],
  [{ code: null, termination: "timeout", killed: true }, "exit none, timeout"],
] as const)("redacts and bounds CLI failure %j", async (change, diagnostic) => {
  Object.assign(result, change);
  result.stderr = `${"x".repeat(5000)}\nAuthorization: Bearer unrelated-fake-secret-token`;
  const failure = await execute().catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected reviewer failure");
  expect(failure.message).toContain(`(${diagnostic}`);
  expect(failure.message).toContain(
    change.termination === "timeout" ? "Reviewer process timed out" : "Reviewer command failed",
  );
  expect(failure.message).not.toContain("unrelated-fake-secret-token");
  expect(failure.message.length).toBeLessThan(4300);
  expect(response).toMatchObject({ status: "failed", output: null, model: null });
});
it("preserves helper diagnostics without a report", async () => {
  helperFailure = "source changed; rerun autoreview against the updated tree";
  await expect(execute()).rejects.toThrow(helperFailure);
});
it.each(["exit", "throw"] as const)(
  "preserves the helper failure when late submission fails by %s",
  async (failure) => {
    helperFailure = "OpenClaw execution result timed out";
    submissionFailure = failure;
    await expect(execute()).rejects.toThrow(helperFailure);
  },
);
it("preserves submission failure while the helper is still running", async () => {
  submissionFailure = "throw";
  await expect(execute()).rejects.toThrow("response exchange was removed");
});
it("preserves the reviewer timeout when failed-response delivery also fails", async () => {
  request.engine_timeout_seconds = 4;
  result.code = null;
  result.termination = "timeout";
  submissionFailure = "throw";
  const failure = await execute().catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toContain("Reviewer process timed out after 4 seconds");
  expect(failure.message).toContain("Response submission failed: response exchange was removed");
});
it.each(["installation", "authority"])("requires protected %s", (requirement) => {
  if (requirement === "installation") {
    context.sandbox!.installedSkillRoots = {};
  } else {
    context.modelExecution = undefined;
  }
  expect(createAutoReviewTool(context)).toBeNull();
});
it.each([
  [null, undefined, undefined, undefined],
  [900.25, undefined, 900_250, "901"],
  [1.000001, undefined, 1_000, "2"],
  [1e-12, undefined, 1, "1"],
  [Number.MAX_VALUE, undefined, 2_147_000_000, "2147000"],
  [null, "host", undefined, undefined],
  [undefined, "host", undefined, undefined],
  [900.25, "host", 900_250, "0"],
  [1e10, "host", 2_147_000_000, "0"],
  [Number.MAX_VALUE, "host", 2_147_000_000, "0"],
  [1e-12, "host", 1, "0"],
] as const)("forwards %s seconds for owner %s", async (seconds, owner, timeoutMs, cliSeconds) => {
  const model = "fixture/new-default";
  Object.assign(request, {
    model,
    thinking: "extra high",
    passes: 2,
    engine_timeout_seconds: seconds,
    timeout_owner: owner,
  });
  await execute({ ...params, maxPriority: "P2", passes: 12 });
  expect(admitted.mock.calls[0]![0]).toEqual({ model, explicit: false });
  expect(helperArgv).toEqual(expect.arrayContaining(["--max-priority", "P2"]));
  expect(helperArgv).toEqual(expect.arrayContaining(["--max-review-passes", "12"]));
  expect(helperArgv).not.toContain("--engine-timeout-seconds");
  expect(command).toHaveBeenCalledTimes(2);
  for (const [argv, options] of command.mock.calls) {
    expect(argv).toContain("--thinking=extra high");
    const timeoutArgs = argv.filter((arg, i) => arg === "--timeout" || argv[i - 1] === "--timeout");
    expect(timeoutArgs).toEqual(cliSeconds === undefined ? [] : ["--timeout", cliSeconds]);
    expect(options).toMatchObject({ timeoutMs });
  }
  expect(response).toMatchObject({ pass: 2, status: "done" });
});
it.each([
  [undefined, undefined, undefined],
  [1.25025, 1_250, "1.25025"],
  [1e10, 2_147_000_000, "2147000"],
  [Number.MAX_VALUE, 2_147_000_000, "2147000"],
] as const)("bounds call budget %s before dispatch", async (seconds, delay, guestSeconds) => {
  guestKind = "native";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const timer = vi.spyOn(globalThis, "setTimeout");
  const authority = new AbortController();
  const started = Promise.withResolvers<CommandOptions>();
  let settled = false;
  command.mockImplementation(async (_argv, options) => {
    assert(typeof options !== "number");
    started.resolve(options);
    return rejectOnAbort(options.signal);
  });
  const pending = execute({ ...params, timeoutSeconds: seconds }, authority.signal).finally(() => {
    settled = true;
  });
  const rejected = expect(pending).rejects.toBe(abortError);
  try {
    const options = await started.promise;
    const flag = "--engine-timeout-seconds";
    const args = helperArgv!.filter((arg, i, argv) => arg === flag || argv[i - 1] === flag);
    expect(args).toEqual(guestSeconds === undefined ? [] : [flag, guestSeconds]);
    if (delay === undefined) {
      expect(timer).not.toHaveBeenCalled();
    } else {
      expect(timer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), delay);
    }
    await vi.advanceTimersByTimeAsync((delay ?? 2_147_000_000) - 1);
    expect(settled).toBe(false);
    authority.abort(abortError);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    await expect(fs.stat(path.dirname(options.cwd!))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    authority.abort(abortError);
    await pending.catch(() => {});
    timer.mockRestore();
    vi.useRealTimers();
  }
});
it("cancels a stalled first request without an explicit budget", async () => {
  captureStall = true;
  guestKind = "native";
  const authority = new AbortController();
  const rejected = expect(execute(params, authority.signal)).rejects.toBe(abortError);
  try {
    await vi.waitFor(() => expect(guestCommands.at(-1)?.[2]).toBe("request"));
  } finally {
    authority.abort(abortError);
  }
  await rejected;
  expect(admitted).not.toHaveBeenCalled();
});

it("reports the effective ceiling when a capped budget expires", async () => {
  captureStall = true;
  guestKind = "native";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const rejected = expect(
      execute({ ...params, timeoutSeconds: Number.MAX_VALUE }),
    ).rejects.toThrow(
      "2147000 second timeoutSeconds budget while waiting for the helper to prepare pass 1. Cancellation was requested; the previous review may still be stopping. Wait for it to stop, then retry with a smaller review scope.",
    );
    await vi.waitFor(() => expect(guestCommands.at(-1)?.[2]).toBe("request"));
    await vi.advanceTimersByTimeAsync(2_147_000_000);
    await rejected;
  } finally {
    vi.useRealTimers();
  }
});

it("binds an explicit reviewer model to its flag", async () => {
  request.model = "fixture/explicit";
  await execute({ ...params, model: "fixture/explicit" });
  expect(command.mock.calls[0]![0]).toContain("--model=fixture/explicit");
});
it.each(["caller", "model authority"])("cancels after %s revocation", async (owner) => {
  const authority = new AbortController();
  const started = Promise.withResolvers<CommandOptions>();
  const cancellation = new Error("Review cancelled");
  if (owner === "model authority") {
    context.modelExecution!.run = async (_selection, action) => action(scope(authority.signal));
  }
  command.mockImplementation(async (_argv, options) => {
    assert(typeof options !== "number");
    started.resolve(options);
    return rejectOnAbort(options.signal, cancellation);
  });
  const signal = owner === "caller" ? authority.signal : undefined;
  const rejected = expect(execute(params, signal)).rejects.toThrow(cancellation);
  const options = await started.promise;
  authority.abort(cancellation);
  await rejected;
  expect(options.signal?.aborted).toBe(true);
  expect(response).toBeUndefined();
  await expect(fs.stat(path.dirname(options.cwd!))).rejects.toMatchObject({ code: "ENOENT" });
});
it("ends a stalled helper capture at the timeoutSeconds budget with the phase", async () => {
  captureStall = true;
  const started = Date.now();
  const failure = await execute({ ...params, timeoutSeconds: 1 }).catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected budget error");
  expect(failure.message).toContain("exceeded its 1 second timeoutSeconds budget");
  expect(failure.message).toContain("waiting for the helper to prepare pass 1");
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(900);
  expect(elapsed).toBeLessThan(5000);
});
it("keeps a non-abort helper kill failure from replacing the budget error", async () => {
  captureStall = true;
  helperKillError = new Error("sandbox helper exited 143 during termination");
  const failure = await execute({ ...params, timeoutSeconds: 1 }).catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected budget error");
  expect(failure.message).toContain("exceeded its 1 second timeoutSeconds budget");
  expect(failure.message).not.toContain("exited 143");
});
it("ends a stalled reviewer pass at the timeoutSeconds budget with the phase", async () => {
  command.mockImplementation(async (_argv, options) => {
    assert(typeof options !== "number");
    return rejectOnAbort(options.signal);
  });
  const failure = await execute({ ...params, timeoutSeconds: 1 }).catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected budget error");
  expect(failure.message).toContain("running reviewer pass 1");
  expect(failure.message).toContain("Cancellation was requested");
  expect(failure.message).toContain("Wait for it to stop, then retry or raise timeoutSeconds.");
});
it("ends a stalled final delivery at the timeoutSeconds budget with the phase", async () => {
  helperHang = true;
  const failure = await execute({ ...params, timeoutSeconds: 1 }).catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected budget error");
  expect(failure.message).toContain("waiting for the helper to deliver the final report");
});
