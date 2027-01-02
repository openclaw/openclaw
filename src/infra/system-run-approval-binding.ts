import path from "node:path";
import { splitShellArgs } from "../utils/shell-argv.js";
import { isLuaRuntime } from "./command-analysis/inline-eval.js";
import { detectInlineEvalInSegments, segmentsForInspection } from "./command-analysis/risks.js";
import { isEnvAssignmentToken } from "./command-carriers.js";
import { sha256Hex } from "./crypto-digest.js";
import { isDispatchWrapperExecutable } from "./dispatch-wrapper-resolution.js";
import { evaluateAuthorizationPlan } from "./exec-approvals-allowlist.js";
import type { ExecCommandSegment } from "./exec-approvals-analysis.js";
import type {
  SystemRunApprovalBinding,
  SystemRunApprovalFileOperand,
  ExecApprovalsFile,
} from "./exec-approvals-core.js";
import type { ExecAllowlistEntry } from "./exec-approvals.types.js";
import { analyzeArgvCommand } from "./exec-argv-analysis.js";
import {
  type ExecAuthorizationPlan,
  planShellAuthorization,
  shellInspectionSegments,
  resolveShellScriptPath,
} from "./exec-authorization-plan.js";
import { hasUnquotedShellExpansionSource } from "./exec-authorization-risks.js";
import {
  bindSandboxProfile,
  isPosixScriptShell,
  isGeneratedHashedArgPattern,
  isTransparentEnv,
  realpathForExec,
  resolveExecutableRealPath,
  resolveExternalLauncher,
  resolveExternalLaunchers,
  resolveCommandResolutionFromArgv,
  type ShellLauncher,
  type ExecutableResolution,
} from "./exec-command-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { normalizeHostOverrideEnvVarKey } from "./host-env-security.js";
import { resolveEnvironmentValue } from "./process-env.js";
import {
  resolvePowerShellInvocation,
  trimShellBoundaryWhitespace,
} from "./shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  hasPosixLoginStartup,
  hasSegmentLoginStartup,
  resolveSegmentShell,
  hasPosixShellStartupBeforeInlineCommand,
  POSIX_SHELL_WRAPPERS,
} from "./shell-wrapper-resolution.js";
import { extractShellCommandFromArgv } from "./system-run-command.js";
import { captureApprovedCwdSnapshot, type ApprovedCwdSnapshot } from "./system-run-cwd-binding.js";
import { snapshotFileOperandAtPath } from "./system-run-file-snapshot.js";
import {
  APPROVAL_UNBOUND_LAUNCHER_MESSAGE,
  interpreterReadsTerminalInput,
  PROGRAM_SEARCH_DENIED,
  UNBOUND_INTERPRETER,
  selectedInterpreter,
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
  resolvePosixShellOperand,
  isAmbiguousShellScriptPath,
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
export {
  LOGIN_APPROVAL_WARNING,
  LOGIN_OPEN_TERMINAL_WARNING,
  LOGIN_TERMINAL_WARNING,
} from "./exec-approvals-core.js";
export const LOGIN_DIRECTORY_WARNING =
  "This filesystem does not report when the working directory was created. Use Allow once, or choose a directory on a filesystem that reports creation times to save this approval.";
export const LOGIN_APPROVAL_RECOVERY =
  "Review this login operation interactively on the same node with the same agent, directory and environment. If available, Always allow here covers only the exact command. For varying arguments, use openclaw approvals allowlist login to review startup on an eligible rule if policy permits. Use --revoke to withdraw that consent. See https://docs.openclaw.ai/tools/exec-approvals#shell-chaining-wrappers-and-multiplexers";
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

async function prepareLoginRule(params: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  context: string;
  operands: SystemRunMutableFileBinding["operands"];
  allowlist: readonly ExecAllowlistEntry[];
}) {
  const { argv, cwd, env } = params;
  const command = argv[2];
  if (argv.length !== 3 || argv[0] !== "/bin/sh" || argv[1] !== "-lc" || !command) {
    return undefined;
  }
  const [invoked] = command.split(" ", 1);
  if (!invoked || !path.isAbsolute(invoked)) {
    return undefined;
  }
  const canonical = await resolveExecutableRealPath(invoked);
  if (!canonical) {
    return undefined;
  }
  const rules = params.allowlist.filter(
    (rule) =>
      rule.id &&
      rule.pattern === canonical &&
      !rule.source &&
      !isGeneratedHashedArgPattern(rule.argPattern),
  );
  if (!rules.length) {
    return undefined;
  }
  const plan = await planShellAuthorization({ command, cwd, env, platform: process.platform });
  if (!plan.ok || plan.groups.length !== 1 || plan.groups[0]?.candidates.length !== 1) {
    return undefined;
  }
  const candidate = plan.groups[0].candidates[0];
  if (!candidate?.allowAlways || candidate.trustMode !== "executable") {
    return undefined;
  }
  const { argv: words, resolution } = candidate.sourceSegment;
  const execution = resolution?.execution;
  const executable = words[0];
  if (
    !execution?.resolvedRealPath ||
    canonical !== execution.resolvedRealPath ||
    (selectedInterpreter(canonical) &&
      !(isPosixScriptShell(canonical) && words.length === 1) &&
      !params.operands.some(
        (operand) =>
          !operand.executable && operand.snapshot.argvIndex > 0 && argvMatches(operand.argv, words),
      )) ||
    execution.rawExecutable !== executable ||
    resolution?.wrapperChain?.length ||
    (resolution?.effectiveArgv &&
      (resolution.effectiveArgv.length !== words.length ||
        resolution.effectiveArgv.some((arg, i) => arg !== words[i]))) ||
    !executable ||
    executable !== invoked ||
    words.join(" ") !== command ||
    !words.every((word) => /^[a-zA-Z0-9_./@%:,+=-]+$/u.test(word))
  ) {
    return undefined;
  }
  const bindingFor = (entry: ExecAllowlistEntry) =>
    sha256Hex(
      JSON.stringify([
        "login-rule-v1",
        params.context,
        argv.slice(0, 2),
        executable,
        entry.id,
        entry.pattern,
        entry.argPattern ?? null,
        ...params.operands.flatMap((operand) => {
          const index = operand.snapshot.argvIndex;
          return operand.executable ? [] : [[index, operand.argv[index]]];
        }),
      ]),
    );
  const select = async (allowlist: ExecAllowlistEntry[]) => {
    if (!allowlist.length) {
      return undefined;
    }
    const evaluated = await evaluateAuthorizationPlan({
      plan,
      context: {
        allowlist,
        cwd,
        env,
        platform: process.platform,
        safeBins: new Set(),
        allowShellBuiltins: true,
      },
    });
    return evaluated.allowlistSatisfied ? evaluated.segmentAllowlistEntries[0] : undefined;
  };
  const active = await select(
    rules.filter(
      (entry) =>
        entry.loginStartup &&
        (entry.loginStartup.expiresAt === undefined || entry.loginStartup.expiresAt > Date.now()) &&
        entry.loginStartup.binding === bindingFor(entry),
    ),
  );
  const entry = active ?? (await select(rules));
  if (!entry?.id) {
    return undefined;
  }
  return {
    entry,
    preview: {
      id: entry.id,
      binding: bindingFor(entry),
      active: Boolean(active),
      unique: !(await select(rules.filter((other) => other !== entry))),
      expiresAt: entry.loginStartup?.expiresAt,
    },
  };
}

async function inspectShellPayload(
  command: string,
  argv: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  authorizationPlan?: ExecAuthorizationPlan,
) {
  const plan =
    authorizationPlan ?? (await planShellAuthorization({ command, shellArgv: argv, cwd, env }));
  const segments = shellInspectionSegments(plan);
  return Array.isArray(segments) ? segments : [];
}

async function readsTerminalInput(
  segments: readonly ExecCommandSegment[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const pending = segmentsForInspection(segments).map((segment) => ({
    segment,
    inspect: Boolean(env.PYTHONINSPECT),
  }));
  for (const { segment, inspect } of pending) {
    const step = resolveMutableShellStep(segment.argv);
    const { argv, pythonInspect } = step;
    const execution = segment.resolution?.envCommand ?? segment.resolution?.execution;
    const receiver =
      execution?.rawExecutable === argv[0]
        ? execution
        : await resolveExternalLauncher(argv, { cwd, env, shellCommand: true });
    const executable = selectedInterpreter(receiver?.resolvedRealPath) ?? step.executable;
    let effective = pythonInspect ?? inspect;
    if (pythonInspect === undefined && segment.raw.includes("PYTHONINSPECT")) {
      const words = splitShellArgs(segment.raw, { rejectShellSyntax: true });
      if (!words) {
        return true;
      }
      for (const word of words) {
        if (!isEnvAssignmentToken(word)) {
          break;
        }
        if (word.startsWith("PYTHONINSPECT=")) {
          effective = word !== "PYTHONINSPECT=";
        }
      }
    }
    if (!POSIX_SHELL_WRAPPERS.has(executable)) {
      if (interpreterReadsTerminalInput(argv, executable, effective)) {
        return true;
      }
      continue;
    }
    const operand = isPosixScriptShell(executable)
      ? resolvePosixShellOperand(argv, executable)
      : null;
    if (!operand) {
      return true;
    }
    if (operand.inline && segment.shellBinding !== "parsed") {
      const command = argv[operand.index] ?? "";
      const children = await inspectShellPayload(command, argv, cwd, env);
      if (!children.length) {
        return true;
      }
      pending.push(
        ...segmentsForInspection(children).map((child) => ({ segment: child, inspect: effective })),
      );
    }
  }
  return false;
}

async function resolveLoginLauncher(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const resolution = await resolveCommandResolutionFromArgv(argv, cwd, env, process.platform, {
    useCache: false,
    literalArgv: true,
  });
  return resolution?.execution.resolvedPath && (!resolution.policyBlocked || resolution.envCommand)
    ? resolution
    : undefined;
}

async function prepareLoginLauncher(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  selected?: Awaited<ReturnType<typeof resolveLoginLauncher>>,
) {
  const resolution = selected ?? (await resolveLoginLauncher(argv, cwd, env));
  if (!resolution) {
    return { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  resolution.shellLaunch = await resolveExternalLaunchers({
    argv,
    dispatch: resolution.dispatch,
    cwd,
    env,
    shellCommand: false,
  });
  const prepared = await prepareSystemRunExecutableIdentityBinding({
    segments: [{ argv, raw: argv.join(" "), resolution }],
    env,
    cwd,
    shellCommand: false,
  });
  if (!prepared.ok) {
    return prepared;
  }
  return {
    ...prepared,
    execution: resolution.envCommand ?? resolution.execution,
    wrappedArgv: resolution.shellLaunch.launchers.length
      ? (resolution.envCommand?.argv ?? resolution.effectiveArgv)
      : undefined,
  };
}

export async function prepareLoginOperation(params: {
  host: "gateway" | "node";
  payload?: SystemRunMutableFileBindingCommand;
  authorizationPlan?: ExecAuthorizationPlan;
  launcherEnv?: NodeJS.ProcessEnv;
  pty?: boolean;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
  nodeId?: string;
  approvalsFile?: ExecApprovalsFile;
  argv: string[];
  cwd?: string;
  agentId?: string | null;
  env: NodeJS.ProcessEnv;
  overrides?: Record<string, string>;
}) {
  const { argv, env } = params;
  const cwd = params.cwd ?? process.cwd();
  let payload = params.payload;
  let inspectionSegments: readonly ExecCommandSegment[] | undefined;
  let preparedOperand: SystemRunApprovalFileOperand | null | undefined;
  const launcherEnv = params.launcherEnv ?? env;
  const selected =
    params.host === "node" && argv.length > 1 && !isPosixScriptShell(argv[0] ?? "")
      ? await resolveLoginLauncher(argv, cwd, launcherEnv)
      : undefined;
  const { argv: shell } = resolveSegmentShell({ argv, resolution: selected ?? null });
  const nestedLogin = params.host === "node" && !hasPosixLoginStartup(shell);
  if (nestedLogin) {
    const command = extractShellCommandFromArgv(shell);
    if (!command || !isPosixScriptShell(unwrapArgvForMutableOperand(shell).argv[0] ?? "")) {
      return undefined;
    }
    const segments = await inspectShellPayload(command, shell, cwd, env);
    if (!segmentsForInspection(segments).some(hasSegmentLoginStartup)) {
      return undefined;
    }
    payload = { kind: "segments", segments };
  } else if (!payload) {
    const inline = extractShellWrapperInlineCommand(shell);
    if (inline === null) {
      payload = { kind: "argv", argv };
    } else if (params.host === "node") {
      const script = await resolveLoginScript(inline, cwd, env);
      if (script && !script.ok) {
        return script;
      }
      if (script) {
        payload = {
          kind: "segments",
          segments: [script.segment],
          shellCommand: false,
        };
      } else if (process.platform === "linux" || process.platform === "darwin") {
        if (!params.authorizationPlan) {
          const file = await resolvePreparedFileOperandSnapshot({
            argv,
            env,
            cwd: params.cwd,
            shellCommand: inline,
            execution: selected?.envCommand ?? selected?.execution,
          });
          if (!file.ok) {
            return file;
          }
          preparedOperand = file.snapshot;
        }
        const segments = await inspectShellPayload(
          inline,
          shell,
          cwd,
          env,
          shell === argv ? params.authorizationPlan : undefined,
        );
        inspectionSegments = segmentsForInspection(segments);
        if (
          inspectionSegments.some(
            (segment) => hasSegmentLoginStartup(segment) || selectsInterpreter(segment.resolution),
          )
        ) {
          payload = { kind: "segments", segments };
        }
      }
    }
  }
  let approvedCwdSnapshot = params.approvedCwdSnapshot;
  if (!approvedCwdSnapshot) {
    const captured = await captureApprovedCwdSnapshot(cwd);
    if (!captured.ok) {
      return captured;
    }
    approvedCwdSnapshot = captured.snapshot;
  }
  const prepared = await prepareLoginLauncher(argv, cwd, launcherEnv, selected);
  if (!prepared.ok) {
    return prepared;
  }
  if (payload) {
    const command = await prepareSystemRunMutableFileBinding({
      command: payload,
      cwd,
      env,
    });
    if (!command.ok) {
      return command;
    }
    prepared.binding.commands = command.binding.commands;
    prepared.binding.operands.push(...command.binding.operands);
    if (payload.kind === "argv" && payload.argv === argv) {
      preparedOperand = command.binding.operands.find((operand) => !operand.executable)?.snapshot;
    }
  } else if (inspectionSegments) {
    const inspected = await prepareSystemRunExecutableIdentityBinding({
      segments: inspectionSegments,
      cwd,
      env,
      shellCommand: true,
      loginPayload: true,
    });
    if (!inspected.ok) {
      return inspected;
    }
    prepared.binding.operands.push(...inspected.binding.operands);
  }
  const { dev, ino, birthtimeNs } = approvedCwdSnapshot.stat;
  const oneShotDirectory = !(birthtimeNs > 0n);
  const nodePty = params.host === "node" && process.platform === "linux" && params.pty === true;
  const launchers = new Map<string, string>();
  if (nestedLogin) {
    for (const operand of prepared.binding.operands) {
      if (operand.executable && operand.kind === "mutable") {
        launchers.set(operand.snapshot.path, operand.snapshot.sha256);
      }
    }
  }
  const identities = prepared.binding.operands.filter((operand) => {
    if (operand.executable) {
      return operand.invocationPath !== null;
    }
    return (
      launchers.get(operand.snapshot.path) !== operand.snapshot.sha256 ||
      operand.snapshot.argvIndex !== unwrapArgvForMutableOperand(operand.argv).baseIndex
    );
  });
  const context = sha256Hex(
    JSON.stringify([
      params.host,
      params.nodeId ?? null,
      params.agentId ?? null,
      [cwd, String(dev), String(ino), String(birthtimeNs)],
      normalizeSystemRunEnvEntries(params.overrides).toSorted(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
      identities.map((operand) => [
        operand.executable && operand.invocationPath,
        operand.snapshot.path,
        operand.snapshot.sha256,
        ...(operand.profile?.profileArgPattern ? [operand.profile.profileArgPattern] : []),
      ]),
      ...(nodePty ? ["pty"] : []),
    ]),
  );
  const terminal = params.host === "gateway" && params.pty === true;
  const operation = sha256Hex(JSON.stringify(terminal ? [context, argv, "pty"] : [context, argv]));
  const allowlist =
    params.agentId && params.agentId !== "*"
      ? params.approvalsFile?.agents?.[params.agentId]?.allowlist
      : undefined;
  const rule =
    process.platform === "linux" && !oneShotDirectory && params.nodeId && allowlist?.length
      ? await prepareLoginRule({
          argv,
          cwd,
          env,
          context,
          operands: prepared.binding.operands,
          allowlist,
        })
      : undefined;
  return {
    ok: true as const,
    operation,
    loginInput: terminal ? ("terminal" as const) : ("closed" as const),
    nodePty,
    loginScripts: process.platform === "darwin" ? loginScriptPositions(identities) : undefined,
    inlineEval:
      params.host === "node" &&
      detectInlineEvalInSegments(
        inspectionSegments ?? (payload?.kind === "segments" ? payload.segments : []),
      ) !== null,
    oneShotDirectory,
    openLoginInput:
      terminal &&
      (payload?.kind !== "segments" || (await readsTerminalInput(payload.segments, cwd, env))),
    approvedCwdSnapshot,
    binding: prepared.binding,
    boundInspection: inspectionSegments !== undefined,
    preparedOperand,
    rule,
    execution: prepared.execution,
    wrappedArgv: prepared.wrappedArgv,
  };
}

export function isBoundLoginScript(command: string, binding: SystemRunMutableFileBinding): boolean {
  const [shell] = binding.commands;
  if (
    binding.commands.length !== 1 ||
    !shell ||
    !hasPosixLoginStartup(shell) ||
    !hasLiteralShellWords({ raw: command, argv: shell }) ||
    !binding.operands.some(
      (item) => item.kind === "identity" && item.snapshot.path && argvMatches(item.argv, shell),
    )
  ) {
    return false;
  }
  const scripts = binding.operands.filter((item) => !item.executable);
  const [script] = scripts;
  if (!script || scripts.length !== 1) {
    return false;
  }
  const inline = extractShellWrapperInlineCommand(shell);
  return (
    (inline === null
      ? argvMatches(script.argv, shell)
      : script.snapshot.argvIndex === 0 &&
        looksLikeExplicitPathToken(script.argv[0] ?? "") &&
        hasLiteralShellWords({ raw: inline, argv: script.argv })) &&
    binding.operands.every((item) =>
      item.kind === "identity"
        ? Boolean(item.snapshot.path)
        : item.snapshot.path === script.snapshot.path &&
          item.snapshot.sha256 === script.snapshot.sha256 &&
          argvMatches(item.argv, script.argv),
    )
  );
}

function loginScriptPositions(identities: SystemRunMutableFileBinding["operands"]) {
  const launchers = identities
    .filter((item) => item.executable)
    .map((item) => resolveMutableShellStep(item.argv).argv);
  const scripts = identities.flatMap((item, position) => {
    if (item.executable) {
      return [];
    }
    const { argv, baseIndex } = unwrapArgvForMutableOperand(item.argv);
    const launcher = launchers.findIndex((entry) => argvMatches(entry, argv));
    const argument = item.snapshot.argvIndex - baseIndex;
    return [{ position, launcher, argument }];
  });
  return scripts.length ? scripts : undefined;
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

async function resolveLoginScript(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const argv = splitShellArgs(command, { rejectShellSyntax: true });
  if (!argv || argv.length < 2 || !hasLiteralShellWords({ raw: command, argv })) {
    return undefined;
  }
  const resolution = await resolveLoginLauncher(argv, cwd, env);
  const target = await resolveSystemRunMutableFileOperandTarget({
    argv,
    cwd,
    env,
    execution: resolution?.envCommand ?? resolution?.execution,
    shellCommand: null,
  });
  if (!target.ok) {
    return target.commandBinding && !target.unboundScript ? undefined : target;
  }
  const name = target.scriptInterpreter;
  if (!name) {
    return undefined;
  }
  if (
    !selectsInterpreter(resolution) &&
    !isPosixScriptShell(name) &&
    !isLuaRuntime(name) &&
    name !== "julia" &&
    target.programFile === undefined &&
    name !== "jshell"
  ) {
    return undefined;
  }
  return resolution
    ? { ok: true as const, segment: { argv, resolution, raw: command } }
    : { ok: false as const, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
}

export async function resolveMutableFileOperandSnapshot(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  expansions?: ReadonlySet<number>;
  changedDirectory?: boolean;
  separateExecutableBinding?: boolean;
  execution?: ExecutableResolution;
}): Promise<
  | { ok: true; snapshot: SystemRunApprovalFileOperand | null; shellArgv?: string[] }
  | SystemRunBindingFailure
> {
  const target = await resolveSystemRunMutableFileOperandTarget(params);
  if (!target.ok || target.argvIndex === null) {
    if (
      params.shellCommand &&
      trimShellBoundaryWhitespace(params.shellCommand).includes("\n") &&
      (target.ok || target.reason === "unsupported-command-shape")
    ) {
      const segments = segmentsForInspection(
        await inspectShellPayload(params.shellCommand, params.argv, params.cwd, params.env),
      );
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
    return target.ok
      ? { ok: true, snapshot: null, ...(target.shellArgv ? { shellArgv: target.shellArgv } : {}) }
      : target;
  }
  const selectedFile = target.powerShellFile ?? target.programFile ?? params.argv[target.argvIndex];
  if (params.changedDirectory && !path.isAbsolute(selectedFile ?? "")) {
    return { ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE };
  }
  const filePath =
    (params.expansions?.values().next().value ?? Infinity) <= target.argvIndex
      ? undefined
      : target.powerShellFile
        ? path.resolve(params.cwd ?? process.cwd(), target.powerShellFile)
        : await resolveShellScriptPath(selectedFile, params.cwd);
  if (!filePath) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  const file = await snapshotFileOperandAtPath({ argvIndex: target.argvIndex, filePath });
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
): ReturnType<typeof resolveMutableFileOperandSnapshot> {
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
        ? { ok: true, snapshot: { ...payload.snapshot, argvIndex: 4 } }
        : { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
  }
  const file = await resolveMutableFileOperandSnapshot(params);
  if (!file.ok || !isDispatchWrapperExecutable(params.argv[0] ?? "")) {
    return file;
  }
  const unwrapped = file.snapshot ? unwrapArgvForMutableOperand(params.argv) : undefined;
  if (unwrapped?.powerShell?.kind === "file" && !unwrapped.opaqueMultiplexerSeen) {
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
    resolution.blockedWrapper === "env" && unwrapped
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
    ok: true,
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
          snapshot: { argvIndex: number; path: string | null; sha256?: never };
          executable: true;
          literalArgv: boolean;
          invocationPath: string | null;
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

const UNBOUND_SOURCE = {
  ok: false,
  message: "SYSTEM_RUN_DENIED: approval cannot safely bind shell source operands",
} as const;
const UNBOUND_DISPATCH = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: approval cannot safely bind command dispatch. Retry the intended executable directly by absolute path with an explicit working directory. No approval request was created.",
} as const;
const SHELL_CWD_MUTATORS = new Set(["cd", "chdir", "popd", "pushd"]);
const SHELL_BUILTIN_DISPATCHERS = new Set(["builtin", "command"]);

function selectsInterpreter(resolution: ExecCommandSegment["resolution"] | undefined): boolean {
  const receiver = resolution?.envCommand ?? resolution?.execution;
  const actual = selectedInterpreter(receiver?.resolvedRealPath);
  const invoked = selectedInterpreter(receiver?.rawExecutable);
  return Boolean(
    actual &&
    (!invoked || (POSIX_SHELL_WRAPPERS.has(invoked) && !POSIX_SHELL_WRAPPERS.has(actual))),
  );
}

function bindingCommand(segment: ExecCommandSegment): BindingCommand {
  const argv = segment.resolution?.effectiveArgv;
  if (!argv || (segment.shellBinding !== "dispatch" && !selectsInterpreter(segment.resolution))) {
    return segment;
  }
  const offset = segment.argv.length - argv.length;
  return {
    argv,
    firstExpansion:
      segment.firstExpansion === undefined ? undefined : segment.firstExpansion - offset,
  };
}

async function resolveLoginPayload(
  command: string,
  shellArgv: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ commands: BindingCommand[]; segments?: ExecCommandSegment[] } | null> {
  const zsh =
    /[=#^]/u.test(command) &&
    path.basename(resolveExecWrapperTrustPlan(shellArgv).argv[0] ?? "") === "zsh";
  let firstExpansion: number | undefined;
  const expanded = (index: number) => {
    firstExpansion ??= index;
  };
  const words = splitShellArgs(command, {
    rejectShellSyntax: true,
    onUnquotedTilde: expanded,
    onUnquotedZshExpansion: zsh ? expanded : undefined,
    onUnquotedGlob: expanded,
  });
  if (words?.length && !isEnvAssignmentToken(words[0] ?? "")) {
    const dispatch = SHELL_BUILTIN_DISPATCHERS.has(words[0] ?? "") || words[0] === "exec";
    if (!dispatch && firstExpansion === undefined) {
      return { commands: [{ argv: words }] };
    }
    const plan = resolveExecWrapperTrustPlan(words);
    if (
      firstExpansion !== undefined &&
      (!plan.dispatchChain?.every((args) => (firstExpansion ?? 0) > words.length - args.length) ||
        plan.argv.length !== unwrapArgvForMutableOperand(words).argv.length)
    ) {
      return null;
    }
    if (
      dispatch &&
      (plan.policyBlocked ||
        !plan.wrapperChain.every((name) => SHELL_BUILTIN_DISPATCHERS.has(name) || name === "exec"))
    ) {
      return null;
    }
    const argv = dispatch ? plan.argv : words;
    return {
      commands: [
        {
          argv,
          firstExpansion:
            firstExpansion === undefined
              ? undefined
              : firstExpansion - (words.length - argv.length),
        },
      ],
    };
  }
  const plan = await planShellAuthorization({ command, shellArgv, cwd, env });
  if (!plan.ok) {
    if (hasUnquotedShellExpansionSource(command, zsh)) {
      return null;
    }
    if (plan.reason === "dynamic-assignment") {
      const operand = plan.loginOperand && bindingCommand(plan.loginOperand);
      return !operand || operand.shellBinding ? null : { commands: [operand] };
    }
    const segments = Array.isArray(plan.inspection) ? plan.inspection : [];
    return { commands: segments.map(bindingCommand), segments };
  }
  const segments = plan.groups.flatMap((group) =>
    group.candidates.map((candidate) => candidate.sourceSegment),
  );
  const commands: BindingCommand[] = [];
  for (const segment of segments) {
    const step = bindingCommand(segment);
    if (hasUnquotedShellExpansionSource(segment.raw, zsh)) {
      if (
        step.shellBinding ||
        hasUnquotedShellExpansionSource(step.argv[0] ?? "", zsh) ||
        resolveExecWrapperTrustPlan(step.argv).dispatchChain?.length !== 1
      ) {
        return null;
      }
      commands.push({ ...step, firstExpansion: step.firstExpansion ?? 0 });
    } else {
      commands.push(step);
    }
  }
  return { commands, segments };
}

type BindingCommand = Pick<ExecCommandSegment, "argv" | "firstExpansion" | "shellBinding"> & {
  execution?: ExecutableResolution;
};

async function prepareMutableFileBindingsForArgv(params: {
  commands: readonly BindingCommand[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand?: string | null;
  allowCommandTextBinding?: boolean;
  revalidating?: boolean;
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
  for (const { argv, firstExpansion, execution } of unique.values()) {
    commands.push([...argv]);
    const shellCommand = params.shellCommand ?? extractShellCommandFromArgv(argv);
    const prepared = await resolveMutableFileOperandSnapshot({
      argv,
      separateExecutableBinding: true,
      execution,
      expansions: firstExpansion === undefined ? undefined : new Set([firstExpansion]),
      env: params.env,
      cwd: params.cwd,
      shellCommand,
    });
    if (!prepared.ok) {
      if (
        params.allowCommandTextBinding !== false &&
        !prepared.unboundScript &&
        prepared.reason === "unsupported-command-shape" &&
        prepared.commandBinding === "text"
      ) {
        continue;
      }
      return prepared;
    }
    if (prepared.snapshot) {
      operands.push({ kind: "mutable", argv: [...argv], snapshot: prepared.snapshot });
    } else if (
      shellCommand === null &&
      hasPosixShellStartupBeforeInlineCommand(prepared.shellArgv ?? argv)
    ) {
      const shellArgv = prepared.shellArgv ?? argv;
      const text = extractShellWrapperInlineCommand(shellArgv) ?? "";
      const payload = await resolveLoginPayload(text, shellArgv, params.cwd, params.env);
      if (!payload) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      let boundLauncher = false;
      let changedDirectory = false;
      for (const step of payload.commands) {
        const target = resolveMutableShellStep(step.argv);
        if (target.blockedCommand === "unbound") {
          return UNBOUND_DISPATCH;
        }
        const executable = target.argv[0] ?? "";
        if (target.source) {
          return UNBOUND_SOURCE;
        }
        const nestedCommand = extractShellWrapperInlineCommand(target.argv);
        if (
          changedDirectory &&
          (nestedCommand !== null ||
            [...target.launchers, executable].some(
              (name) =>
                !path.isAbsolute(name) &&
                (looksLikeExplicitPathToken(name) ||
                  (params.env?.PATH ?? process.env.PATH ?? "")
                    .split(path.delimiter)
                    .some((entry) => !path.isAbsolute(entry))),
            ))
        ) {
          return { ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE };
        }
        if (
          target.splitTail &&
          (target.uncertainCwd ||
            target.unboundLauncher ||
            target.launchers.length !== 1 ||
            step.firstExpansion !== undefined)
        ) {
          return UNBOUND_DISPATCH;
        }
        const policyArgv = target.splitTail ? target.argv : target.policyArgv;
        const offset = step.argv.length - policyArgv.length;
        const file = await resolveMutableFileOperandSnapshot({
          argv: policyArgv,
          env: params.env,
          cwd: params.cwd,
          shellCommand: nestedCommand,
          changedDirectory,
          expansions:
            step.firstExpansion === undefined ? undefined : new Set([step.firstExpansion - offset]),
        });
        if (!file.ok) {
          if (
            nestedCommand !== null ||
            file.unboundScript ||
            file.reason !== "unsupported-command-shape" ||
            step.firstExpansion !== undefined ||
            !file.commandBinding
          ) {
            return file;
          }
          continue;
        }
        changedDirectory ||= SHELL_CWD_MUTATORS.has(executable);
        if (!file.snapshot) {
          continue;
        }
        if (step.shellBinding) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        if (payload.commands.length === 1 && !target.launchers.length) {
          const launcher = await prepareLoginLauncher(
            step.argv,
            params.cwd ?? process.cwd(),
            params.env ?? process.env,
          );
          if (!launcher.ok) {
            return launcher;
          }
          operands.push(...launcher.binding.operands);
          boundLauncher = true;
        }
        operands.push({ kind: "mutable", argv: policyArgv, snapshot: file.snapshot });
      }
      if (!boundLauncher && !params.revalidating) {
        const segments =
          payload.segments ?? (await inspectShellPayload(text, shellArgv, params.cwd, params.env));
        const inspected = await prepareSystemRunExecutableIdentityBinding({
          segments: segmentsForInspection(segments),
          cwd: params.cwd,
          env: params.env,
          shellCommand: true,
          loginPayload: true,
        });
        if (!inspected.ok) {
          return inspected;
        }
        operands.push(...inspected.binding.operands);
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
      return UNBOUND_DISPATCH;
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
    if (step?.source || executable === "." || executable === "source") {
      return UNBOUND_SOURCE;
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
    const execution = segment.resolution?.envCommand ?? segment.resolution?.execution;
    if (segment.shellBinding === "parsed") {
      const payload = await resolveSystemRunMutableFileOperandTarget({
        argv: segment.argv,
        cwd: params.cwd,
        env: params.env,
        execution,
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
      const command = shell ? { argv: shell.policyArgv } : bindingCommand(segment);
      ordinaryCommands.push({ ...command, execution });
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
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand: boolean;
  loginPayload?: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  for (const segment of params.segments) {
    if (segment.shellBinding === "changed-path") {
      return UNBOUND_LOOKUP;
    }
    const executable = segment.resolution?.effectiveArgv?.[0] ?? segment.argv[0];
    if (params.loginPayload && executable !== executable?.trim()) {
      return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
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
          dispatch: segment.resolution?.dispatch,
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
    let primaryArgv = segment.argv;
    const selectedEnv =
      invocation?.launchers.length &&
      segment.resolution?.blockedWrapper === "env" &&
      segment.resolution.dispatch?.at(-1)?.argv.length === effective?.length;
    if (
      params.loginPayload &&
      invocation?.launchers.length &&
      segment.resolution?.blockedWrapper === "env"
    ) {
      const name = invocation.argv[0] ?? "";
      if (
        !name ||
        name !== name.trim() ||
        invocation.launchers.some((token) => token !== token.trim())
      ) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      if (invocation.changedLookup && (!path.isAbsolute(name) || invocation.launchers.length > 1)) {
        return UNBOUND_LOOKUP;
      }
    }
    if (
      invocation &&
      (selectedEnv || powerShellFile || isPosixScriptShell(invocation.argv[0] ?? ""))
    ) {
      const innerLaunchers = invocation.launchers.slice(1);
      if (
        segment.resolution?.blockedWrapper !== "env" ||
        (isPosixScriptShell(invocation.argv[0] ?? "") &&
          params.shellCommand &&
          innerLaunchers.length > 0)
      ) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      for (const name of innerLaunchers) {
        external.push(await resolveExternalLauncher([name], params));
      }
      const child = segment.resolution?.envCommand;
      const receiver =
        child && argvMatches(child.argv, invocation.argv)
          ? child
          : await resolveExternalLauncher(invocation.argv, params);
      if (selectedEnv) {
        primary = receiver;
        primaryArgv = invocation.argv;
      } else {
        external.push(receiver);
      }
    } else if (
      params.loginPayload &&
      primary &&
      !looksLikeExplicitPathToken(primary.rawExecutable)
    ) {
      primary = await resolveExternalLauncher([primary.rawExecutable], params);
    }
    for (const [index, execution] of [...external, primary].entries()) {
      if (!execution) {
        continue;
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
      const lookup = {
        executable: true as const,
        literalArgv: !params.shellCommand || execution.rawExecutable === `./${segment.argv[0]}`,
        argv: execution === primary ? [...primaryArgv] : [execution.rawExecutable],
        pathSearch,
      };
      const resolvedExecutable = execution.resolvedRealPath ?? execution.resolvedPath;
      if (!resolvedExecutable) {
        if (execution === primary && !isPosixScriptShell(execution.rawExecutable)) {
          if (params.loginPayload) {
            operands.push({
              ...lookup,
              kind: "identity",
              invocationPath: null,
              snapshot: { argvIndex: 0, path: null },
            });
          }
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
        ...lookup,
        invocationPath,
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
    revalidating: true,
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
    if (!resolvedPath && operand.snapshot.path === null) {
      continue;
    }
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
      writableLoginArgv?: readonly string[];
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
  const [outer] = binding.commands;
  const [tool, shell] = binding.operands;
  const writableLoginArgv =
    binding.commands.length === 1 &&
    outer &&
    hasPosixLoginStartup(outer) &&
    binding.operands.length === 2 &&
    tool?.executable &&
    tool.kind === "mutable" &&
    shell?.kind === "identity" &&
    shell.snapshot.path &&
    argvMatches(shell.argv, outer)
      ? Object.freeze([...tool.argv])
      : undefined;
  return {
    ok: true,
    requiresOneShot: binding.operands.some((operand) => operand.kind === "mutable"),
    ...(writableLoginArgv ? { writableLoginArgv } : {}),
    revalidate: async () =>
      await revalidateSystemRunMutableFileBinding({ binding, cwd: params.cwd }),
  };
}
