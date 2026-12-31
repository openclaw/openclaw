import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { explainShellCommand } from "./command-explainer/extract.js";
import type { CommandExplanation, CommandRisk, CommandStep } from "./command-explainer/types.js";
import { planShellAuthorization, type ExecAuthorizationPlan } from "./exec-authorization-plan.js";
import { omitGatewayCredentialEnv } from "./host-env-security.js";
import type {
  ProcessExecutionBindingLevel,
  ProcessExecutionRiskSignals,
  ProcessExecutionSubjectAdapter,
  ProcessExecutionSubjectV1,
} from "./process-exec-policy-types.js";
import { hasPosixShellStartupBeforeInlineCommand } from "./shell-wrapper-resolution.js";
import {
  prepareSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "./system-run-approval-binding.js";
import { analyzeWindowsShellCommand } from "./windows-shell-command.js";

const CWD_CHANGE_COMMANDS = new Set(["cd", "pushd", "popd"]);

const PIPED_INTERPRETER_BASENAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "csh",
  "tcsh",
  "fish",
  "busybox",
  "python",
  "python3",
  "node",
  "nodejs",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "lua",
  "pwsh",
  "powershell",
  "eval",
  "source",
  ".",
  "xargs",
]);

const DYNAMIC_EXPANSION_RISKS = new Set<CommandRisk["kind"]>([
  "command-substitution",
  "process-substitution",
  "dynamic-executable",
  "dynamic-assignment",
  "dynamic-argument",
  "eval",
  "source",
  "alias",
  "function-definition",
  "line-continuation",
  "ambiguous-token-separator",
  "heredoc",
  "here-string",
  "syntax-error",
]);

const INLINE_EVAL_RISKS = new Set<CommandRisk["kind"]>([
  "inline-eval",
  "shell-wrapper",
  "shell-wrapper-through-carrier",
  "eval",
]);

const SHELL_STARTUP_ENV_KEYS = new Set(["BASH_ENV", "ENV", "ZDOTDIR", "CDPATH", "PROMPT_COMMAND"]);

function sha256Prefixed(input: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function canonicalizeForDigest(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeForDigest(entry));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (entry !== undefined) {
        out[key] = canonicalizeForDigest(entry);
      }
    }
    return out;
  }
  return value;
}

export function computeProcessExecutionSubjectDigest(
  subjectWithoutDigest: Omit<ProcessExecutionSubjectV1, "subjectDigest">,
): `sha256:${string}` {
  return sha256Prefixed(JSON.stringify(canonicalizeForDigest(subjectWithoutDigest)));
}

function normalizeExecutableBasename(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  return path.posix.basename(trimmed.replaceAll("\\", "/")).toLowerCase();
}

function hasActiveShellStartupEnv(env: Record<string, string> | undefined): boolean {
  if (!env) {
    return false;
  }
  for (const [key, value] of Object.entries(env)) {
    if (!value?.trim()) {
      continue;
    }
    const upper = key.toUpperCase();
    if (SHELL_STARTUP_ENV_KEYS.has(upper) || upper.startsWith("BASH_FUNC_")) {
      return true;
    }
  }
  return false;
}

function buildSanitizedEnvSnapshot(
  env: Record<string, string> | undefined,
  mode: "inherit" | "replace",
): { mode: "inherit" | "replace"; names: string[]; valuesDigest: `sha256:${string}` } {
  const entries = Object.entries(env ?? {}).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const names = entries.map(([key]) => key);
  const hash = createHash("sha256");
  for (const [key, value] of entries) {
    hash.update(key);
    hash.update("\0");
    hash.update(value);
    hash.update("\0");
  }
  return {
    mode,
    names,
    valuesDigest: `sha256:${hash.digest("hex")}`,
  };
}

function extractMutableFiles(
  binding: SystemRunMutableFileBinding | undefined,
): Array<{ path: string; digest: `sha256:${string}` }> | undefined {
  if (!binding) {
    return undefined;
  }
  const files = binding.operands
    .filter(
      (operand): operand is Extract<typeof operand, { kind: "mutable" }> =>
        operand.kind === "mutable",
    )
    .map((operand) => ({
      path: operand.snapshot.path,
      digest: `sha256:${operand.snapshot.sha256}` as const,
    }))
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files.length > 0 ? files : undefined;
}

function inspectAstSteps(explanation: CommandExplanation | undefined): {
  hasPipeline: boolean;
  hasCwdChange: boolean;
  hasDynamicExpansion: boolean;
  hasInlineEval: boolean;
  hasShellStartupFlags: boolean;
  hasPipedInterpreter: boolean;
} {
  if (!explanation || !explanation.ok) {
    return {
      hasPipeline: false,
      hasCwdChange: false,
      hasDynamicExpansion: true,
      hasInlineEval: false,
      hasShellStartupFlags: false,
      hasPipedInterpreter: false,
    };
  }
  const allSteps: CommandStep[] = [...explanation.topLevelCommands, ...explanation.nestedCommands];
  const hasPipeline =
    explanation.shapes.includes("pipeline") ||
    (explanation.operators?.some((op) => op.kind === "pipe" || op.kind === "stderr-pipe") ?? false);
  const hasCwdChange = allSteps.some((step) =>
    CWD_CHANGE_COMMANDS.has(normalizeExecutableBasename(step.executable)),
  );
  const hasDynamicRisk = explanation.risks.some((risk) => DYNAMIC_EXPANSION_RISKS.has(risk.kind));
  const hasDynamicStep = allSteps.some(
    (step) =>
      step.dynamicShellPayload === true ||
      step.unresolvedHandler === true ||
      step.assignment === "opaque" ||
      step.functionInvoked === true ||
      step.changedAwkPath === true,
  );
  const hasDynamicShape = explanation.shapes.some(
    (shape) =>
      shape === "subshell" ||
      shape === "if" ||
      shape === "for" ||
      shape === "while" ||
      shape === "case" ||
      shape === "background",
  );
  const hasInlineEval = explanation.risks.some((risk) => INLINE_EVAL_RISKS.has(risk.kind));
  const hasShellStartupFlags = allSteps.some((step) =>
    hasPosixShellStartupBeforeInlineCommand(step.argv),
  );
  const hasPipedInterpreter = allSteps.some(
    (step) =>
      step.pipeInput === true &&
      PIPED_INTERPRETER_BASENAMES.has(normalizeExecutableBasename(step.executable)),
  );
  return {
    hasPipeline,
    hasCwdChange,
    hasDynamicExpansion: hasDynamicRisk || hasDynamicStep || hasDynamicShape,
    hasInlineEval,
    hasShellStartupFlags,
    hasPipedInterpreter,
  };
}

export type BuildProcessExecutionSubjectParams = {
  requestId?: string;
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  adapter: ProcessExecutionSubjectAdapter;
  toolCallId?: string;
  command: string;
  shell?: string;
  argv?: string[];
  cwd?: string;
  env: Record<string, string>;
  envMode?: "inherit" | "replace";
  launchInputsPending?: boolean;
  stdin?: string | Buffer;
  limits?: { timeoutMs: number; noOutputTimeoutMs?: number; maxOutputBytes?: number };
  platform?: NodeJS.Platform;
  authorizationPlan?: ExecAuthorizationPlan | null;
  mutableFileBinding?: SystemRunMutableFileBinding;
  uncertainCwd?: boolean;
  inlineEvalHit?: boolean;
};

export type BuiltProcessExecutionSubject = {
  subject: ProcessExecutionSubjectV1;
  mutableFileBinding?: SystemRunMutableFileBinding;
  bindingFailureMessage?: string;
};

const WINDOWS_CWD_CHANGE_COMMANDS = new Set([
  "cd",
  "chdir",
  "sl",
  "set-location",
  "pushd",
  "push-location",
  "popd",
  "pop-location",
]);
const WINDOWS_INLINE_EVAL_RE =
  /(?:^|\s)(?:iex|invoke-expression)\b|\s-(?:e|ec|enc|encodedcommand)\b/i;

async function inspectWindowsShellCommand(params: {
  command: string;
  cwd?: string;
  env: Record<string, string>;
}): Promise<{
  planOk: boolean;
  hasPipeline: boolean;
  hasCwdChange: boolean;
  hasDynamicExpansion: boolean;
  hasInlineEval: boolean;
  hasShellStartupFlags: boolean;
  hasPipedInterpreter: boolean;
}> {
  const analysis = await analyzeWindowsShellCommand({
    command: params.command,
    cwd: params.cwd,
    env: params.env,
    platform: "win32",
  });
  const hasPipeline = params.command.includes("|");
  const hasInlineEval = WINDOWS_INLINE_EVAL_RE.test(params.command);
  if (!analysis.ok || analysis.segments.length === 0) {
    const [leadingCommand] = params.command.trimStart().split(/[\s;|&]/, 1);
    return {
      planOk: false,
      hasPipeline,
      hasCwdChange: WINDOWS_CWD_CHANGE_COMMANDS.has(
        normalizeExecutableBasename(leadingCommand ?? ""),
      ),
      hasDynamicExpansion: true,
      hasInlineEval,
      hasShellStartupFlags: false,
      hasPipedInterpreter: false,
    };
  }
  const hasCwdChange = analysis.segments.some((segment) =>
    WINDOWS_CWD_CHANGE_COMMANDS.has(normalizeExecutableBasename(segment.argv[0] ?? "")),
  );
  return {
    planOk: true,
    hasPipeline,
    hasCwdChange,
    hasDynamicExpansion: false,
    hasInlineEval,
    hasShellStartupFlags: false,
    hasPipedInterpreter: false,
  };
}

export async function buildProcessExecutionSubject(
  params: BuildProcessExecutionSubjectParams,
): Promise<BuiltProcessExecutionSubject> {
  const platform = params.platform ?? process.platform;
  const requestId = params.requestId ?? randomUUID();
  const env = omitGatewayCredentialEnv(params.env);

  let explanation: CommandExplanation | undefined;
  let windowsAnalysis: Awaited<ReturnType<typeof inspectWindowsShellCommand>> | undefined;
  if (!params.argv) {
    if (platform === "win32") {
      windowsAnalysis = await inspectWindowsShellCommand({
        command: params.command,
        cwd: params.cwd,
        env,
      });
    } else {
      try {
        explanation = await explainShellCommand(params.command);
      } catch {
        explanation = undefined;
      }
    }
  }

  const ast = params.argv
    ? {
        hasPipeline: false,
        hasCwdChange: CWD_CHANGE_COMMANDS.has(normalizeExecutableBasename(params.argv[0] ?? "")),
        hasDynamicExpansion: false,
        hasInlineEval: false,
        hasShellStartupFlags: hasPosixShellStartupBeforeInlineCommand(params.argv),
        hasPipedInterpreter: false,
      }
    : windowsAnalysis
      ? windowsAnalysis
      : inspectAstSteps(explanation);

  const hasShellStartupEnv = hasActiveShellStartupEnv(env) || ast.hasShellStartupFlags;

  let plan: ExecAuthorizationPlan | undefined = params.authorizationPlan ?? undefined;
  if (!params.argv && !plan && platform !== "win32") {
    plan = await planShellAuthorization({
      command: params.command,
      unknownInheritedEnv: false,
      localFileBinding: true,
      cwd: params.cwd,
      env,
      platform,
    });
  }
  const planOk = params.argv
    ? true
    : platform === "win32"
      ? Boolean(windowsAnalysis?.planOk)
      : Boolean(plan?.ok);

  let mutableFileBinding = params.mutableFileBinding;
  let mutableBindingOk = mutableFileBinding !== undefined;
  let bindingFailureMessage: string | undefined;

  if (!mutableFileBinding) {
    if (params.argv) {
      const prepared = await prepareSystemRunMutableFileBinding({
        command: { kind: "argv", argv: params.argv, shellCommand: params.command },
        cwd: params.cwd,
        env,
        platform,
      });
      if (prepared.ok) {
        mutableFileBinding = prepared.binding;
        mutableBindingOk = true;
      } else {
        bindingFailureMessage = prepared.message;
      }
    } else if (plan?.ok) {
      const segments = plan.groups.flatMap((group) =>
        group.candidates.map((candidate) => candidate.sourceSegment),
      );
      const prepared = await prepareSystemRunMutableFileBinding({
        command: { kind: "segments", segments },
        cwd: params.cwd,
        env,
        platform,
      });
      if (prepared.ok) {
        mutableFileBinding = prepared.binding;
        mutableBindingOk = true;
      } else {
        bindingFailureMessage = prepared.message;
      }
    } else {
      const prepared = await prepareSystemRunMutableFileBinding({
        command: { kind: "shell", text: params.command },
        cwd: params.cwd,
        env,
        platform,
      });
      if (prepared.ok) {
        mutableFileBinding = prepared.binding;
        mutableBindingOk = true;
      } else {
        bindingFailureMessage = prepared.message;
      }
    }
  }

  const mutableFiles = extractMutableFiles(mutableFileBinding);
  const hasScriptOperand =
    mutableFileBinding?.operands.some((operand) => !operand.executable) ?? false;
  const hasCwdChange = ast.hasCwdChange || params.uncertainCwd === true;
  const hasInlineEval = ast.hasInlineEval || params.inlineEvalHit === true;
  const hasPipeline =
    ast.hasPipeline ||
    Boolean(plan?.ok && plan.groups.some((group) => group.candidates.length > 1));

  const riskSignals: ProcessExecutionRiskSignals = {
    hasPipeline,
    hasCwdChange,
    hasDynamicExpansion: ast.hasDynamicExpansion,
    hasInlineEval,
    hasScriptOperand,
    hasShellStartupEnv,
  };

  let bindingLevel: ProcessExecutionBindingLevel;
  if (
    riskSignals.hasDynamicExpansion ||
    riskSignals.hasCwdChange ||
    riskSignals.hasShellStartupEnv ||
    riskSignals.hasInlineEval ||
    ast.hasPipedInterpreter ||
    !planOk ||
    !mutableBindingOk
  ) {
    bindingLevel = "dynamic";
  } else if (
    hasPipeline ||
    params.launchInputsPending ||
    mutableFileBinding?.operands.some((operand) => operand.kind === "identity")
  ) {
    bindingLevel = "command-only";
  } else {
    bindingLevel = "exact";
  }

  const stdinBuffer =
    params.stdin === undefined
      ? undefined
      : typeof params.stdin === "string"
        ? Buffer.from(params.stdin, "utf8")
        : params.stdin;

  const subjectCore: Omit<ProcessExecutionSubjectV1, "subjectDigest"> = {
    version: 1,
    capability: "process.exec",
    requestId,
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    origin: {
      adapter: params.adapter,
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    },
    process: params.argv
      ? { invocation: "argv", argv: [...params.argv] }
      : {
          invocation: "shell",
          shell: params.shell ?? (platform === "win32" ? "powershell.exe" : "/bin/sh"),
          command: params.command,
        },
    ...(params.cwd ? { cwd: params.cwd } : {}),
    bindingLevel,
    riskSignals,
    environment: buildSanitizedEnvSnapshot(env, params.envMode ?? "replace"),
    ...(stdinBuffer
      ? { stdin: { bytes: stdinBuffer.byteLength, digest: sha256Prefixed(stdinBuffer) } }
      : {}),
    ...(mutableFiles ? { mutableFiles } : {}),
    ...(params.limits ? { limits: { ...params.limits } } : {}),
  };

  const subject: ProcessExecutionSubjectV1 = {
    ...subjectCore,
    subjectDigest: computeProcessExecutionSubjectDigest(subjectCore),
  };

  return {
    subject,
    ...(mutableFileBinding ? { mutableFileBinding } : {}),
    ...(bindingFailureMessage ? { bindingFailureMessage } : {}),
  };
}
