import path from "node:path";
import { splitShellArgs } from "../utils/shell-argv.js";
import { segmentsForInspection } from "./command-analysis/risks.js";
import { isEnvAssignmentToken } from "./command-carriers.js";
import { sha256Hex } from "./crypto-digest.js";
import { isDispatchWrapperExecutable } from "./dispatch-wrapper-resolution.js";
import type { ExecCommandSegment } from "./exec-approvals-analysis.js";
import type {
  SystemRunApprovalBinding,
  SystemRunApprovalFileOperand,
  SystemRunApprovalPlan,
} from "./exec-approvals-core.js";
import { analyzeArgvCommand } from "./exec-argv-analysis.js";
import { planShellAuthorization, resolveShellScriptPath } from "./exec-authorization-plan.js";
import { hasUnquotedShellExpansionSource } from "./exec-authorization-risks.js";
import {
  bindSandboxProfile,
  isPosixScriptShell,
  isTransparentEnv,
  isSystemLauncherTarget,
  realpathForExec,
  resolveExternalLauncher,
  resolveExternalLaunchers,
  resolveCommandResolutionFromArgv,
  type ShellLauncher,
} from "./exec-command-resolution.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { normalizeHostOverrideEnvVarKey } from "./host-env-security.js";
import { resolveEnvironmentValue } from "./process-env.js";
import { resolvePowerShellInvocation } from "./shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  hasPosixShellStartupBeforeInlineCommand,
} from "./shell-wrapper-resolution.js";
import { extractShellCommandFromArgv } from "./system-run-command.js";
import { snapshotFileOperandAtPath } from "./system-run-file-snapshot.js";
import {
  APPROVAL_UNBOUND_LAUNCHER_MESSAGE,
  isSystemRunCommandTextBoundInterpreterInvocation,
  PROGRAM_SEARCH_DENIED,
  UNBOUND_INTERPRETER,
  resolveMutableShellStep,
  resolveSystemRunMutableFileOperandTarget,
  unwrapArgvForMutableOperand,
  type SystemRunBindingFailure,
} from "./system-run-mutable-file-operand.js";
import {
  looksLikeExplicitPathToken,
  pathLooksMutableForShellPayload,
} from "./system-run-mutable-file-policy.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";
import {
  hasLiteralShellWords,
  hasPosixShellStartupEnvironment,
  isAmbiguousShellScriptPath,
  resolvePosixShellScriptOperand,
} from "./system-run-shell-file-operand.js";
import { getWindowsPowerShellExePath } from "./windows-install-roots.js";
import {
  analyzeWindowsShellCommand,
  isDirectWindowsShellPayload,
  isLiteralWindowsDispatch,
  isNodeCmdTransport,
} from "./windows-shell-command.js";

export const APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval script operand changed before execution";
export const APPROVAL_CWD_CHANGE_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind commands after cwd changes";
export const APPROVAL_EXECUTABLE_LOOKUP_DENIED_MESSAGE =
  "approval cannot safely bind executable lookup after PATH changes. Remove the PATH change or use absolute paths for every executable in the chain.";
const UNBOUND_LOOKUP = {
  ok: false,
  message: "SYSTEM_RUN_DENIED: " + APPROVAL_EXECUTABLE_LOOKUP_DENIED_MESSAGE,
} as const;
const APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind this command";
const APPROVAL_SHELL_PIPELINE_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind shell pipelines";

export function formatSystemRunBindingRecovery(message: string): string | undefined {
  if (message === APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE) {
    return "Approval can bind only simple commands. Retry as separate simple commands, one call each if needed, without loops, conditionals, subshells, background jobs, `$VAR`, `$(...)` or backtick expansion, redirects or heredocs.";
  }
  if (message === APPROVAL_SHELL_PIPELINE_DENIED_MESSAGE) {
    return "Retry as separate simple commands without pipes; run a script file directly instead of piping it into a shell.";
  }
  return undefined;
}

type NormalizedSystemRunEnvEntry = [key: string, value: string];

function normalizeSystemRunEnvEntries(env: unknown): NormalizedSystemRunEnvEntry[] {
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    return [];
  }
  const entries: NormalizedSystemRunEnvEntry[] = [];
  for (const [rawKey, rawValue] of Object.entries(env)) {
    if (typeof rawValue !== "string") {
      continue;
    }
    const key = normalizeHostOverrideEnvVarKey(rawKey);
    if (!key) {
      continue;
    }
    entries.push([key, rawValue]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return entries;
}

export function buildSystemRunApprovalEnvBinding(env: unknown): {
  envHash: string | null;
  envKeys: string[];
} {
  const entries = normalizeSystemRunEnvEntries(env);
  return {
    envHash: entries.length === 0 ? null : sha256Hex(JSON.stringify(entries)),
    envKeys: entries.map(([key]) => key),
  };
}

export function buildSystemRunApprovalBinding(params: {
  argv: unknown;
  cwd?: unknown;
  agentId?: unknown;
  sessionKey?: unknown;
  env?: unknown;
}): { binding: SystemRunApprovalBinding; envKeys: string[] } {
  const envBinding = buildSystemRunApprovalEnvBinding(params.env);
  return {
    binding: {
      argv: normalizeStringArray(params.argv),
      cwd: readNonBlankString(params.cwd) ?? null,
      agentId: normalizeNonEmptyString(params.agentId),
      sessionKey: normalizeNonEmptyString(params.sessionKey),
      envHash: envBinding.envHash,
    },
    envKeys: envBinding.envKeys,
  };
}

function argvMatches(expectedArgv: string[], actualArgv: string[]): boolean {
  if (expectedArgv.length === 0 || expectedArgv.length !== actualArgv.length) {
    return false;
  }
  for (let i = 0; i < expectedArgv.length; i += 1) {
    if (expectedArgv[i] !== actualArgv[i]) {
      return false;
    }
  }
  return true;
}

export type SystemRunApprovalMatchResult =
  | { ok: true }
  | {
      ok: false;
      code: "APPROVAL_REQUEST_MISMATCH" | "APPROVAL_ENV_BINDING_MISSING" | "APPROVAL_ENV_MISMATCH";
      message: string;
      details?: Record<string, unknown>;
    };

type SystemRunApprovalMismatch = Extract<SystemRunApprovalMatchResult, { ok: false }>;

const APPROVAL_REQUEST_MISMATCH_MESSAGE = "approval id does not match request";

function requestMismatch(details?: Record<string, unknown>): SystemRunApprovalMatchResult {
  return {
    ok: false,
    code: "APPROVAL_REQUEST_MISMATCH",
    message: APPROVAL_REQUEST_MISMATCH_MESSAGE,
    details,
  };
}

export function matchSystemRunApprovalBinding(params: {
  expected: SystemRunApprovalBinding;
  actual: SystemRunApprovalBinding;
  actualEnvKeys: string[];
}): SystemRunApprovalMatchResult {
  if (
    !argvMatches(params.expected.argv, params.actual.argv) ||
    params.expected.cwd !== params.actual.cwd ||
    params.expected.agentId !== params.actual.agentId ||
    params.expected.sessionKey !== params.actual.sessionKey
  ) {
    return requestMismatch();
  }
  if (!params.expected.envHash) {
    if (params.actual.envHash || params.actualEnvKeys.length > 0) {
      return {
        ok: false,
        code: "APPROVAL_ENV_BINDING_MISSING",
        message: "approval id missing env binding for requested env overrides",
        details: { envKeys: params.actualEnvKeys },
      };
    }
    return { ok: true };
  }
  if (params.expected.envHash !== params.actual.envHash) {
    return {
      ok: false,
      code: "APPROVAL_ENV_MISMATCH",
      message: "approval id env binding mismatch",
      details: {
        envKeys: params.actualEnvKeys,
        expectedEnvHash: params.expected.envHash,
        actualEnvHash: params.actual.envHash,
      },
    };
  }
  return { ok: true };
}

export function missingSystemRunApprovalBinding(params: {
  actualEnvKeys: string[];
}): SystemRunApprovalMatchResult {
  return requestMismatch({
    envKeys: params.actualEnvKeys,
  });
}

export function toSystemRunApprovalMismatchError(params: {
  runId: string;
  match: SystemRunApprovalMismatch;
}): { ok: false; message: string; details: Record<string, unknown> } {
  return {
    ok: false,
    message: params.match.message,
    details: Object.assign({ code: params.match.code, runId: params.runId }, params.match.details),
  };
}

export async function resolveMutableFileOperandSnapshot(
  params: {
    argv: string[];
    env?: NodeJS.ProcessEnv;
    cwd: string | undefined;
    shellCommand: string | null;
    expansions?: ReadonlySet<number>;
    separateExecutableBinding?: boolean;
  },
  unwrapped = unwrapArgvForMutableOperand(params.argv),
): Promise<
  | {
      ok: true;
      snapshot: SystemRunApprovalFileOperand | null;
      programFile?: string;
      wrappedFile?: SystemRunApprovalFileOperand;
    }
  | SystemRunBindingFailure
> {
  const target = await resolveSystemRunMutableFileOperandTarget(params, unwrapped);
  if (!target.ok || target.argvIndex === null) {
    if (
      params.shellCommand?.includes("\n") &&
      (target.ok || target.reason === "unsupported-command-shape")
    ) {
      const plan = await planShellAuthorization({
        command: params.shellCommand,
        shellArgv: params.argv,
        cwd: params.cwd,
        env: params.env,
      });
      const commands = plan.ok
        ? plan.groups.flatMap((group) =>
            group.candidates.map((candidate) => candidate.sourceSegment),
          )
        : plan.inspection;
      const segments = Array.isArray(commands) ? segmentsForInspection(commands) : [];
      if (segments.some((segment) => segment.shellBinding === "changed-path")) {
        return UNBOUND_LOOKUP;
      }
      if (!target.ok || segments.length === 0) {
        return target.ok ? UNBOUND_INTERPRETER : target;
      }
      for (const segment of segments) {
        const nested = await resolveSystemRunMutableFileOperandTarget({
          argv: segment.resolution?.effectiveArgv ?? segment.argv,
          env: params.env,
          cwd: params.cwd,
          shellCommand: null,
        });
        if (!nested.ok || nested.argvIndex !== null) {
          return UNBOUND_INTERPRETER;
        }
      }
    }
    return target.ok ? { ok: true, snapshot: null } : target;
  }
  const filePath =
    (params.expansions?.values().next().value ?? Infinity) <= target.argvIndex
      ? undefined
      : target.powerShellFile
        ? path.resolve(params.cwd ?? process.cwd(), target.powerShellFile)
        : await resolveShellScriptPath(
            target.programFile ?? params.argv[target.argvIndex],
            params.cwd,
          );
  if (!filePath) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  const file = await snapshotFileOperandAtPath({ argvIndex: target.argvIndex, filePath });
  if (file.ok && target.programFile) {
    return { ...file, programFile: target.programFile };
  }
  if (!file.ok || !target.powerShellFile) {
    return file;
  }
  if (params.separateExecutableBinding && !target.consoleFile) {
    return file;
  }
  const { segments } = await analyzeArgvCommand(params);
  const launch = await prepareSystemRunExecutableIdentityBinding({
    segments,
    cwd: params.cwd,
    env: params.env,
    shellCommand: false,
  });
  if (!launch.ok) {
    return launch;
  }
  const primary = segments[0]?.resolution?.execution;
  const receiver =
    primary?.rawExecutable === target.powerShellReceiver
      ? primary?.resolvedRealPath
      : launch.binding.operands.find((operand) => operand.argv[0] === target.powerShellReceiver)
          ?.snapshot.path;
  if (!receiver) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (target.consoleFile) {
    if (receiver.toLowerCase() !== getWindowsPowerShellExePath().toLowerCase()) {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: use the installed Windows PowerShell executable with -PSConsoleFile",
      };
    }
    const consoleFile = await snapshotFileOperandAtPath({
      argvIndex: target.consoleFile.argvIndex,
      filePath: path.resolve(params.cwd ?? process.cwd(), target.consoleFile.token),
    });
    if (!consoleFile.ok) {
      return consoleFile;
    }
    file.snapshot.sha256 = sha256Hex(JSON.stringify([file.snapshot.sha256, consoleFile.snapshot]));
    if (params.separateExecutableBinding) {
      return file;
    }
  }
  const identities = launch.binding.operands.map((operand) =>
    segments[0]?.resolution?.dispatch &&
    operand.executable &&
    operand.invocationPath !== operand.snapshot.path
      ? [operand.invocationPath, operand.snapshot]
      : operand.snapshot,
  );
  return {
    ok: true,
    ...(process.platform === "win32" ? {} : { wrappedFile: file.snapshot }),
    snapshot: {
      ...file.snapshot,
      sha256: sha256Hex(JSON.stringify([file.snapshot.sha256, identities])),
    },
  };
}

function isPowerShellCommand(argv: string[]): boolean {
  const invocation = resolvePowerShellInvocation(argv);
  return invocation?.kind === "inline" && invocation.rest;
}

export async function resolvePreparedFileOperandSnapshot(
  params: Parameters<typeof resolveMutableFileOperandSnapshot>[0],
  unwrapped = unwrapArgvForMutableOperand(params.argv),
): Promise<
  | {
      ok: true;
      snapshot: SystemRunApprovalFileOperand | null;
      wrappedFile?: SystemRunApprovalFileOperand | null;
      programFile?: string;
      literalWindowsDispatch?: true;
    }
  | SystemRunBindingFailure
> {
  const command = params.argv[4];
  if (process.platform === "win32" && command && isNodeCmdTransport(params.argv, command)) {
    const analysis = await analyzeWindowsShellCommand({ ...params, command });
    const segment = analysis.segments[0];
    if (segment && isLiteralWindowsDispatch(command, segment, params.argv)) {
      const payload = await resolvePreparedFileOperandSnapshot({
        ...params,
        argv: segment.argv,
        shellCommand: extractShellCommandFromArgv(segment.argv),
      });
      if (!payload.ok) {
        return payload;
      }
      return payload.snapshot
        ? {
            ok: true,
            literalWindowsDispatch: true,
            snapshot: { ...payload.snapshot, argvIndex: 4 },
          }
        : { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
  }
  const file = await resolveMutableFileOperandSnapshot(params, unwrapped);
  if (!file.ok || !isDispatchWrapperExecutable(params.argv[0] ?? "")) {
    return file;
  }
  if (file.snapshot && unwrapped.powerShell?.kind === "file" && !unwrapped.opaqueMultiplexerSeen) {
    return file;
  }
  const resolution = await resolveCommandResolutionFromArgv(
    params.argv,
    params.cwd,
    params.env,
    process.platform,
    { literalArgv: true, useCache: false },
  );
  if (!resolution?.dispatch || (resolution.policyBlocked && resolution.blockedWrapper !== "env")) {
    return file;
  }
  const first = resolution.dispatch[0];
  const scriptShell =
    resolution.blockedWrapper === "env" && file.snapshot
      ? unwrapped.argv[0]
      : resolution.execution.rawExecutable;
  if (
    resolution.dispatch.length === 1 &&
    first &&
    isPosixScriptShell(scriptShell ?? "") &&
    (await isTransparentEnv(first))
  ) {
    return file;
  }
  const launcher = first?.resolvedRealPath;
  if (!launcher && !file.snapshot) {
    return file;
  }
  const prepared = await prepareSystemRunExecutableIdentityBinding({
    ...params,
    segments: [{ raw: "", argv: params.argv, resolution }],
    shellCommand: false,
  });
  if (!prepared.ok) {
    return prepared;
  }
  const { operands } = prepared.binding;
  if (!launcher || operands.length < resolution.dispatch.length + 1) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  let payloadSegments: readonly ExecCommandSegment[] = [];
  if (
    params.shellCommand &&
    isPosixScriptShell(resolution.execution.rawExecutable) &&
    !hasPosixShellStartupBeforeInlineCommand(params.argv)
  ) {
    const plan = await planShellAuthorization({
      command: params.shellCommand,
      shellArgv: resolution.effectiveArgv,
      cwd: params.cwd,
      env: params.env,
    });
    if (plan.ok) {
      const commands = plan.groups.flatMap((group) =>
        group.candidates.map((candidate) => candidate.sourceSegment),
      );
      payloadSegments = segmentsForInspection(commands);
    }
  } else if (
    process.platform === "win32" &&
    params.shellCommand &&
    isPowerShellCommand(resolution.effectiveArgv ?? []) &&
    isDirectWindowsShellPayload(params.shellCommand)
  ) {
    const analysis = await analyzeWindowsShellCommand({ ...params, command: params.shellCommand });
    payloadSegments = analysis.segments;
  }
  if (payloadSegments.length) {
    const payload = await prepareSystemRunExecutableIdentityBinding({
      ...params,
      segments: payloadSegments,
      shellCommand: true,
    });
    if (!payload.ok) {
      return payload;
    }
    operands.push(...payload.binding.operands);
  }
  const script = file.snapshot;
  const childIndex = params.argv.length - (resolution.effectiveArgv?.length ?? 0);
  const positions = operands.map((operand) => ({
    invocation: operand.executable ? operand.invocationPath : undefined,
    path: operand.snapshot.path,
    sha256: operand.snapshot.sha256,
    profile: operand.profile?.profileArgPattern,
  }));
  if (script?.argvIndex === childIndex) {
    const child = positions[resolution.dispatch.length];
    if (child?.path !== script.path || (child.sha256 && child.sha256 !== script.sha256)) {
      return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
    }
    child.sha256 = script.sha256;
  } else if (script) {
    positions.push({
      invocation: undefined,
      path: script.path,
      sha256: script.sha256,
      profile: undefined,
    });
  }
  return {
    ...file,
    wrappedFile: script,
    snapshot: {
      argvIndex: script?.argvIndex ?? 0,
      path: script?.path ?? launcher,
      sha256: sha256Hex(JSON.stringify(positions)),
    },
  };
}

export async function revalidateApprovedMutableFileOperand(params: {
  snapshot: SystemRunApprovalFileOperand;
  env?: NodeJS.ProcessEnv;
  argv: string[];
  cwd: string | undefined;
}): Promise<boolean> {
  const current = await resolvePreparedFileOperandSnapshot({
    env: params.env,
    argv: params.argv,
    cwd: params.cwd,
    shellCommand: isDispatchWrapperExecutable(params.argv[0] ?? "")
      ? extractShellCommandFromArgv(params.argv)
      : null,
  });
  return (
    current.ok &&
    current.snapshot?.argvIndex === params.snapshot.argvIndex &&
    current.snapshot.path === params.snapshot.path &&
    current.snapshot.sha256 === params.snapshot.sha256
  );
}

export type SystemRunMutableFileBinding = {
  commands: string[][];
  operands: Array<
    {
      argv: string[];
      pathSearch?: { path?: string; pathExt?: string };
      profile?: ShellLauncher;
    } & (
      | {
          kind: "mutable";
          snapshot: SystemRunApprovalFileOperand;
          executable?: never;
          /** Script named by a login-shell payload; new prompts pin it, saved grants predate it. */
          loginShellPayload?: true;
        }
      | {
          kind: "mutable";
          snapshot: SystemRunApprovalFileOperand;
          executable: true;
          literalArgv: boolean;
          invocationPath: string;
        }
      | {
          kind: "identity";
          snapshot: { argvIndex: number; path: string; sha256?: never };
          executable: true;
          literalArgv: boolean;
          invocationPath: string;
        }
    )
  >;
};

type SystemRunMutableFileBindingCommand =
  | { kind: "argv"; argv: string[]; shellCommand?: string | null }
  | { kind: "segments"; segments: ExecCommandSegment[]; shellCommand?: boolean }
  | { kind: "shell"; text: string };

type SystemRunMutableFileBindingResult =
  | { ok: true; binding: SystemRunMutableFileBinding }
  | SystemRunBindingFailure;

const SHELL_CWD_MUTATORS = new Set(["cd", "chdir", "popd", "pushd"]);
const SHELL_BUILTIN_DISPATCHERS = new Set(["builtin", "command"]);

function bindingCommand(segment: ExecCommandSegment): BindingCommand {
  const argv = segment.resolution?.effectiveArgv;
  if (segment.shellBinding !== "dispatch" || !argv) {
    return segment;
  }
  const offset = segment.argv.length - argv.length;
  return {
    argv,
    firstExpansion:
      segment.firstExpansion === undefined ? undefined : segment.firstExpansion - offset,
  };
}

async function resolveCompoundLoginPayload(
  command: string,
  shellArgv: string[],
  zsh: boolean,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[] | null> {
  const expanded = hasUnquotedShellExpansionSource(command, zsh);
  if (!expanded && !command.includes("=")) {
    return [];
  }
  const plan = await planShellAuthorization({ command, shellArgv, cwd, env });
  if (!plan.ok) {
    if (plan.reason !== "dynamic-assignment") {
      return expanded ? null : [];
    }
    if (!plan.loginOperand || expanded) {
      return null;
    }
    const operand = bindingCommand(plan.loginOperand);
    return operand.shellBinding ? null : operand.argv;
  }
  const candidates = plan.groups.flatMap((group) => group.candidates);
  for (const { sourceSegment, sourceStep } of candidates) {
    const { argv, firstExpansion, shellBinding } = bindingCommand(sourceSegment);
    const expands = hasUnquotedShellExpansionSource(sourceSegment.raw, zsh);
    if (!expands && !sourceStep.assignmentContext) {
      continue;
    }
    if (
      expands &&
      (shellBinding ||
        hasUnquotedShellExpansionSource(argv[0] ?? "", zsh) ||
        resolveExecWrapperTrustPlan(argv).dispatchChain?.length !== 1)
    ) {
      return null;
    }
    const target = await resolveSystemRunMutableFileOperandTarget({
      argv,
      cwd,
      env,
      shellCommand: null,
    });
    if (!target.ok) {
      if (
        !expands &&
        target.reason === "unsupported-command-shape" &&
        isSystemRunCommandTextBoundInterpreterInvocation(argv)
      ) {
        continue;
      }
      return null;
    }
    if (target.argvIndex !== null) {
      if (expands && (firstExpansion ?? 0) <= target.argvIndex) {
        return null;
      }
      return candidates.length === 1 && !shellBinding ? argv : null;
    }
  }
  return [];
}

type BindingCommand = Pick<ExecCommandSegment, "argv" | "firstExpansion" | "shellBinding">;

async function prepareMutableFileBindingsForArgv(params: {
  commands: readonly BindingCommand[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand?: string | null;
  allowCommandTextBinding?: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  const commands: string[][] = [];
  const unique = new Map<string, BindingCommand>();
  for (const command of params.commands) {
    const key = JSON.stringify(command.argv);
    const previous = unique.get(key);
    if (!previous || (command.firstExpansion ?? Infinity) < (previous.firstExpansion ?? Infinity)) {
      unique.set(key, command);
    }
  }
  for (const { argv, firstExpansion } of unique.values()) {
    commands.push([...argv]);
    const shellCommand = params.shellCommand ?? extractShellCommandFromArgv(argv);
    const prepared = await resolveMutableFileOperandSnapshot({
      argv,
      separateExecutableBinding: true,
      expansions: firstExpansion === undefined ? undefined : new Set([firstExpansion]),
      env: params.env,
      cwd: params.cwd,
      shellCommand,
    });
    if (!prepared.ok) {
      if (
        params.allowCommandTextBinding !== false &&
        prepared.reason === "unsupported-command-shape" &&
        isSystemRunCommandTextBoundInterpreterInvocation(argv)
      ) {
        continue;
      }
      return prepared;
    }
    if (prepared.snapshot) {
      operands.push({ kind: "mutable", argv: [...argv], snapshot: prepared.snapshot });
    } else if (shellCommand === null && hasPosixShellStartupBeforeInlineCommand(argv)) {
      const text = extractShellWrapperInlineCommand(argv) ?? "";
      const zsh =
        /[=#^]/u.test(text) &&
        path.basename(resolveExecWrapperTrustPlan(argv).argv[0] ?? "") === "zsh";
      const expansions = new Set<number>();
      const expanded = (index: number) => {
        expansions.add(index);
      };
      const payloadArgv =
        splitShellArgs(text, {
          rejectShellSyntax: true,
          onUnquotedTilde: expanded,
          onUnquotedZshExpansion: zsh ? expanded : undefined,
          onUnquotedGlob: expanded,
        }) ?? (await resolveCompoundLoginPayload(text, argv, zsh, params.cwd, params.env));
      if (!payloadArgv) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      if (payloadArgv.length && expansions.size) {
        const payloadExpansion = expansions.values().next().value ?? Infinity;
        const plan = resolveExecWrapperTrustPlan(payloadArgv);
        if (
          isEnvAssignmentToken(payloadArgv[0] ?? "") ||
          !plan.dispatchChain?.every(
            (args) => payloadExpansion > payloadArgv.length - args.length,
          ) ||
          plan.argv.length !== unwrapArgvForMutableOperand(payloadArgv).argv.length
        ) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
      }
      let bindingArgv = payloadArgv;
      if (SHELL_BUILTIN_DISPATCHERS.has(payloadArgv[0] ?? "") || payloadArgv[0] === "exec") {
        const plan = resolveExecWrapperTrustPlan(payloadArgv);
        if (
          plan.policyBlocked ||
          !plan.wrapperChain.every((name) => SHELL_BUILTIN_DISPATCHERS.has(name) || name === "exec")
        ) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        bindingArgv = plan.argv;
      }
      const payload = bindingArgv.length
        ? await resolveMutableFileOperandSnapshot({
            argv: bindingArgv,
            env: params.env,
            cwd: params.cwd,
            shellCommand: null,
            expansions,
          })
        : null;
      if (payload && !payload.ok && payload.reason !== "unsupported-command-shape") {
        return payload;
      }
      if (payload?.ok && payload.snapshot) {
        operands.push({
          kind: "mutable",
          argv: bindingArgv,
          snapshot: payload.snapshot,
          loginShellPayload: true,
        });
      }
    }
  }
  return {
    ok: true,
    binding: { commands, operands },
  };
}

async function prepareMutableFileBindingsForSegments(params: {
  segments: ExecCommandSegment[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shellCommand?: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  if (params.segments.length === 0) {
    return {
      ok: false,
      message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE,
    };
  }
  const ordinaryCommands: BindingCommand[] = [];
  const segments = segmentsForInspection(params.segments);
  if (segments.some((segment) => segment.shellBinding === "changed-path")) {
    return UNBOUND_LOOKUP;
  }
  for (const [index, segment] of segments.entries()) {
    const step = params.shellCommand === false ? undefined : resolveMutableShellStep(segment.argv);
    const shell = step && isPosixScriptShell(step.executable) ? step : undefined;
    const effectiveArgv =
      step && (shell || step.policyArgv === segment.argv)
        ? step.argv
        : unwrapArgvForMutableOperand(segment.argv).argv;
    if (step?.blockedCommand === "unbound") {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: approval cannot safely bind command dispatch. Retry the intended executable directly by absolute path with an explicit working directory. No approval request was created.",
      };
    }
    if (shell && !hasLiteralShellWords(segment, shell)) {
      return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
    }
    const executableIndex = SHELL_BUILTIN_DISPATCHERS.has(effectiveArgv[0]?.trim() ?? "") ? 1 : 0;
    const executable = effectiveArgv[executableIndex]?.trim() ?? "";
    if (
      hasPosixShellStartupEnvironment({
        argv: segment.argv,
        executable,
        env: params.env,
        parsedPayload: segment.shellBinding === "parsed",
      })
    ) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup environment",
      };
    }
    if (executable === "." || executable === "source") {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell source operands",
      };
    }
    if (SHELL_CWD_MUTATORS.has(executable) && index < segments.length - 1) {
      return {
        ok: false,
        message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE,
      };
    }
    const resolvedExecutable =
      segment.resolution?.execution.resolvedRealPath ?? segment.resolution?.execution.resolvedPath;
    if (
      executable &&
      step?.blockedCommand !== "lookup" &&
      !looksLikeExplicitPathToken(executable) &&
      segment.resolution &&
      !resolvedExecutable
    ) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires a resolved executable",
      };
    }
    if (segment.shellBinding === "program-search") {
      return PROGRAM_SEARCH_DENIED;
    }
    if (segment.shellBinding === "unverified") {
      return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
    }
    if (segment.shellBinding === "parsed") {
      const payload = await resolveSystemRunMutableFileOperandTarget({
        argv: segment.argv,
        cwd: params.cwd,
        shellCommand: null,
        parsedPayload: true,
      });
      if (!payload.ok) {
        return payload;
      }
      if (payload.argvIndex !== null) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
    } else {
      ordinaryCommands.push(shell ? { argv: shell.policyArgv } : bindingCommand(segment));
    }
  }
  const ordinary = await prepareMutableFileBindingsForArgv({
    commands: ordinaryCommands,
    env: params.env,
    cwd: params.cwd,
  });
  if (!ordinary.ok) {
    return ordinary;
  }
  const executables = await prepareSystemRunExecutableIdentityBinding({
    ...params,
    segments,
    shellCommand: params.shellCommand ?? true,
  });
  if (!executables.ok) {
    return executables;
  }
  return {
    ok: true,
    binding: {
      commands: ordinary.binding.commands,
      operands: [...ordinary.binding.operands, ...executables.binding.operands],
    },
  };
}

export async function prepareSystemRunExecutableIdentityBinding(params: {
  segments: readonly ExecCommandSegment[];
  reviewedNodePlan?: SystemRunApprovalPlan | null;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  for (const segment of params.segments) {
    if (segment.shellBinding === "changed-path") {
      return UNBOUND_LOOKUP;
    }
    const launchers =
      segment.resolution?.shellLaunch?.launchers ??
      (!segment.shellWrapper &&
      (!segment.sourceArgv ||
        (segment.sourceArgv.length === segment.argv.length &&
          segment.sourceArgv.every((arg, i) => arg === segment.argv[i])))
        ? segment.resolution?.dispatch
        : undefined) ??
      (
        await resolveExternalLaunchers({
          ...params,
          argv: segment.sourceArgv ?? segment.argv,
          wrapperArgv: segment.shellWrapper?.argv,
        })
      ).launchers;
    const external = [...launchers];
    const effective = segment.resolution?.blockedWrapper && segment.resolution.effectiveArgv;
    const invocation = effective ? unwrapArgvForMutableOperand(effective) : undefined;
    if (invocation?.uncertainCwd) {
      return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
    }
    if (invocation?.unboundLauncher) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    const powerShellFile = invocation?.powerShell?.kind === "file";
    let primary = powerShellFile ? undefined : segment.resolution?.execution;
    const selectedEnv =
      invocation?.launchers.length &&
      segment.resolution?.blockedWrapper === "env" &&
      segment.resolution.dispatch?.at(-1)?.argv.length === effective?.length;
    if (
      invocation &&
      (selectedEnv || powerShellFile || isPosixScriptShell(invocation.argv[0] ?? ""))
    ) {
      const innerLaunchers = invocation.launchers.slice(1);
      const wrapper = segment.resolution?.blockedWrapper;
      const reviewed = params.reviewedNodePlan;
      const script =
        reviewed?.mutableFileOperand && !params.shellCommand && !powerShellFile
          ? resolvePosixShellScriptOperand(
              invocation.argv,
              normalizeExecutableToken(invocation.argv[0] ?? ""),
            )
          : null;
      const prefix = reviewed && effective ? reviewed.argv.length - effective.length : -1;
      const inspectedShell =
        reviewed &&
        !powerShellFile &&
        (wrapper === "flock" || wrapper === "time") &&
        (params.shellCommand ||
          (prefix >= 0 &&
            effective &&
            effective.every((arg, offset) => reviewed.argv[prefix + offset] === arg) &&
            ((invocation.inspectedPayload && reviewed.mutableFileOperand) ||
              (script &&
                reviewed.mutableFileOperand?.argvIndex ===
                  prefix + invocation.baseIndex + script.index))));
      if (
        !inspectedShell &&
        (wrapper !== "env" ||
          (isPosixScriptShell(invocation.argv[0] ?? "") &&
            params.shellCommand &&
            innerLaunchers.length > 0))
      ) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      for (const name of innerLaunchers) {
        const launcher = await resolveExternalLauncher([name], params);
        if (
          inspectedShell &&
          (!launcher.resolvedPath ||
            !launcher.resolvedRealPath ||
            !(await isSystemLauncherTarget(launcher.resolvedPath, launcher.resolvedRealPath)))
        ) {
          return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
        }
        external.push(launcher);
      }
      const receiver = await resolveExternalLauncher(invocation.argv, params);
      if (selectedEnv) {
        primary = receiver;
      } else {
        external.push(receiver);
      }
    }
    for (const [index, execution] of [...external, primary].entries()) {
      if (!execution) {
        continue;
      }
      const resolvedExecutable = execution.resolvedRealPath ?? execution.resolvedPath;
      if (!resolvedExecutable) {
        if (execution === primary && !isPosixScriptShell(execution.rawExecutable)) {
          continue;
        }
        return {
          ok: false,
          message:
            execution === primary || execution.rawExecutable.startsWith("~")
              ? "SYSTEM_RUN_DENIED: the launcher path is ambiguous or unresolved. Retry with the intended absolute executable path and an explicit working directory. No approval request was created."
              : "SYSTEM_RUN_DENIED: approval requires a resolved executable",
        };
      }
      if (await isAmbiguousShellScriptPath(execution.rawExecutable, params.cwd)) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      const invocationPath = path.resolve(
        params.cwd ?? process.cwd(),
        execution.resolvedPath ?? resolvedExecutable,
      );
      let realPath: string;
      try {
        realPath = execution.resolvedRealPath ?? (await realpathForExec(resolvedExecutable));
      } catch {
        return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
      }
      const pathSearch = !looksLikeExplicitPathToken(execution.rawExecutable)
        ? {
            path:
              resolveEnvironmentValue(params.env, "PATH") ??
              resolveEnvironmentValue(process.env, "PATH") ??
              "",
            pathExt:
              resolveEnvironmentValue(params.env, "PATHEXT") ??
              resolveEnvironmentValue(process.env, "PATHEXT") ??
              ".EXE;.CMD;.BAT;.COM",
          }
        : undefined;
      const launcher = external[index];
      if (launcher && !(await bindSandboxProfile(launcher, params.cwd))) {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: check the selected sandbox profile file and read access before approval",
        };
      }
      const identity = {
        ...(launcher?.profileArgPattern ? { profile: launcher } : {}),
        executable: true as const,
        literalArgv: !params.shellCommand,
        argv:
          execution === segment.resolution?.execution
            ? [...segment.argv]
            : [execution.rawExecutable],
        invocationPath,
        pathSearch,
      };
      if (await pathLooksMutableForShellPayload(resolvedExecutable)) {
        const snapshot = await snapshotFileOperandAtPath({ argvIndex: 0, filePath: realPath });
        if (!snapshot.ok) {
          return snapshot;
        }
        operands.push({ ...identity, kind: "mutable", snapshot: snapshot.snapshot });
      } else {
        operands.push({
          ...identity,
          kind: "identity",
          snapshot: { argvIndex: 0, path: realPath },
        });
      }
    }
  }
  return { ok: true, binding: { commands: [], operands } };
}

export async function prepareSystemRunMutableFileBinding(params: {
  command: SystemRunMutableFileBindingCommand;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<SystemRunMutableFileBindingResult> {
  if (params.command.kind === "argv") {
    return await prepareMutableFileBindingsForArgv({
      commands: [params.command],
      env: params.env,
      cwd: params.cwd,
      shellCommand: params.command.shellCommand,
      allowCommandTextBinding: false,
    });
  }
  if (params.command.kind === "segments") {
    return await prepareMutableFileBindingsForSegments({
      segments: params.command.segments,
      cwd: params.cwd,
      env: params.env,
      shellCommand: params.command.shellCommand,
    });
  }

  const commandText = params.command.text.trim();
  if (!commandText) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a command binding",
    };
  }
  if (params.env?.BASH_ENV?.trim() || params.env?.ENV?.trim()) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell startup environment",
    };
  }
  if ((params.platform ?? process.platform) === "win32") {
    const analysis = await analyzeWindowsShellCommand({
      command: commandText,
      cwd: params.cwd,
      env: params.env,
      platform: "win32",
    });
    if (!analysis.ok || analysis.segments.length === 0) {
      return {
        ok: false,
        message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE,
      };
    }
    return await prepareMutableFileBindingsForSegments({
      segments: analysis.segments,
      cwd: params.cwd,
      env: params.env,
    });
  }

  const plan = await planShellAuthorization({
    command: commandText,
    unknownInheritedEnv: params.env === undefined,
    localFileBinding: true,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
  });
  if (!plan.ok) {
    return {
      ok: false,
      message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE,
    };
  }
  if (plan.groups.some((group) => group.candidates.length > 1)) {
    return {
      ok: false,
      message: APPROVAL_SHELL_PIPELINE_DENIED_MESSAGE,
    };
  }
  const segments = plan.groups.flatMap((group) =>
    group.candidates.map((candidate) => candidate.sourceSegment),
  );
  return await prepareMutableFileBindingsForSegments({
    segments,
    cwd: params.cwd,
    env: params.env,
  });
}

export async function revalidateSystemRunMutableFileBinding(params: {
  binding: SystemRunMutableFileBinding;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const current = await prepareMutableFileBindingsForArgv({
    commands: params.binding.commands.map((argv) => ({ argv })),
    cwd: params.cwd,
    env: params.env,
  });
  if (!current.ok) {
    return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
  }
  const signature = (binding: SystemRunMutableFileBinding) =>
    binding.operands
      .filter((operand) => !operand.executable)
      .map(({ argv, snapshot }) =>
        JSON.stringify([argv, snapshot.argvIndex, snapshot.path, snapshot.sha256]),
      )
      .toSorted();
  const expected = signature(params.binding);
  const actual = signature(current.binding);
  if (
    expected.length !== actual.length ||
    expected.some((value, index) => value !== actual[index])
  ) {
    return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
  }
  for (const operand of params.binding.operands) {
    if (!operand.executable) {
      continue;
    }
    if (operand.profile && !(await bindSandboxProfile(operand.profile, params.cwd))) {
      return {
        ok: false,
        message:
          "SYSTEM_RUN_DENIED: could not verify the sandbox profile. Check the file and review the command again.",
      };
    }
    const env = operand.pathSearch
      ? {
          ...process.env,
          ...(operand.pathSearch.path !== undefined ? { PATH: operand.pathSearch.path } : {}),
          ...(operand.pathSearch.pathExt !== undefined
            ? { PATHEXT: operand.pathSearch.pathExt }
            : {}),
        }
      : undefined;
    const resolution = await resolveCommandResolutionFromArgv(
      operand.argv,
      params.cwd,
      env,
      process.platform,
      {
        useCache: false,
        ...(operand.literalArgv ? { literalArgv: true } : {}),
      },
    );
    const resolvedPath =
      resolution?.execution.resolvedRealPath ?? resolution?.execution.resolvedPath;
    if (
      !resolvedPath ||
      (await isAmbiguousShellScriptPath(resolution?.execution.rawExecutable ?? "", params.cwd)) ||
      resolvedPath !== operand.snapshot.path ||
      path.resolve(
        params.cwd ?? process.cwd(),
        resolution?.execution.resolvedPath ?? resolvedPath,
      ) !== operand.invocationPath
    ) {
      return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
    }
    if (operand.kind === "mutable") {
      const snapshot = await snapshotFileOperandAtPath({ argvIndex: 0, filePath: resolvedPath });
      if (!snapshot.ok || snapshot.snapshot.sha256 !== operand.snapshot.sha256) {
        return { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
      }
    }
  }
  return { ok: true };
}

export async function prepareSystemRunMutableFileApproval(params: {
  command: string;
  cwd?: string;
}): Promise<
  | {
      ok: true;
      requiresOneShot: boolean;
      revalidate: () => Promise<{ ok: true } | { ok: false; message: string }>;
    }
  | { ok: false; message: string }
> {
  const prepared = await prepareSystemRunMutableFileBinding({
    command: { kind: "shell", text: params.command },
    cwd: params.cwd,
  });
  if (!prepared.ok) {
    return { ok: false, message: prepared.message };
  }
  const binding = prepared.binding;
  return {
    ok: true,
    requiresOneShot: binding.operands.some((operand) => operand.kind === "mutable"),
    revalidate: async () =>
      await revalidateSystemRunMutableFileBinding({ binding, cwd: params.cwd }),
  };
}
