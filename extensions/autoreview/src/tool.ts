import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const paths = () => Type.Optional(Type.Array(Type.String({ minLength: 1 })));
const autoReviewParameters = Type.Object(
  {
    mode: Type.Optional(
      Type.Union(
        ["auto", "local", "uncommitted", "branch", "commit"].map((value) => Type.Literal(value)),
      ),
    ),
    base: Type.Optional(Type.String()),
    commit: Type.Optional(Type.String()),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Only supply an explicitly requested reviewer model override.",
      }),
    ),
    thinking: Type.Optional(Type.String({ minLength: 1 })),
    maxPriority: Type.Optional(
      Type.Union(["P0", "P1", "P2", "P3"].map((value) => Type.Literal(value))),
    ),
    passes: Type.Optional(Type.Integer({ minimum: 1 })),
    timeoutSeconds: Type.Optional(
      Type.Number({
        minimum: 1,
        description:
          "Whole-call budget in seconds: helper capture, pass admission, every reviewer pass, and delivery. The call fails with the stalled phase when it is exceeded.",
      }),
    ),
    prompt: Type.Optional(Type.String()),
    promptFiles: paths(),
    datasets: paths(),
    sourceContext: paths(),
    sourceContextFiles: paths(),
  },
  { additionalProperties: false },
);

type ReviewParams = Static<typeof autoReviewParameters>;
type PreparedPass = {
  protocol: string;
  run_id: string;
  pass: number;
  passes: number;
  prompt: string;
  prompt_bytes: number;
  prompt_sha256: string;
  model: string | null;
  thinking: string | null;
  max_result_bytes: number;
  admitted_model: boolean;
  engine_timeout_seconds?: number | null;
  timeout_owner?: string;
};

type ReviewTransport = {
  releasedPython?: boolean;
  exited: AbortSignal;
  stop?: () => Promise<void>;
  read: (pass: number, activeSignal: AbortSignal) => Promise<string | undefined>;
  submit: (request: PreparedPass, response: string, signal: AbortSignal) => Promise<void>;
  finish: () => Promise<{ stdout: string; stderr: string; code: number }>;
};

type ReviewerFailure = { summary: string; diagnostic: string };

type RunExchange = NonNullable<
  NonNullable<OpenClawPluginToolContext<2>["sandbox"]>["runInstalledSkillExchange"]
>;
type Exchange = Parameters<Parameters<RunExchange>[1]>[0];

function matchesReportStatus(
  value: unknown,
  report: unknown,
  code: number,
  model?: string,
): boolean {
  if (
    !isRecord(value) ||
    value.report_produced !== true ||
    value.exit_code !== code ||
    !isRecord(report) ||
    !Array.isArray(report.findings) ||
    value.status !== report.review_status ||
    (report.overall_correctness !== "patch is correct" &&
      report.overall_correctness !== "patch is incorrect")
  ) {
    return false;
  }
  const hasFindings = report.findings.length > 0;
  const incorrect = report.overall_correctness === "patch is incorrect";
  const verdict =
    code === 2
      ? "incomplete"
      : hasFindings
        ? "findings"
        : Object.hasOwn(report, "priority_filtered_findings")
          ? "filtered"
          : incorrect
            ? "incorrect"
            : "scoped-clean";
  if (value.status !== verdict || (code !== 2 && code !== Number(hasFindings || incorrect))) {
    return false;
  }
  const models = value.effective_models;
  return model === undefined
    ? models === undefined || (Array.isArray(models) && models.length === 0)
    : Array.isArray(models) &&
        models.length > 0 &&
        models.every((effective) => effective === model);
}

async function reviewerDiagnostic(stderr: string) {
  if (!stderr) {
    return "";
  }
  const { redactSensitiveText } = await import("openclaw/plugin-sdk/logging-core");
  return redactSensitiveText(stderr, { mode: "tools" }).trim().slice(-4096);
}

function createStreamTransport(exchange: Exchange): ReviewTransport {
  let terminal: string | undefined;
  let eof = false;
  const read = async () => {
    const raw = await exchange.readFrame();
    if (raw === null) {
      eof = true;
      return undefined;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    if (!isRecord(value)) {
      throw new Error(
        "Auto Review returned an invalid JSON record. Verify or reinstall the matching Windows skill and retry.",
      );
    }
    if (Object.hasOwn(value, "code")) {
      if (
        !Number.isSafeInteger(value.code) ||
        !Object.hasOwn(value, "report") ||
        !Object.hasOwn(value, "status") ||
        Object.keys(value).length !== 3
      ) {
        throw new Error(
          "Auto Review returned an invalid final report envelope. Verify or reinstall the matching Windows skill and retry.",
        );
      }
      terminal = raw;
      return undefined;
    }
    if (Buffer.byteLength(raw) > 4_000_000) {
      throw new Error("Auto Review request exceeds its byte limit.");
    }
    return raw;
  };
  return {
    exited: exchange.exited,
    read,
    async submit(_request, response, signal) {
      signal.throwIfAborted();
      await exchange.writeFrame(response);
    },
    async finish() {
      if (terminal === undefined && !eof && (await read()) !== undefined) {
        throw new Error("Auto Review emitted an unexpected extra request.");
      }
      const completed = await exchange.finish();
      return {
        code: completed.code,
        stdout: terminal ?? "",
        stderr:
          completed.stderr.trim() ||
          (eof
            ? "Auto Review exited without a final report. Rerun the review against the current tree."
            : ""),
      };
    },
  };
}

const PYTHON = "/usr/bin/python3";
const MAX_RESULT_BYTES = 2_000_000;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const selectGuest = `set -eu
if [ -e "$1/skill.json" ] || [ -L "$1/skill.json" ]; then
  [ ! -L "$1/skill.json" ] && [ ! -L "$1/scripts" ] && [ ! -L "$2" ] && [ -x "$2" ] || exit 1
  [ "$("$2" guest verify "$1")" = "autoreview-exec-v1" ] || exit 1
  printf native
elif [ -f "$2" ]; then
  [ -x "$3" ] && "$3" -I -S -c '
import os,sys
root,script=map(os.path.realpath,sys.argv[1:])
if os.path.commonpath([root,script])!=root: sys.exit(1)
header=b"#!/usr/bin/env python3\\n"
with open(script,"rb") as f: sys.exit(f.read(len(header))!=header)
' "$1" "$2" || exit 2
  printf python
else
  exit 1
fi`;
const waitForRequest = `import pathlib,sys,time
p=pathlib.Path(sys.argv[1])
while not p.exists(): time.sleep(0.25)
data=p.read_bytes()
assert len(data)<=4000000, 'Auto Review request exceeds its byte limit'
sys.stdout.buffer.write(data)`;
const submitResponse = `import os,runpy,sys
root=os.path.realpath(sys.argv[1]); script=os.path.realpath(sys.argv[2])
assert os.path.commonpath([root,script])==root
data=sys.stdin.buffer.read(2000001)
assert len(data)<=2000000
with os.fdopen(os.open(sys.argv[-1],os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'wb') as f: f.write(data)
sys.argv=sys.argv[2:]
runpy.run_path(script,run_name='__main__')`;
const runReview = `import contextlib,json,os,pathlib,runpy,shutil,signal,sys
root=os.path.realpath(sys.argv[1]); script=os.path.realpath(sys.argv[2]); directory=sys.argv[3]
assert os.path.commonpath([root,script])==root
sys.argv=[script,*sys.argv[4:]]
def stop(signum,frame): raise SystemExit(128+signum)
signal.signal(signal.SIGTERM,stop)
os.mkdir(directory,0o700)
try:
 code=0
 try:
  with contextlib.redirect_stdout(sys.stderr): runpy.run_path(script,run_name='__main__')
 except SystemExit as result:
  code=result.code if isinstance(result.code,int) else 1
  if isinstance(result.code,str): print(result.code,file=sys.stderr)
 def read(name):
  p=pathlib.Path(directory,name)
  if not p.exists(): return b'null'
  with p.open('rb') as f: data=f.read(${MAX_REPORT_BYTES + 1})
  if len(data)>${MAX_REPORT_BYTES}: raise RuntimeError('Auto Review report exceeds 8 MiB; split the review into smaller changes.')
  return data
 payload=b'{"code":'+str(code).encode()+b',"report":'+read('report.json')+b',"status":'+read('status.json')+b'}'
 if len(payload)>${MAX_REPORT_BYTES}: raise RuntimeError('Auto Review report exceeds 8 MiB; split the review into smaller changes.')
 sys.stdout.buffer.write(payload)
 sys.stdout.buffer.flush()
 sys.exit(code)
finally:
 shutil.rmtree(directory)
`;

function reviewSettings(params: ReviewParams, windows: boolean): [string, string][] {
  const args: [string, string][] = [];
  for (const [flag, value] of [
    ["--model", params.model],
    ["--thinking", params.thinking],
    ["--engine-timeout-seconds", params.timeoutSeconds?.toString()],
    ["--max-review-passes", params.passes?.toString()],
    ["--mode", params.mode],
    ["--base", params.base],
    ["--commit", params.commit],
    ["--max-priority", params.maxPriority],
    ["--prompt", params.prompt],
  ] as const) {
    if (value !== undefined) {
      if (flag !== "--prompt" && !value.trim()) {
        throw new Error(`Auto Review requires a nonblank value for ${flag}.`);
      }
      args.push([flag, value]);
    }
  }
  for (const [flag, values] of [
    ["--prompt-file", params.promptFiles],
    ["--dataset", params.datasets],
    ["--source-context", params.sourceContext],
    ["--source-context-file", params.sourceContextFiles],
  ] as const) {
    for (const value of values ?? []) {
      if (
        !value.trim() ||
        path.posix.isAbsolute(value) ||
        value.split("/").includes("..") ||
        (windows && (path.win32.parse(value).root || value.split(/[\\/]/).includes("..")))
      ) {
        throw new Error(`${flag} requires a path inside the current repository.`);
      }
      args.push([flag, value.startsWith("-") ? `./${value}` : value]);
    }
  }
  return args;
}

function helperArgs(settings: [string, string][], guest: boolean): string[] {
  return settings.flatMap(([flag, value]) => {
    if (!value.startsWith("-")) {
      return [flag, value];
    }
    if (!guest) {
      return [`${flag}=${value}`];
    }
    // The guest validates detached pairs before its CLI parser runs. That parser
    // accepts a lone dash, a negative decimal and text containing a space.
    if (value === "-" || value.includes(" ") || /^-(?:\d+|\d*\.\d+)$/u.test(value)) {
      return [flag, value];
    }
    let guidance = "Supply the reviewer setting without a leading option marker.";
    if (flag === "--prompt") {
      guidance = "Put the literal instructions in a repository file and supply promptFiles.";
    } else if (flag === "--commit" || flag === "--base") {
      guidance = "Supply the commit SHA or a fully qualified Git ref.";
    }
    throw new Error(`Auto Review cannot pass this option-shaped value for ${flag}. ${guidance}`);
  });
}

function readPreparedPass(
  raw: string,
  params: ReviewParams,
  pass: number,
  plan?: PreparedPass,
): PreparedPass {
  const request: PreparedPass = JSON.parse(raw);
  if (
    request.protocol !== "autoreview-exec-v1" ||
    typeof request.admitted_model !== "boolean" ||
    !request.admitted_model
  ) {
    throw new Error(
      "Installed Auto Review helper lacks caller model admission; update the Auto Review skill.",
    );
  }
  if (
    request.pass !== pass ||
    !Number.isSafeInteger(request.passes) ||
    request.passes < pass ||
    typeof request.run_id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(request.run_id) ||
    !(request.model === null || typeof request.model === "string") ||
    !(
      request.thinking === null ||
      (typeof request.thinking === "string" && /^[a-z][a-z0-9 _-]*$/i.test(request.thinking))
    ) ||
    !(
      request.engine_timeout_seconds == null ||
      (Number.isFinite(request.engine_timeout_seconds) && request.engine_timeout_seconds > 0)
    ) ||
    (params.model !== undefined && request.model !== params.model) ||
    (params.thinking !== undefined && request.thinking !== params.thinking) ||
    (plan &&
      (request.run_id !== plan.run_id ||
        request.passes !== plan.passes ||
        request.model !== plan.model ||
        request.thinking !== plan.thinking ||
        request.timeout_owner !== plan.timeout_owner ||
        (request.engine_timeout_seconds ?? null) !== (plan.engine_timeout_seconds ?? null))) ||
    typeof request.prompt !== "string" ||
    Buffer.byteLength(request.prompt) !== request.prompt_bytes ||
    request.prompt_bytes > 512_000 ||
    createHash("sha256").update(request.prompt).digest("hex") !== request.prompt_sha256 ||
    request.max_result_bytes !== MAX_RESULT_BYTES
  ) {
    throw new Error("Auto Review returned an invalid or substituted prepared pass.");
  }
  return request;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (error === signal.reason || (error instanceof Error && error.name === "AbortError"))
  );
}

function clearToolAllowances(byProvider: Record<string, unknown> | undefined) {
  const empty = { allow: [], alsoAllow: [] };
  return {
    ...empty,
    byProvider: Object.fromEntries(
      Object.keys(byProvider ?? {}).map((key): [string, typeof empty] => [key, empty]),
    ),
    sandbox: { tools: empty },
  };
}

export function createAutoReviewTool(context: OpenClawPluginToolContext<2>): AnyAgentTool | null {
  const sandbox = context.sandbox;
  const modelExecution = context.modelExecution;
  const skillRoot = sandbox?.installedSkillRoots.autoreview;
  const runExchange = sandbox?.runInstalledSkillExchange;
  const assertCompleteResult = context.assertCompleteResult;
  const windows = Boolean(skillRoot && /^[a-z]:[\\/]/i.test(skillRoot));
  if (
    !sandbox ||
    !modelExecution ||
    !skillRoot ||
    (windows ? !runExchange : !skillRoot.startsWith("/") || skillRoot.startsWith("//")) ||
    !assertCompleteResult
  ) {
    return null;
  }
  const executable = "scripts/autoreview.exe";
  const helper = `${skillRoot}/scripts/autoreview`;
  const entry = modelExecution.cliEntryPath;
  const python = (
    code: string,
    args: string[],
    signal?: AbortSignal,
    input?: string,
    maxOutputBytes?: number,
  ) => sandbox.run({ argv: [PYTHON, "-I", "-c", code, ...args], input, signal, maxOutputBytes });
  return {
    name: "autoreview",
    label: "Auto Review",
    description:
      "Run the installed Auto Review checkpoint against changes in the current sandbox. The canonical helper supplies review settings; provide only the target and explicitly requested overrides. Returns the complete helper-validated report.",
    parameters: autoReviewParameters,
    getExecutionTimeoutMs: (_args, lifetime) => lifetime?.parentTimeoutMs,
    async execute(_id, input, signal) {
      if (!Value.Check(autoReviewParameters, input)) {
        throw new Error(
          "Invalid Auto Review arguments. Supply a review target and only explicitly requested overrides.",
        );
      }
      const params = input;
      const operation = new AbortController();
      const budget = new AbortController();
      const budgetSeconds = params.timeoutSeconds;
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      let stalledPhase = "starting the Auto Review helper";
      const callerSignals = signal ? [signal, operation.signal] : [operation.signal];
      if (budgetSeconds !== undefined) {
        callerSignals.push(budget.signal);
      }
      const callerSignal = AbortSignal.any(callerSignals);
      const budgetExceeded =
        budgetSeconds === undefined
          ? null
          : new Promise<never>((_resolve, reject) => {
              budgetTimer = setTimeout(() => {
                const error = new Error(
                  `Auto Review exceeded its ${budgetSeconds} second timeoutSeconds budget while ${stalledPhase}. The stalled phase was aborted; retry or raise timeoutSeconds.`,
                );
                reject(error);
                budget.abort(error);
              }, budgetSeconds * 1000);
              budgetTimer.unref?.();
            });
      const work = async () => {
        let reviewerPassesCompleted = false;
        const hostDirectory = await fs.mkdtemp(
          path.join(resolvePreferredOpenClawTmpDir(), "autoreview-"),
        );
        const completeResult = (
          completed: Awaited<ReturnType<typeof python>>,
          engineFailure?: ReviewerFailure,
          model?: string,
          startup?: "python" | "native",
        ) => {
          context.assertInvocationCurrent();
          const invalidFinal =
            "Auto Review returned an invalid final report. Verify or reinstall the matching skill and retry.";
          const fail = async (
            guidance = "Auto Review did not produce a complete validated report.",
          ): Promise<never> => {
            if (completed.code === 2) {
              throw new Error(engineFailure?.summary ?? invalidFinal);
            }
            const diagnostic = [
              await reviewerDiagnostic(completed.stderr),
              engineFailure?.diagnostic,
            ]
              .filter(Boolean)
              .join("\n");
            context.assertInvocationCurrent();
            throw new Error(diagnostic || guidance);
          };
          if (!completed.stdout || ![0, 1, 2].includes(completed.code)) {
            return fail();
          }
          let result: unknown;
          try {
            result = JSON.parse(completed.stdout);
          } catch {
            return fail(invalidFinal);
          }
          if (
            startup &&
            completed.code === 2 &&
            isRecord(result) &&
            result.code === 2 &&
            result.report === null &&
            result.status === null
          ) {
            // Before pass one, an empty terminal can be a settings or Git refusal.
            // Use only fixed hints here: even parser diagnostics can quote private input.
            if (startup === "python") {
              const diagnostic = completed.stderr.slice(0, 8192);
              if (diagnostic.startsWith("autoreview incomplete: Git preflight failed (")) {
                throw new Error(
                  "Auto Review could not start Git in the sandbox. Verify that Git runs there or set AUTOREVIEW_GIT to a working trusted Git executable and retry.",
                );
              }
              if (
                diagnostic.includes(
                  "\nautoreview: error: invalid --max-priority/AUTOREVIEW_MAX_PRIORITY:",
                )
              ) {
                throw new Error(
                  "Supply maxPriority from P0 through P3, or correct AUTOREVIEW_MAX_PRIORITY in the sandbox, then retry.",
                );
              }
            }
            throw new Error(
              "Auto Review stopped before preparing a review. Check the Git target, review options and sandbox defaults. If they are correct, verify the installed skill and retry.",
            );
          }
          // Startup and incomplete outcomes can precede model work. A completed verdict
          // belongs to this caller only after all planned reviewer responses were delivered.
          if (
            completed.code !== 2 &&
            isRecord(result) &&
            result.report &&
            !reviewerPassesCompleted
          ) {
            throw new Error(
              "Auto Review ended before all reviewer passes completed. Verify or reinstall the matching skill and retry.",
            );
          }
          if (
            !isRecord(result) ||
            result.code !== completed.code ||
            !result.report ||
            ((windows || completed.code === 2) &&
              !matchesReportStatus(result.status, result.report, completed.code, model))
          ) {
            return fail();
          }
          if (completed.code === 2) {
            throw new Error(
              "Auto Review is incomplete. Retry with a smaller scope, such as a single commit.",
            );
          }
          const details = { report: result.report, status: result.status };
          const text = JSON.stringify(details);
          assertCompleteResult(text);
          return { content: [{ type: "text" as const, text }], details };
        };
        const review = async ({
          exited,
          read,
          submit,
          finish,
          stop,
          releasedPython,
        }: ReviewTransport) => {
          const readRequest = async (
            pass: number,
            activeSignal: AbortSignal,
            plan?: PreparedPass,
          ) => {
            const raw = await read(pass, activeSignal);
            return raw === undefined ? undefined : readPreparedPass(raw, params, pass, plan);
          };
          stalledPhase = "waiting for the helper to prepare pass 1";
          const first = await readRequest(1, callerSignal);
          stalledPhase = "waiting for the helper to deliver the final report";
          if (!first) {
            return completeResult(
              await finish(),
              undefined,
              undefined,
              releasedPython ? "python" : "native",
            );
          }
          return await modelExecution.run(
            { model: first.model, explicit: params.model !== undefined },
            async (scope) => {
              const revoke = () => operation.abort(scope.signal.reason);
              scope.signal.addEventListener("abort", revoke, { once: true });
              try {
                stalledPhase = "preparing the reviewer execution scope";
                scope.assertCurrent();
                const cwd = path.join(hostDirectory, "workspace");
                await fs.mkdir(cwd, { mode: 0o700 });
                const { resolveAgentConfig } =
                  await import("openclaw/plugin-sdk/agent-scope-runtime");
                scope.assertCurrent();
                const config =
                  context.getRuntimeConfig?.() ?? context.runtimeConfig ?? context.config ?? {};
                const callerTools = resolveAgentConfig(config, scope.agentId)?.tools;
                const callerOverride = {
                  agents: {
                    defaults: { systemAgent: { agentId: scope.agentId } },
                    entries: {
                      [scope.agentId]: {
                        skills: [],
                        contextInjection: "never",
                        nativeRuntimeConsent: [],
                        model: { primary: scope.model, fallbacks: [] },
                        tools: {
                          ...clearToolAllowances(callerTools?.byProvider),
                          ...(callerTools?.toolSearch ? { toolSearch: false } : {}),
                        },
                      },
                    },
                  },
                  tools: {
                    ...clearToolAllowances(config.tools?.byProvider),
                    deny: ["*"],
                    toolSearch: false,
                    codeMode: { enabled: false },
                  },
                };
                const timeoutSeconds = first.engine_timeout_seconds ?? null;
                let engineFailure: ReviewerFailure | undefined;
                for (let pass = 1; pass <= first.passes && !exited.aborted; pass++) {
                  scope.assertCurrent();
                  if (pass > 1) {
                    stalledPhase = `waiting for the helper to prepare pass ${pass}`;
                  }
                  const request = pass === 1 ? first : await readRequest(pass, scope.signal, first);
                  if (!request) {
                    break;
                  }
                  const argv = [
                    process.execPath,
                    entry,
                    "agent",
                    "exec",
                    "--json",
                    "--code-mode",
                    "direct",
                    "--message-file",
                    "-",
                    "--config-override",
                    JSON.stringify(callerOverride),
                    "--cwd",
                    cwd,
                  ];
                  if (params.model !== undefined) {
                    argv.push(`--model=${scope.model}`);
                  }
                  if (first.thinking !== null) {
                    argv.push(`--thinking=${first.thinking}`);
                  }
                  if (timeoutSeconds !== null) {
                    argv.push(
                      "--timeout",
                      first.timeout_owner === "host" ? "0" : String(Math.ceil(timeoutSeconds)),
                    );
                  }
                  scope.assertCurrent();
                  if (exited.aborted) {
                    break;
                  }
                  stalledPhase = `running reviewer pass ${pass}`;
                  const result = await runCommandWithTimeout(argv, {
                    cwd,
                    input: request.prompt,
                    signal: AbortSignal.any([scope.signal, exited]),
                    timeoutMs: timeoutSeconds === null ? undefined : timeoutSeconds * 1000,
                    env: { OPENCLAW_NO_RESPAWN: "1" },
                    outputCapture: "head",
                    maxOutputBytes: { stdout: MAX_RESULT_BYTES, stderr: 64_000 },
                    terminateOnOutputLimit: true,
                    killProcessTree: true,
                    killGraceMs: 5_000,
                    beforeInput: () => {
                      scope.assertCurrent();
                      exited.throwIfAborted();
                    },
                  }).catch((error: unknown) => {
                    if (!scope.signal.aborted && exited.aborted) {
                      return undefined;
                    }
                    throw error;
                  });
                  scope.assertCurrent();
                  if (!result || exited.aborted) {
                    break;
                  }
                  const succeeded =
                    result.code === 0 &&
                    result.termination === "exit" &&
                    !result.outputLimitExceeded &&
                    !result.stdoutTruncatedBytes &&
                    result.cleanup !== "uncertain";
                  if (!succeeded) {
                    const detail = await reviewerDiagnostic(result.stderr);
                    scope.assertCurrent();
                    const failure =
                      result.termination === "timeout"
                        ? `Reviewer process timed out after ${timeoutSeconds} seconds`
                        : "Reviewer command failed";
                    const summary = `${failure} (exit ${result.code ?? "none"}, ${result.termination}, cleanup ${result.cleanup ?? "unknown"}, output limit ${result.outputLimitExceeded ?? false}, truncated stdout ${result.stdoutTruncatedBytes ?? 0}).`;
                    engineFailure = { summary, diagnostic: `${summary} ${detail}`.trim() };
                  }
                  const response = JSON.stringify({
                    run_id: request.run_id,
                    pass,
                    prompt_sha256: request.prompt_sha256,
                    status: succeeded ? "done" : "failed",
                    output: succeeded ? result.stdout : null,
                    model: succeeded ? scope.model : null,
                  });
                  if (Buffer.byteLength(response) > MAX_RESULT_BYTES) {
                    throw new Error(
                      "Auto Review's complete engine result exceeds the exchange limit.",
                    );
                  }
                  stalledPhase = `delivering the response for reviewer pass ${pass}`;
                  try {
                    await submit(request, response, scope.signal);
                    reviewerPassesCompleted = succeeded && pass === first.passes && !engineFailure;
                  } catch (error) {
                    if (!scope.signal.aborted && exited.aborted) {
                      return completeResult(await finish(), engineFailure, scope.model);
                    }
                    if (!scope.signal.aborted && engineFailure) {
                      const submissionFailure =
                        error instanceof Error ? error.message : String(error);
                      throw new Error(
                        `${engineFailure.diagnostic}\nResponse submission failed: ${submissionFailure}`,
                        {
                          cause: error,
                        },
                      );
                    }
                    throw error;
                  }
                }
                stalledPhase = "waiting for the helper to deliver the final report";
                const completed = await finish();
                scope.assertCurrent();
                return completeResult(completed, engineFailure, scope.model);
              } finally {
                try {
                  await stop?.();
                } finally {
                  scope.signal.removeEventListener("abort", revoke);
                }
              }
            },
            callerSignal,
          );
        };
        let activeReview: ReturnType<typeof review> | undefined;
        try {
          const settings = reviewSettings(params, windows);
          context.assertInvocationCurrent();
          if (windows && runExchange) {
            stalledPhase = "verifying and starting the installed Auto Review helper";
            return await runExchange(
              {
                skillName: "autoreview",
                executable,
                args: ["guest", "stream-v1", ...helperArgs(settings, true)],
                verify: {
                  args: ["guest", "verify-stream-v1", skillRoot],
                  expectedStdout: "autoreview-stdio-v1",
                },
                signal: callerSignal,
                maxReadBytes: MAX_REPORT_BYTES,
                maxWriteBytes: MAX_RESULT_BYTES,
              },
              async (exchange) => {
                activeReview = review(createStreamTransport(exchange));
                return activeReview;
              },
            );
          }
          const directory = `/tmp/openclaw-autoreview-${randomUUID()}`;
          let helperRun: ReturnType<typeof python> | undefined;
          let nativeGuest: boolean;
          const helperSettled = new AbortController();
          const finishHelper = async () => {
            if (!helperSettled.signal.aborted) {
              operation.abort();
            }
            await helperRun?.catch((error: unknown) => {
              if (!isAbort(error, callerSignal)) {
                throw error;
              }
            });
          };
          const read = async (pass: number, activeSignal: AbortSignal) => {
            const requestSignal = AbortSignal.any([activeSignal, helperSettled.signal]);
            const reading = nativeGuest
              ? sandbox.run({
                  argv: [helper, "guest", "request", directory, String(pass)],
                  signal: requestSignal,
                  maxOutputBytes: 4_000_000,
                })
              : python(
                  waitForRequest,
                  [`${directory}/handoff/${pass}.request.json`],
                  requestSignal,
                  undefined,
                  4_000_000,
                );
            const response = await reading.catch((error: unknown) => {
              if (!activeSignal.aborted && isAbort(error, helperSettled.signal)) {
                return undefined;
              }
              throw error;
            });
            if (!response) {
              return undefined;
            }
            if (response.code !== 0) {
              throw new Error(response.stderr || "Auto Review request read failed.");
            }
            return response.stdout;
          };
          try {
            context.assertInvocationCurrent();
            const selected = await sandbox.run({
              argv: ["/bin/sh", "-c", selectGuest, "autoreview", skillRoot, helper, PYTHON],
              signal: callerSignal,
              maxOutputBytes: 4_096,
            });
            if (selected.code === 2) {
              throw new Error(
                "Auto Review is missing skill.json and could not verify the released Python helper. Reinstall the complete native skill for the sandbox OS and architecture, or install the released Python skill with /usr/bin/python3.",
              );
            }
            if (selected.code !== 0 || !["native", "python"].includes(selected.stdout)) {
              throw new Error(
                "Auto Review could not verify its installed guest helper. Install the skill for the sandbox OS and architecture.",
              );
            }
            nativeGuest = selected.stdout === "native";
            context.assertInvocationCurrent();
            stalledPhase = "capturing review changes in the sandbox helper";
            const captureArgs = nativeGuest
              ? [helper, "guest", "run", directory, ...helperArgs(settings, true)]
              : [
                  PYTHON,
                  "-I",
                  "-c",
                  runReview,
                  skillRoot,
                  helper,
                  directory,
                  "--engine",
                  "openclaw",
                  "--native-handoff",
                  `${directory}/handoff`,
                  "--json-output",
                  `${directory}/report.json`,
                  "--status-output",
                  `${directory}/status.json`,
                  ...helperArgs(settings, false),
                ];
            helperRun = sandbox.run({
              argv: [
                "/bin/sh",
                "-c",
                'export TMPDIR="$1" TMP="$1" TEMP="$1"; shift; exec "$@"',
                "autoreview-capture",
                directory,
                ...captureArgs,
              ],
              signal: callerSignal,
              maxOutputBytes: MAX_REPORT_BYTES,
            });
            void helperRun.then(
              () => {
                helperSettled.abort();
              },
              () => {
                helperSettled.abort();
              },
            );
            return await review({
              releasedPython: !nativeGuest,
              exited: helperSettled.signal,
              stop: finishHelper,
              read,
              finish: () => helperRun!,
              async submit(request, response, activeSignal) {
                const spool = `${directory}/handoff.${request.run_id}.${request.pass}.response.json`;
                const submitted = nativeGuest
                  ? await sandbox.run({
                      argv: [helper, "guest", "respond", directory, String(request.pass)],
                      signal: activeSignal,
                      input: response,
                    })
                  : await python(
                      submitResponse,
                      [skillRoot, helper, "--native-submit", `${directory}/handoff`, spool],
                      activeSignal,
                      response,
                    );
                if (submitted.code !== 0) {
                  throw new Error(
                    submitted.stderr || "Auto Review rejected the response submission.",
                  );
                }
              },
            });
          } finally {
            await finishHelper();
          }
        } finally {
          operation.abort();
          await activeReview?.catch(() => {});
          await fs.rm(hostDirectory, { recursive: true, force: true });
        }
      };
      if (!budgetExceeded) {
        return await work();
      }
      try {
        return await Promise.race([work(), budgetExceeded]);
      } finally {
        clearTimeout(budgetTimer);
      }
    },
  };
}
