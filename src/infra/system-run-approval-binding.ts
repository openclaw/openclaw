import path from "node:path";
import { splitShellArgs } from "../utils/shell-argv.js";
import { sha256Hex } from "./crypto-digest.js";
import type { ExecCommandSegment } from "./exec-approvals-analysis.js";
import type {
  SystemRunApprovalBinding,
  SystemRunApprovalFileOperand,
} from "./exec-approvals-core.js";
import { planShellAuthorization } from "./exec-authorization-plan.js";
import {
  isPosixScriptShell,
  realpathForExec,
  resolveExternalLauncher,
  resolveExternalLaunchers,
  resolveCommandResolutionFromArgv,
} from "./exec-command-resolution.js";
import { normalizeHostOverrideEnvVarKey } from "./host-env-security.js";
import { resolveEnvironmentValue } from "./process-env.js";
import {
  extractShellWrapperInlineCommand,
  hasPosixShellStartupBeforeInlineCommand,
} from "./shell-wrapper-resolution.js";
import { extractShellCommandFromArgv } from "./system-run-command.js";
import { snapshotFileOperandAtPath } from "./system-run-file-snapshot.js";
import {
  APPROVAL_UNBOUND_LAUNCHER_MESSAGE,
  isSystemRunCommandTextBoundInterpreterInvocation,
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
} from "./system-run-shell-file-operand.js";
import { analyzeWindowsShellCommand } from "./windows-shell-command.js";

export const APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval script operand changed before execution";
export const APPROVAL_CWD_CHANGE_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind commands after cwd changes";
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

export async function resolveMutableFileOperandSnapshot(params: {
  argv: string[];
  cwd: string | undefined;
  shellCommand: string | null;
}): Promise<{ ok: true; snapshot: SystemRunApprovalFileOperand | null } | SystemRunBindingFailure> {
  const target = await resolveSystemRunMutableFileOperandTarget(params);
  if (!target.ok) {
    return target;
  }
  if (target.argvIndex === null) {
    return { ok: true, snapshot: null };
  }
  const operand = params.argv[target.argvIndex]?.trim();
  if (!operand) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  return await snapshotFileOperandAtPath({
    argvIndex: target.argvIndex,
    filePath: path.resolve(params.cwd ?? process.cwd(), operand),
  });
}

export type SystemRunMutableFileBinding = {
  commands: string[][];
  operands: Array<
    { argv: string[]; pathSearch?: { path?: string; pathExt?: string } } & (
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

async function prepareMutableFileBindingsForArgv(params: {
  commands: readonly string[][];
  cwd?: string;
  shellCommand?: string | null;
  allowCommandTextBinding?: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  const commands: string[][] = [];
  const seen = new Set<string>();
  for (const argv of params.commands) {
    const key = JSON.stringify(argv);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    commands.push([...argv]);
    const shellCommand = params.shellCommand ?? extractShellCommandFromArgv(argv);
    const prepared = await resolveMutableFileOperandSnapshot({
      argv,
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
      // Login and interactive shells expose no reusable payload text, since startup files run
      // first. A payload that is one plain command still names its script file, so bind that
      // file. Anything else keeps the unbound wrapper result.
      const payloadArgv = splitShellArgs(extractShellWrapperInlineCommand(argv) ?? "", {
        rejectShellSyntax: true,
      });
      const payload = payloadArgv?.length
        ? await resolveMutableFileOperandSnapshot({
            argv: payloadArgv,
            cwd: params.cwd,
            shellCommand: null,
          })
        : null;
      if (payloadArgv && payload?.ok && payload.snapshot) {
        operands.push({
          kind: "mutable",
          argv: payloadArgv,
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
  const ordinaryCommands: string[][] = [];
  for (const [index, segment] of params.segments.entries()) {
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
    if (SHELL_CWD_MUTATORS.has(executable) && index < params.segments.length - 1) {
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
    ordinaryCommands.push(shell?.policyArgv ?? segment.argv);
  }
  const ordinary = await prepareMutableFileBindingsForArgv({
    commands: ordinaryCommands,
    cwd: params.cwd,
  });
  if (!ordinary.ok) {
    return ordinary;
  }
  const executables = await prepareSystemRunExecutableIdentityBinding({
    ...params,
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
  segments: ExecCommandSegment[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  for (const segment of params.segments) {
    const { launchers } =
      segment.resolution?.shellLaunch ??
      (await resolveExternalLaunchers({
        ...params,
        argv: segment.sourceArgv ?? segment.argv,
        wrapperArgv: segment.shellWrapper?.argv,
      }));
    const external = [...launchers];
    const effective = segment.resolution?.blockedWrapper && segment.resolution.effectiveArgv;
    const invocation = effective ? unwrapArgvForMutableOperand(effective) : undefined;
    if (invocation?.uncertainCwd) {
      return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
    }
    if (invocation?.unboundLauncher) {
      return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
    }
    if (invocation && isPosixScriptShell(invocation.argv[0] ?? "")) {
      const innerLaunchers = invocation.launchers.slice(1);
      if (
        segment.resolution?.blockedWrapper !== "env" ||
        (params.shellCommand && innerLaunchers.length > 0)
      ) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      for (const name of [...innerLaunchers, invocation.argv[0] ?? ""]) {
        external.push(await resolveExternalLauncher([name], params));
      }
    }
    const primary = segment.resolution?.execution;
    for (const execution of [...external, primary]) {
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
      const identity = {
        executable: true as const,
        literalArgv: !params.shellCommand,
        argv: execution === primary ? [...segment.argv] : [execution.rawExecutable],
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
      commands: [params.command.argv],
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
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const current = await prepareMutableFileBindingsForArgv({
    commands: params.binding.commands,
    cwd: params.cwd,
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
