import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import { createAutoReviewTool } from "./tool.js";

// mock-isolation: Exercise tool admission without starting host child processes.
vi.mock("openclaw/plugin-sdk/process-runtime", () => ({ runCommandWithTimeout: vi.fn() }));
type CommandOptions = Exclude<Parameters<typeof runCommandWithTimeout>[1], number>;
type Tool = NonNullable<ReturnType<typeof createAutoReviewTool>>;
const command = vi.mocked(runCommandWithTimeout);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const admitted = vi.fn<(selection: { model: string | null; explicit: boolean }) => void>();
const params = { mode: "local" as const };
const prompt = "Review the frozen shipping change.";
const report = {
  findings: [{ title: "[P2] Finding" }],
  verdict: "request_changes",
  overall_correctness: "patch is incorrect",
  review_status: "findings",
};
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
            const details =
              done && !helperFailure
                ? reportDetails(request.model)
                : {
                    report: null,
                    status: {
                      status: "reviewer_unavailable",
                      report_produced: false,
                      exit_code: 1,
                    },
                  };
            helper.resolve(json({ code: 1, ...details }, 1, helperFailure));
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
  const [argv, options] = command.mock.calls[0]!;
  expect(argv.slice(0, 10).join(" ")).toBe(
    `${process.execPath} /host/openclaw/openclaw.mjs agent exec --json --code-mode direct --message-file - --config-override`,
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
it.each(["", " \r\n", "Authorization: Bearer unrelated-fake-secret-token"])(
  "redacts and handles malformed helper output with stderr %j",
  async (stderr) => {
    posixTerminal({ code: 1, stdout: "private malformed fixture", stderr });
    const failure = await execute().catch((error: unknown) => error);
    assert(failure instanceof Error);
    expect(failure.message).not.toContain("private malformed fixture");
    expect(failure.message).not.toContain("unrelated-fake-secret-token");
    if (stderr.trim()) {
      expect(failure.message).toContain("Authorization");
    } else {
      expect(failure.message).toBe(
        "Auto Review returned an invalid final report. Verify or reinstall the matching skill and retry.",
      );
    }
  },
);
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
it.each(["C:\\sandbox\\skills\\autoreview", "//server/share/skills/autoreview"])(
  "withholds the POSIX guest launcher for a protected Windows installation at %s",
  (directory) => {
    context.sandbox!.installedSkillRoots = { autoreview: directory };
    expect(createAutoReviewTool(context)).toBeNull();
  },
);
it.each([
  [null, undefined],
  [900.25, undefined],
  [null, "host"],
  [900.25, "host"],
] as const)("forwards per-pass timeout %s with owner %s", async (seconds, owner) => {
  const model = "fixture/new-default";
  Object.assign(request, {
    model,
    thinking: "extra high",
    passes: 2,
    engine_timeout_seconds: seconds,
    timeout_owner: owner,
  });
  await execute({ ...params, maxPriority: "P2", passes: 12, timeoutSeconds: 900 });
  expect(admitted.mock.calls[0]![0]).toEqual({ model, explicit: false });
  expect(helperArgv).toEqual(expect.arrayContaining(["--max-priority", "P2"]));
  expect(helperArgv).toEqual(expect.arrayContaining(["--max-review-passes", "12"]));
  expect(helperArgv).toEqual(expect.arrayContaining(["--engine-timeout-seconds", "900"]));
  expect(command).toHaveBeenCalledTimes(2);
  for (const [argv, options] of command.mock.calls) {
    expect(argv).toContain("--thinking=extra high");
    const timeoutArgs = argv.filter((arg, i) => arg === "--timeout" || argv[i - 1] === "--timeout");
    expect(timeoutArgs).toEqual(
      seconds === null ? [] : ["--timeout", owner === "host" ? "0" : "901"],
    );
    expect(options).toMatchObject({ timeoutMs: seconds === null ? undefined : 900_250 });
  }
  expect(response).toMatchObject({ pass: 2, status: "done" });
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
});
it("ends a stalled final delivery at the timeoutSeconds budget with the phase", async () => {
  helperHang = true;
  const failure = await execute({ ...params, timeoutSeconds: 1 }).catch((error: unknown) => error);
  assert(failure instanceof Error, "Expected budget error");
  expect(failure.message).toContain("waiting for the helper to deliver the final report");
});
it("stays pending past its own pace without timeoutSeconds until the caller cancels", async () => {
  captureStall = true;
  const authority = new AbortController();
  let settled = false;
  const pending = execute(params, authority.signal).finally(() => {
    settled = true;
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  expect(settled).toBe(false);
  authority.abort(abortError);
  await expect(pending).rejects.toBe(abortError);
});

const windowsRoot = "C:\\protected\\autoreview";
function windowsExchange(
  records: unknown[],
  code: number,
  receipt = "autoreview-stdio-v1",
  stderr = "",
) {
  const sandbox = context.sandbox!;
  sandbox.installedSkillRoots = { autoreview: windowsRoot };
  sandbox.run = vi.fn(async () => ({ code: 0, stdout: receipt, stderr: "" }));
  const replies: string[] = [];
  const selected = vi.fn();
  sandbox.runInstalledSkillExchange = async (options, action) => {
    if (options.verify?.expectedStdout !== receipt) {
      throw new Error("Installed skill verification failed.");
    }
    selected(options);
    return await action({
      exited: new AbortController().signal,
      readFrame: async () => (records.length ? JSON.stringify(records.shift()) : null),
      writeFrame: async (reply) => {
        replies.push(reply);
      },
      finish: async () => {
        if (records.length) {
          throw new Error("trailing output");
        }
        return { code, stderr };
      },
    });
  };
  return { selected, replies };
}

it("uses the verified Windows stream helper and returns findings when its process exits with 1", async () => {
  const status = {
    effective_models: ["fixture/preferred"],
    report_produced: true,
    exit_code: 1,
    status: "findings",
  };
  const { selected, replies } = windowsExchange([request, { code: 1, report, status }], 1);
  expect((await execute({ mode: "local" })).details).toEqual({ report, status });
  expect(context.sandbox!.run).not.toHaveBeenCalled();
  expect(selected).toHaveBeenCalledWith(
    expect.objectContaining({
      skillName: "autoreview",
      executable: "scripts/autoreview.exe",
      verify: {
        args: ["guest", "verify-stream-v1", windowsRoot],
        expectedStdout: "autoreview-stdio-v1",
      },
      args: ["guest", "stream-v1", "--mode", "local"],
      maxReadBytes: 8 * 1024 * 1024,
      maxWriteBytes: 2_000_000,
    }),
  );
  expect(replies.map((raw) => JSON.parse(raw))).toEqual([
    expect.objectContaining({
      pass: 1,
      model: "fixture/preferred",
      status: "done",
      prompt_sha256: request.prompt_sha256,
    }),
  ]);
});

const incompleteTerminal = {
  code: 2,
  report: { ...report, review_status: "incomplete" },
  status: {
    status: "incomplete",
    report_produced: true,
    exit_code: 2,
    effective_models: ["fixture/preferred"],
  },
};

const rejectedFinding =
  "Rejected out-of-scope findings: private-fixture.js:3 needs an unrelated change.";
const incompleteRecovery =
  "Auto Review is incomplete. Retry with a smaller scope, such as a single commit.";
const invalidRecovery =
  "Auto Review returned an invalid final report. Verify or reinstall the matching skill and retry.";
const startupRecovery =
  "Auto Review stopped before preparing a review. Check the Git target, review options and sandbox defaults. If they are correct, verify the installed skill and retry.";

function posixTerminal(terminal: { code: number; stdout: string; stderr: string }) {
  const run = context.sandbox!.run;
  context.sandbox!.run = async (options) => {
    const reply = await run(options);
    return options.argv[3] === "autoreview-capture" ? terminal : reply;
  };
}

const gitPreflightDiagnostic =
  "autoreview incomplete: Git preflight failed (executable or environment missing or untrusted); executable: /private/fixture/git\n" +
  rejectedFinding;

function exitBeforeFirstPosixPass(terminal: { code: number; stdout: string; stderr: string }) {
  const run = context.sandbox!.run;
  context.sandbox!.run = async (options) => {
    if (options.argv[3] === "autoreview-capture") {
      return terminal;
    }
    if (options.argv[0] !== "/bin/sh") {
      options.signal?.throwIfAborted();
      return rejectOnAbort(options.signal);
    }
    return run(options);
  };
}

it.each(["python", "native"] as const)(
  "reports the %s exit before the first pass without copying helper text",
  async (guest) => {
    guestKind = guest;
    const terminal = json({ code: 2, report: null, status: null }, 2, gitPreflightDiagnostic);
    exitBeforeFirstPosixPass(terminal);
    const failure = await execute({}).catch((error: unknown) => error);
    assert(failure instanceof Error);
    expect(failure.message).toBe(
      guest === "python"
        ? "Auto Review could not start Git in the sandbox. Verify that Git runs there or set AUTOREVIEW_GIT to a working trusted Git executable and retry."
        : startupRecovery,
    );
    expect(admitted).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "python",
    "usage: autoreview [options]\nautoreview: error: invalid --max-priority/AUTOREVIEW_MAX_PRIORITY: 'P4'",
    "Supply maxPriority from P0 through P3, or correct AUTOREVIEW_MAX_PRIORITY in the sandbox, then retry.",
  ],
  [
    "python",
    "usage: autoreview [options]\nautoreview: error: invalid helper option",
    startupRecovery,
  ],
  [
    "native",
    "usage: autoreview [options]\nautoreview: error: invalid --max-priority/AUTOREVIEW_MAX_PRIORITY: 'P4'",
    startupRecovery,
  ],
  ["windows", "", startupRecovery],
] as const)("provides fixed %s guidance for a refused startup", async (guest, stderr, guidance) => {
  const empty = { code: 2, report: null, status: null };
  if (guest === "windows") {
    windowsExchange([empty], 2);
  } else {
    guestKind = guest;
    exitBeforeFirstPosixPass(json(empty, 2, `${stderr}\n${rejectedFinding}`));
  }
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toBe(guidance);
  expect(admitted).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("keeps an incomplete startup envelope separate from a refused setting", async () => {
  guestKind = "python";
  const stderr =
    "usage: autoreview\nautoreview: error: invalid --max-priority/AUTOREVIEW_MAX_PRIORITY: 'P4'";
  exitBeforeFirstPosixPass(json({ code: 2, report: null }, 2, stderr));
  await expect(execute({})).rejects.toThrow(invalidRecovery);
  expect(admitted).not.toHaveBeenCalled();
});

const cleanTerminal = {
  code: 0,
  report: { findings: [], review_status: "scoped-clean", overall_correctness: "patch is correct" },
  status: { report_produced: true, status: "scoped-clean", exit_code: 0 },
};

it.each(["python", "native", "windows"] as const)(
  "passes option-shaped repository names as literal paths to %s",
  async (guest) => {
    guestKind = guest === "python" ? "python" : "native";
    const terminal = {
      ...cleanTerminal,
      status: { ...cleanTerminal.status, effective_models: ["fixture/preferred"] },
    };
    const windows = guest === "windows" ? windowsExchange([request, terminal], 0) : undefined;
    await execute({
      mode: "commit",
      commit: "HEAD",
      promptFiles: ["--notes.md"],
      datasets: ["-records.txt"],
      sourceContext: ["--source.txt"],
      sourceContextFiles: ["--policy.md"],
    });
    const args = windows ? windows.selected.mock.calls[0]![0].args : helperArgv;
    expect(args?.slice(-8)).toEqual([
      "--prompt-file",
      "./--notes.md",
      "--dataset",
      "./-records.txt",
      "--source-context",
      "./--source.txt",
      "--source-context-file",
      "./--policy.md",
    ]);
  },
);

it("binds literal option-shaped instructions to the released Python flag", async () => {
  guestKind = "python";
  await execute({ prompt: "--prompt=literal word" });
  expect(helperArgv).toContain("--prompt=--prompt=literal word");
});

it.each(["native", "windows"] as const)(
  "explains an unrepresentable %s option before inference",
  async (guest) => {
    guestKind = "native";
    const selected = guest === "windows" ? windowsExchange([], 2).selected : undefined;
    await expect(execute({ prompt: "--notes.md" })).rejects.toThrow("supply promptFiles");
    await expect(execute({ commit: "--notes.md" })).rejects.toThrow("fully qualified Git ref");
    expect(helperArgv).toBeUndefined();
    if (selected) {
      expect(selected).not.toHaveBeenCalled();
    }
    expect(admitted).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  },
);

it.each(["python", "native", "windows"] as const)(
  "requires completed reviewer work before returning a %s verdict",
  async (guest) => {
    if (guest === "windows") {
      windowsExchange([cleanTerminal], 0);
    } else {
      guestKind = guest;
      exitBeforeFirstPosixPass(json(cleanTerminal, 0));
    }
    await expect(execute({})).rejects.toThrow(/before all reviewer passes completed/u);
    expect(command).not.toHaveBeenCalled();
    expect(admitted).not.toHaveBeenCalled();
  },
);

it("requires every planned reviewer pass before returning the Windows verdict", async () => {
  windowsExchange([{ ...request, passes: 2 }, cleanTerminal], 0);
  await expect(execute({})).rejects.toThrow(/before all reviewer passes completed/u);
  expect(command).toHaveBeenCalledOnce();
});

it("withholds a Git preflight marker after the reviewer ran", async () => {
  posixTerminal(json({ code: 2, report: null, status: null }, 2, gitPreflightDiagnostic));
  await expect(execute({})).rejects.toThrow(invalidRecovery);
  expect(command).toHaveBeenCalledTimes(1);
});

it("preserves only the reviewer timeout when the final exit-2 report is invalid", async () => {
  request.engine_timeout_seconds = 4;
  result.code = null;
  result.termination = "timeout";
  result.stderr = rejectedFinding;
  posixTerminal(json({ code: 2, report: null, status: null }, 2, rejectedFinding));
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toContain("Reviewer process timed out after 4 seconds");
  expect(failure.message).not.toContain(rejectedFinding);
  expect(response).toMatchObject({ status: "failed", output: null, model: null });
});

it.each(["windows", "posix"])(
  "rejects blank revisions before the %s helper starts",
  async (guest) => {
    const selected = guest === "windows" ? windowsExchange([], 2).selected : undefined;
    const run = vi.spyOn(context.sandbox!, "run");
    for (const field of ["commit", "base"]) {
      await expect(execute({ [field]: " \t " })).rejects.toThrow(
        `requires a nonblank value for --${field}`,
      );
    }
    expect(run).not.toHaveBeenCalled();
    if (selected) {
      expect(selected).not.toHaveBeenCalled();
    }
    expect(admitted).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  },
);

it.each(
  (["windows", "native", "python"] as const).flatMap((guest) => [
    { guest, diagnostic: "empty", stderr: "" },
    { guest, diagnostic: "rendered", stderr: rejectedFinding },
  ]),
)("withholds an incomplete $guest report with $diagnostic stderr", async ({ guest, stderr }) => {
  const terminal = {
    ...incompleteTerminal,
    report: {
      ...incompleteTerminal.report,
      scope_rejected_findings: [{ title: rejectedFinding }],
    },
  };
  if (guest === "windows") {
    windowsExchange([request, terminal], 2, undefined, stderr);
  } else {
    guestKind = guest;
    posixTerminal(json(terminal, 2, stderr));
  }
  const publish = vi.spyOn(context, "assertCompleteResult");
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toBe(incompleteRecovery);
  expect(publish).not.toHaveBeenCalled();
});

it.each([
  { exit_code: 1 },
  { status: "findings" },
  { report_produced: false },
  { effective_models: ["fixture/other"] },
])("withholds rendered findings with an inconsistent exit-2 status", async (fields) => {
  const terminal = { ...incompleteTerminal, status: { ...incompleteTerminal.status, ...fields } };
  windowsExchange([request, terminal], 2, undefined, rejectedFinding);
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toBe(invalidRecovery);
});

it.each([
  ["missing", ""],
  ["malformed", "{"],
  ["mismatched exit", JSON.stringify({ ...incompleteTerminal, code: 1 })],
])("withholds rendered findings with a %s exit-2 envelope", async (_kind, stdout) => {
  posixTerminal({ code: 2, stdout, stderr: rejectedFinding });
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toBe(invalidRecovery);
});

it.each([
  { records: [], code: 0, message: "without a final report" },
  {
    records: [{ code: 0, report, status: { report_produced: true }, extra: true }],
    code: 0,
    message: "invalid final report",
  },
  {
    records: [{ code: 1, report, status: { report_produced: true } }],
    prepared: true,
    code: 0,
    message: "did not produce",
  },
  {
    records: [{ code: 1, report, status: { report_produced: false } }],
    prepared: true,
    code: 1,
    message: "did not produce",
  },
  {
    records: [{ code: 1, report, status: { report_produced: true } }, {}],
    code: 1,
    message: "trailing output",
  },
])(
  "rejects a failed Windows final delivery: $message",
  async ({ records, code, message, prepared }) => {
    windowsExchange(prepared ? [request, ...records] : [...records], code);
    await expect(execute({})).rejects.toThrow(message);
    expect(command).toHaveBeenCalledTimes(prepared ? 1 : 0);
  },
);

it.each(["scoped-clean", "filtered", "incorrect"])(
  "accepts the completed Rust verdict %s with its matching status",
  async (verdict) => {
    const finalReport = {
      findings: [],
      overall_correctness: verdict === "incorrect" ? "patch is incorrect" : "patch is correct",
      review_status: verdict,
      ...(verdict === "filtered" ? { priority_filtered_findings: report.findings } : {}),
    };
    const code = verdict === "incorrect" ? 1 : 0;
    const status = {
      report_produced: true,
      exit_code: code,
      status: verdict,
      effective_models: ["fixture/preferred"],
    };
    windowsExchange([request, { code, report: finalReport, status }], code);
    expect((await execute({})).details).toEqual({ report: finalReport, status });
  },
);

it.each([
  { finalReport: "findings", label: "findings" },
  { finalReport: report, label: undefined },
  { finalReport: report, label: "scoped-clean" },
  {
    finalReport: { ...report, findings: [], review_status: "scoped-clean" },
    label: "scoped-clean",
  },
  {
    finalReport: {
      ...report,
      findings: [],
      overall_correctness: "patch is correct",
      review_status: "incorrect",
    },
    label: "incorrect",
  },
  {
    finalReport: { ...report, review_status: "reviewer_unavailable" },
    label: "reviewer_unavailable",
  },
])("requires a completed Rust report and its matching status", async ({ finalReport, label }) => {
  const code = label === "scoped-clean" ? 0 : 1;
  windowsExchange(
    [
      request,
      {
        code,
        report: finalReport,
        status: {
          report_produced: true,
          exit_code: code,
          status: label,
          effective_models: ["fixture/preferred"],
        },
      },
    ],
    code,
  );
  await expect(execute({})).rejects.toThrow(/complete validated report/);
});

it("rejects a findings report carrying a clean process exit", async () => {
  const status = {
    report_produced: true,
    exit_code: 0,
    status: "findings",
    effective_models: ["fixture/preferred"],
  };
  windowsExchange([request, { code: 0, report, status }], 0);
  await expect(execute({})).rejects.toThrow(/complete validated report/);
});

it("returns the Windows timeout while command cleanup is still pending", async () => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  const left = Promise.withResolvers<void>();
  windowsExchange([], 0);
  context.sandbox!.runInstalledSkillExchange = async ({ signal }) => {
    assert(signal);
    entered.resolve(signal);
    await release.promise;
    left.resolve();
    signal.throwIfAborted();
    throw new Error("Cleanup finished before the fixture deadline.");
  };
  let forced = false;
  const rescue = setTimeout(() => {
    forced = true;
    release.resolve();
  }, 3000);
  try {
    const rejected = expect(execute({ timeoutSeconds: 1 })).rejects.toThrow(
      /timeoutSeconds budget while verifying/,
    );
    const signal = await entered.promise;
    await rejected;
    expect(signal.aborted).toBe(true);
    expect(forced).toBe(false);
    expect(command).not.toHaveBeenCalled();
  } finally {
    clearTimeout(rescue);
    release.resolve();
    await left.promise;
  }
});

it.each(["invalid fixture record", "null", "[]", "42", "false", '"fixture-string"'])(
  "keeps malformed Windows guest output out of the recovery message: %s",
  async (raw) => {
    windowsExchange([], 1);
    const finish = vi.fn();
    context.sandbox!.runInstalledSkillExchange = async (_options, action) =>
      action({
        exited: new AbortController().signal,
        readFrame: async () => raw,
        writeFrame: vi.fn(),
        finish,
      });
    const failure = await execute({}).catch((error: unknown) => error);
    assert(failure instanceof Error);
    expect(failure.message).toMatch(
      /invalid JSON record. Verify or reinstall the matching Windows skill and retry/,
    );
    expect(failure.message).not.toContain(raw);
    expect(command).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  },
);

it("provides a recovery message after Windows EOF with whitespace-only stderr", async () => {
  windowsExchange([], 1, "autoreview-stdio-v1", " \r\n\t");
  await expect(execute({})).rejects.toThrow(/without a final report. Rerun the review/);
  expect(command).not.toHaveBeenCalled();
});

it("preserves bounded guest diagnostics and the reviewer failure after Windows EOF", async () => {
  Object.assign(result, { code: 1, termination: "exit", stderr: "reviewer stopped" });
  const detail = "source changed; rerun autoreview against the updated tree";
  windowsExchange(
    [request],
    1,
    "autoreview-stdio-v1",
    `${"x".repeat(5000)}\nAuthorization: Bearer unrelated-fake-secret-token\n${detail}`,
  );
  const failure = await execute({}).catch((error: unknown) => error);
  assert(failure instanceof Error);
  expect(failure.message).toContain(detail);
  expect(failure.message).toContain("reviewer stopped");
  expect(failure.message).not.toContain("unrelated-fake-secret-token");
  expect(failure.message.length).toBeLessThan(4350);
});

it("requires the stream receipt before model admission and launch", async () => {
  const { selected } = windowsExchange([], 1, "autoreview-exec-v1");
  await expect(execute({})).rejects.toThrow(/verification failed/);
  expect(selected).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it.each(["C:relative", "C:\\outside\\file", "..\\outside.txt"])(
  "rejects Windows paths outside the repository: %s",
  async (file) => {
    const { selected } = windowsExchange([], 0);
    await expect(execute({ promptFiles: [file] })).rejects.toThrow(
      /path inside the current repository/,
    );
    expect(selected).not.toHaveBeenCalled();
  },
);

it("rejects a terminal Windows model identity that differs from the admitted reviewer", async () => {
  windowsExchange(
    [
      request,
      {
        code: 1,
        report,
        status: {
          report_produced: true,
          exit_code: 1,
          status: "findings",
          effective_models: ["fixture/other"],
        },
      },
    ],
    1,
  );
  await expect(execute({})).rejects.toThrow(/complete validated report/);
  expect(command).toHaveBeenCalledTimes(1);
});
