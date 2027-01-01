import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { readRegularFile, sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import { segmentsForInspection } from "./command-analysis/risks.js";
import {
  inspectEnvInvocation,
  isEnvAssignmentToken,
  resolveOptionCarrier,
} from "./command-carriers.js";
import { decodeShellText } from "./command-explainer/shell-text.js";
import { getBashParserForCommandExplanation } from "./command-explainer/tree-sitter-runtime.js";
import { sha256Hex } from "./crypto-digest.js";
import { isDispatchWrapperExecutable } from "./dispatch-wrapper-resolution.js";
import { isMissingPathError } from "./errno.js";
import type { ExecCommandSegment } from "./exec-approvals-analysis.js";
import type {
  SystemRunApprovalBinding,
  SystemRunApprovalFileOperand,
} from "./exec-approvals-core.js";
import { analyzeArgvCommand } from "./exec-argv-analysis.js";
import { planShellAuthorization, resolveShellScriptPath } from "./exec-authorization-plan.js";
import { hasUnquotedShellExpansionSource } from "./exec-authorization-risks.js";
import {
  bindSandboxProfile,
  isInstalledGitExecutable,
  isPosixScriptShell,
  isSystemLauncherTarget,
  isTransparentEnv,
  realpathForExec,
  resolveExternalLauncher,
  resolveExternalLaunchers,
  resolveCommandResolutionFromArgv,
  type ShellLauncher,
} from "./exec-command-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { normalizeHostOverrideEnvVarKey } from "./host-env-security.js";
import { resolveEnvironmentValue } from "./process-env.js";
import { resolvePowerShellInvocation } from "./shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  hasPosixShellStartupBeforeInlineCommand,
} from "./shell-wrapper-resolution.js";
import { extractShellCommandFromArgv } from "./system-run-command.js";
import { captureApprovedCwdSnapshot, type ApprovedCwdSnapshot } from "./system-run-cwd-binding.js";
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
  isLookupPreservingAssignment,
  resolvePosixShellOperand,
} from "./system-run-shell-file-operand.js";
import { resolveWindowsExecutablePathAsync } from "./windows-executable-path.js";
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

const NODE_EXTENSIONS = [".js", ".json", ".node"];
const NODE_FILE_SUFFIXES = ["", ...NODE_EXTENSIONS];

function ignoreMissingNodePath(error: unknown): undefined {
  if (!isMissingPathError(error)) {
    throw error;
  }
  return undefined;
}

async function findNodeFile(base: string, suffixes: string[]): Promise<string | undefined> {
  for (const suffix of suffixes) {
    const candidate = base + suffix;
    const entry = await stat(candidate).catch(ignoreMissingNodePath);
    if (entry && !entry.isDirectory()) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveNodeEntry(filePath: string): Promise<string | undefined> {
  const file = await findNodeFile(filePath, NODE_FILE_SUFFIXES);
  if (file || !(await stat(filePath).catch(ignoreMissingNodePath))?.isDirectory()) {
    return file;
  }
  const manifest = await realpathForExec(path.join(filePath, "package.json")).catch(
    ignoreMissingNodePath,
  );
  if (manifest) {
    const { buffer } = await readRegularFile({ filePath: manifest });
    const pkg: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (!isRecord(pkg)) {
      return undefined;
    }
    if (typeof pkg.main === "string" && pkg.main) {
      const main = path.resolve(filePath, pkg.main);
      const entry =
        (await findNodeFile(main, NODE_FILE_SUFFIXES)) ??
        (await findNodeFile(path.join(main, "index"), NODE_EXTENSIONS));
      if (entry) {
        return entry;
      }
    }
  }
  return findNodeFile(path.join(filePath, "index"), NODE_EXTENSIONS);
}

const CPYTHON_EXTENSION = /\.cpython-(3\d+)[a-z]*-[\w-]+\.so$/u;

async function systemPythonBuild(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ tag: string; suffixes: string[] } | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const resolved = await resolveCommandResolutionFromArgv(
    params.argv,
    params.cwd,
    params.env,
    process.platform,
    { useCache: false, literalArgv: true },
  );
  const { resolvedPath, resolvedRealPath } = resolved?.execution ?? {};
  if (
    !resolvedPath ||
    !resolvedRealPath ||
    resolved?.policyBlocked ||
    !/^\/(?:usr\/)?bin\/python(?:3(?:\.\d+)?)?$/u.test(resolvedPath)
  ) {
    return undefined;
  }
  const minor = /^\/(?:usr\/)?bin\/python3\.(\d+)$/u.exec(resolvedRealPath)?.[1];
  if (!minor || !(await isSystemLauncherTarget(resolvedRealPath, resolvedRealPath))) {
    return undefined;
  }
  const tag = `3${minor}`;
  const image = await readRegularFile({
    filePath: resolvedRealPath,
    maxBytes: 16 * 1024 * 1024,
  }).catch(() => undefined);
  const suffixes: string[] = [];
  if (image?.buffer.toString("latin1", 0, 4) === "\x7fELF") {
    const prefix = `\0.cpython-${tag}`;
    const { buffer } = image;
    for (let pos = buffer.indexOf(prefix); pos >= 0; pos = buffer.indexOf(prefix, pos + 1)) {
      const end = buffer.indexOf(0, pos + 1);
      if (end > pos && end - pos < 128) {
        const suffix = buffer.toString("latin1", pos + 1, end);
        if (CPYTHON_EXTENSION.exec(suffix)?.[1] === tag) {
          suffixes.push(suffix);
        }
      }
    }
  }
  return { tag, suffixes };
}

export async function resolveMutableFileOperandSnapshot(params: {
  argv: string[];
  sourceArgv?: string[];
  literalPath?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd: string | undefined;
  shellCommand: string | null;
  expansions?: ReadonlySet<number>;
  separateExecutableBinding?: boolean;
}): Promise<{ ok: true; snapshot: SystemRunApprovalFileOperand | null } | SystemRunBindingFailure> {
  const target = await resolveSystemRunMutableFileOperandTarget(params);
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
  const firstExpansion = params.expansions?.values().next().value ?? Infinity;
  let filePath =
    firstExpansion <= (target.additionalFileIndices?.at(-1) ?? target.argvIndex)
      ? undefined
      : target.powerShellFile
        ? path.resolve(params.cwd ?? process.cwd(), target.powerShellFile)
        : await resolveShellScriptPath(
            target.programFile ?? params.argv[target.argvIndex],
            params.cwd,
            params.literalPath,
          );
  if (!filePath) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  if (target.interpreter === "node") {
    const entry = await resolveNodeEntry(filePath).catch(() => undefined);
    if (!entry) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires an existing script operand",
      };
    }
    filePath = entry;
  }
  if (target.interpreter === "python") {
    const entries = await readdir(filePath, { withFileTypes: true }).catch(() => null);
    if (entries) {
      const windows = process.platform === "win32";
      const extension = windows ? /\.pyd$/iu : /\.so$/iu;
      const packageSource = windows ? /^__init__\.py[wc]?$/iu : /^__init__\.pyc?$/iu;
      const neighbor = await readdir(path.join(filePath, "__main__"), {
        withFileTypes: true,
      }).catch((error: unknown) => (isMissingPathError(error) ? [] : null));
      const extensions = [
        ...entries.filter((item) => /^__main__\./iu.test(item.name)),
        ...(neighbor ?? []).filter((item) => /^__init__\./iu.test(item.name)),
      ].filter((item) => !item.isDirectory() && extension.test(item.name));
      const build = extensions.length ? await systemPythonBuild(params) : undefined;
      const names = windows
        ? ["__main__.py", "__main__.pyw", "__main__.pyc"]
        : ["__main__.py", "__main__.pyc"];
      const mayIgnoreCase = windows || process.platform === "darwin";
      let entry: string | undefined;
      for (const name of names) {
        const exact = entries.some((item) => item.name === name);
        if (!exact && !mayIgnoreCase) {
          continue;
        }
        const candidate = await stat(path.join(filePath, name)).catch((error: unknown) =>
          isMissingPathError(error) ? undefined : null,
        );
        if (candidate === null) {
          break;
        }
        if (candidate?.isFile()) {
          entry = exact ? name : undefined;
          break;
        }
      }
      if (
        !entry ||
        !neighbor ||
        neighbor.some((item) => !item.isDirectory() && packageSource.test(item.name)) ||
        extensions.some((item) => {
          const abi = CPYTHON_EXTENSION.exec(item.name);
          return (
            !build ||
            !abi ||
            (abi[1] === build.tag && (!build.suffixes.length || build.suffixes.includes(abi[0])))
          );
        })
      ) {
        return {
          ok: false,
          message: "SYSTEM_RUN_DENIED: approval requires an unambiguous Python entry file",
        };
      }
      filePath = path.join(filePath, entry);
    }
  }
  const file = await snapshotFileOperandAtPath({ argvIndex: target.argvIndex, filePath });
  if (!file.ok) {
    return file;
  }
  for (const argvIndex of target.additionalFileIndices ?? []) {
    const input = await resolveShellScriptPath(
      params.argv[argvIndex],
      params.cwd,
      params.literalPath,
    );
    if (!input) {
      return { ok: false, message: "SYSTEM_RUN_DENIED: approval requires a stable script operand" };
    }
    const lint = await snapshotFileOperandAtPath({ argvIndex, filePath: input });
    if (!lint.ok) {
      return lint;
    }
    file.snapshot.sha256 = sha256Hex(JSON.stringify([file.snapshot.sha256, lint.snapshot]));
  }
  if (!target.powerShellFile || (params.separateExecutableBinding && !target.consoleFile)) {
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
  viaShell?: boolean;
  directories?: ApprovedCwdSnapshot[];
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

function preservesEnvLookup(name: string, value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  if (name === "-u" || name === "--unset") {
    return !/^PATH(?:EXT)?$/iu.test(value);
  }
  return name === "-C" || name === "--chdir";
}

function resolvePayloadWrappers(argv: string[]) {
  return resolveExecWrapperTrustPlan(argv, undefined, "posix-shell");
}

async function resolveLoginDirectory(
  directory: string,
  cwd: string | undefined,
  argv: string[],
  launch: { cwd?: string; env?: NodeJS.ProcessEnv; viaShell?: boolean },
) {
  if (process.platform !== "win32" || !/^(?:[\\/]|[a-z]:(?![\\/]))/iu.test(directory)) {
    return resolveShellScriptPath(directory, cwd, true);
  }
  const drive = /^\/([a-zA-Z])(?:\/([^:\\]*))?$/u.exec(directory);
  if (!drive?.[1] || directory.split("/").includes("..")) {
    return undefined;
  }
  const executable = argv[0] ?? "";
  let env = launch.env;
  const explicit = looksLikeExplicitPathToken(executable);
  if (explicit) {
    if (
      !path.isAbsolute(executable) &&
      (launch.viaShell || !launch.cwd || executable.includes(":"))
    ) {
      return undefined;
    }
  } else {
    const search =
      resolveEnvironmentValue(env, "PATH") ?? resolveEnvironmentValue(process.env, "PATH") ?? "";
    const entries = search.split(";");
    const ambiguous = entries.findIndex(
      (entry) => entry && (!path.isAbsolute(entry) || entry !== entry.trim()),
    );
    if (ambiguous !== -1) {
      env = { ...env, PATH: entries.slice(0, ambiguous).join(";") };
    }
  }
  const launcher = await resolveExternalLauncher(argv, {
    cwd: launch.cwd,
    env,
    shellCommand: false,
  });
  if (!(await isInstalledGitExecutable(launcher, "shell"))) {
    return undefined;
  }
  if (!launch.viaShell) {
    const selected = await resolveWindowsExecutablePathAsync(
      executable,
      launch.env ?? process.env,
      explicit ? launch.cwd : undefined,
    );
    if (
      !path.isAbsolute(selected) ||
      path.resolve(launch.cwd ?? process.cwd(), selected).toLowerCase() !==
        launcher.resolvedPath?.toLowerCase()
    ) {
      return undefined;
    }
  }
  return resolveShellScriptPath(`${drive[1].toUpperCase()}:/${drive[2] ?? ""}`, cwd, true);
}

function redirectedLoginCommand(
  words: string[],
  directories: string[],
): string[] | SystemRunBindingFailure | null {
  const recordDirectory = (options: { name: string; value?: string }[]) => {
    const directory = options.findLast(({ name }) => name === "-C" || name === "--chdir")?.value;
    if (directory && !/^\.(?:\/+\.)*\/*$/u.test(directory)) {
      directories.push(directory);
    }
  };
  let first = 0;
  for (const word of words) {
    const assignment = word.replace(/^(\w+)\+=/u, "$1=");
    if (!isEnvAssignmentToken(assignment)) {
      break;
    }
    words[first++] = assignment;
  }
  if (first === words.length) {
    return [];
  }
  const argv = words.slice(first);
  const { prelude: env } = inspectEnvInvocation(argv);
  const assignments = words.slice(0, first);
  const prefixChangesLookup = !assignments.every(isLookupPreservingAssignment);
  if (env?.splitArgv) {
    return argv;
  }
  let child = argv;
  let needsAbsolutePath = false;
  if (env) {
    let index = env.commandIndex;
    while (argv[index]?.includes("=")) {
      index++;
    }
    const entries = argv.slice(env.commandIndex, index).filter(isEnvAssignmentToken);
    assignments.push(...argv.slice(1, env.commandIndex).filter(isEnvAssignmentToken), ...entries);
    child = argv.slice(index);
    for (const { name, value } of env.options) {
      if (preservesEnvLookup(name, value)) {
        continue;
      }
      if (
        name === "-u" ||
        name === "--unset" ||
        name === "-" ||
        name === "--ignore-environment" ||
        name === "-i"
      ) {
        needsAbsolutePath = true;
      } else {
        child = [...argv.slice(0, env.commandIndex), ...entries, ...child];
        break;
      }
    }
    recordDirectory(env.options);
  }
  if (env || SHELL_BUILTIN_DISPATCHERS.has(argv[0] ?? "") || argv[0] === "exec") {
    let normalized = child;
    for (;;) {
      const plan = resolvePayloadWrappers(normalized);
      if (!plan.policyBlocked) {
        child = normalized;
        break;
      }
      if (
        plan.blockedWrapper !== "env" ||
        (env && plan.wrapperInvocations.some(({ wrapper }) => wrapper !== "env"))
      ) {
        break;
      }
      const { prelude, changesLookup } = inspectEnvInvocation(plan.argv);
      if (
        !prelude?.usesModifiers ||
        prelude.splitArgv ||
        changesLookup ||
        !prelude.options.every(({ name, value }) => preservesEnvLookup(name, value))
      ) {
        if (!env) {
          return null;
        }
        break;
      }
      const { commandIndex, assignmentKeys } = prelude;
      const entries = plan.argv.slice(commandIndex - assignmentKeys.length, commandIndex);
      if (!entries.every(isLookupPreservingAssignment) || plan.argv[commandIndex]?.includes("=")) {
        return null;
      }
      assignments.push(...entries);
      recordDirectory(prelude.options);
      normalized = normalized.toSpliced(normalized.length - plan.argv.length + 1, commandIndex - 1);
    }
  }
  if (needsAbsolutePath || assignments.some((word) => word.startsWith("PATH="))) {
    const chain = resolvePayloadWrappers(prefixChangesLookup ? argv : child).dispatchChain;
    if (!chain?.every(([file]) => path.isAbsolute(file ?? ""))) {
      return needsAbsolutePath
        ? { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE }
        : UNBOUND_LOOKUP;
    }
  }
  const step = resolveMutableShellStep(child, "posix-shell");
  if (step.blockedCommand === "lookup" || (argv.length === 1 && argv[0] === "exec")) {
    return [];
  }
  if (hasPosixShellStartupEnvironment({ argv: assignments, executable: step.executable })) {
    return null;
  }
  return child;
}

type ShellSpan = { end: number; literal?: string | null };

function ansiCLiteral(text: string): string | null {
  for (const [escape, unknown] of text.matchAll(
    /\\(?:[abefnrtvE\\'"?]|x[\da-fA-F]{1,2}|[0-7]{1,3}|(.))/gsu,
  )) {
    if (unknown) {
      return null;
    }
    const code = decodeShellText(escape, "ansi-c").charCodeAt(0);
    if (code === 0 || code > 127) {
      return null;
    }
  }
  return decodeShellText(text, "ansi-c");
}

async function shellExpansionSpans(source: string, shell: string) {
  const parse = await getBashParserForCommandExplanation();
  const tree = parse(source);
  try {
    if (tree.rootNode.hasError) {
      return null;
    }
    const parts = tree.rootNode.descendantsOfType([
      "simple_expansion",
      "expansion",
      "command_substitution",
      "process_substitution",
      "arithmetic_expansion",
      "ansi_c_string",
      "translated_string",
    ]);
    const spans = new Map<number, ShellSpan>();
    const substitutions: string[][] = [];
    for (const part of parts) {
      const span: ShellSpan = { end: part.endIndex };
      spans.set(part.startIndex, span);
      if (part.type === "ansi_c_string") {
        span.literal = shell === "bash" || shell === "zsh" ? ansiCLiteral(part.text) : null;
      } else if (part.type === "command_substitution") {
        const command = part.firstNamedChild;
        if (part.childCount !== 3 || (part.text.startsWith("`") && part.text.includes("\\"))) {
          return null;
        }
        const redirect =
          command?.type === "redirected_statement" && command.childCount === 1
            ? command.firstChild
            : command;
        if (
          redirect?.type === "file_redirect" &&
          redirect.childCount === 2 &&
          redirect.firstChild?.type === "<"
        ) {
          continue;
        }
        if (command?.type !== "command") {
          return null;
        }
        const name = command.firstNamedChild?.text;
        if (
          name === "echo" ||
          name === "pwd" ||
          (name === "printf" && /^["']?[%\w.]/u.test(command.namedChild(1)?.text ?? ""))
        ) {
          continue;
        }
        const words = splitShellArgs(command.text, { rejectShellSyntax: true });
        if (
          !words?.[0] ||
          [".", "source", "eval"].includes(words[0]) ||
          isEnvAssignmentToken(words[0]) ||
          resolvePayloadWrappers(words).dispatchChain?.length !== 1 ||
          extractShellWrapperInlineCommand(words) !== null ||
          hasUnquotedShellExpansionSource(command.text, shell === "zsh")
        ) {
          return null;
        }
        substitutions.push(words);
      } else if (part.type === "process_substitution" || /`|[<>]\(/u.test(part.text)) {
        return null;
      }
    }
    return { spans, substitutions };
  } finally {
    tree.delete();
  }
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
  viaShell?: boolean;
  existingGrant?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  shellCommand?: string | null;
  allowCommandTextBinding?: boolean;
}): Promise<SystemRunMutableFileBindingResult> {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  const commands: string[][] = [];
  const directories: ApprovedCwdSnapshot[] = [];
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
      const shell = resolveMutableShellStep(argv);
      const zsh = shell.executable === "zsh";
      const expansions = new Set<number>();
      const expanded = (index: number) => {
        expansions.add(index);
      };
      const redirects = !params.existingGrant && /[<>]/u.test(text);
      const operand = redirects ? resolvePosixShellOperand(shell.argv, shell.executable) : null;
      const raw = operand?.inline ? shell.argv[operand.index] : undefined;
      let redirectedLogin = false;
      let unsupportedRedirect = false;
      let payloadCwd = params.cwd;
      let needsExpansionSpans = false;
      let uncertainLiteral = false;
      const splitPayload = (source: string, spans?: ReadonlyMap<number, ShellSpan>) =>
        splitShellArgs(source, {
          rejectShellSyntax: true,
          allowLiteralTilde: redirects,
          fileRedirects: redirects
            ? {
                shell: shell.executable,
                onUnsupported: () => {
                  unsupportedRedirect = true;
                },
                expansion: (start, index) => {
                  needsExpansionSpans = true;
                  const span = spans?.get(start);
                  if (index !== undefined && span && span.literal == null) {
                    uncertainLiteral ||= span.literal === null;
                    expanded(index);
                  }
                  return span;
                },
                onRedirect: () => {
                  redirectedLogin = true;
                },
              }
            : undefined,
          onUnquotedTilde: (index, prefix) => {
            if (
              !redirects ||
              !prefix ||
              (zsh ? prefix.includes("=") : isEnvAssignmentToken(prefix))
            ) {
              expanded(index);
            }
          },
          onUnquotedZshExpansion: zsh ? expanded : undefined,
          onUnquotedGlob: expanded,
        });
      const source = raw?.trim() === text ? raw : text;
      let payloadArgv = splitPayload(source);
      let substitutions: string[][] = [];
      if (!payloadArgv && redirects && (needsExpansionSpans || /[<>]\(/u.test(source))) {
        const parsed = await shellExpansionSpans(source, shell.executable).catch(() => null);
        if (!parsed) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        expansions.clear();
        payloadArgv = splitPayload(source, parsed.spans);
        substitutions = parsed.substitutions;
      }
      if (source !== text && !redirectedLogin) {
        expansions.clear();
        payloadArgv = splitPayload(text);
      }
      const sourceArgv = payloadArgv ?? undefined;
      if (unsupportedRedirect) {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: approval cannot verify this shell redirection. Use separate commands or an explicit output file with 2>&1.",
        };
      }
      if (redirectedLogin && payloadArgv) {
        const changes: string[] = [];
        const command = redirectedLoginCommand(payloadArgv, changes);
        if (command && !Array.isArray(command)) {
          return command;
        }
        if (!command) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        for (const directory of changes) {
          if (
            (expansions.values().next().value ?? Infinity) <
            payloadArgv.length - command.length
          ) {
            return { ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE };
          }
          const resolved = await resolveLoginDirectory(directory, payloadCwd, argv, params);
          if (!resolved) {
            return { ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE };
          }
          const captured = await captureApprovedCwdSnapshot(resolved);
          if (!captured.ok) {
            return captured;
          }
          directories.push(captured.snapshot);
          payloadCwd = captured.snapshot.cwd;
        }
        if (expansions.size) {
          const { policyArgv } = resolvePayloadWrappers(command);
          const offset = payloadArgv.length - policyArgv.length;
          const target = await resolveSystemRunMutableFileOperandTarget({
            argv: policyArgv,
            sourceArgv: payloadArgv,
            literalPath: true,
            cwd: payloadCwd,
            env: params.env,
            shellCommand: null,
            expansions: new Set(Array.from(expansions, (index) => index - offset)),
          });
          redirectedLogin =
            target.ok &&
            target.argvIndex !== null &&
            (expansions.values().next().value ?? 0) > offset + target.argvIndex;
          if (!redirectedLogin && changes.length) {
            return { ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE };
          }
          if (!redirectedLogin && uncertainLiteral) {
            return {
              ok: false,
              message:
                "SYSTEM_RUN_DENIED: approval cannot verify this shell literal. Retry with an explicit path in ordinary quotes.",
            };
          }
        }
        payloadArgv = redirectedLogin ? command : null;
      }
      if (!payloadArgv) {
        if (substitutions.length) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        redirectedLogin = false;
        payloadArgv = await resolveCompoundLoginPayload(text, argv, zsh, params.cwd, params.env);
      }
      if (!payloadArgv) {
        return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
      }
      if (!redirectedLogin && payloadArgv.length && expansions.size) {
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
        const plan = redirectedLogin
          ? resolvePayloadWrappers(payloadArgv)
          : resolveExecWrapperTrustPlan(payloadArgv);
        if (plan.policyBlocked) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        let env: string[] | undefined;
        let cleared = false;
        for (const { wrapper, sourceArgv: invocation } of plan.wrapperInvocations) {
          if (redirectedLogin && wrapper === "env" && !cleared) {
            env ??= invocation;
          } else if (!env && wrapper === "exec") {
            cleared ||= Boolean(resolveOptionCarrier(invocation)?.clearsEnvironment);
          } else if (env || !SHELL_BUILTIN_DISPATCHERS.has(wrapper)) {
            return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
          }
        }
        bindingArgv = env ?? plan.argv;
      }
      const offset = redirectedLogin && sourceArgv ? sourceArgv.length - bindingArgv.length : 0;
      for (const child of substitutions) {
        const input = { argv: child, cwd: params.cwd, env: params.env };
        const { segments } = await analyzeArgvCommand(input);
        if (!segments[0]?.resolution?.execution.resolvedPath) {
          return { ok: false, message: APPROVAL_UNBINDABLE_COMMAND_DENIED_MESSAGE };
        }
        const nested = await resolveMutableFileOperandSnapshot({
          ...input,
          literalPath: true,
          shellCommand: null,
        });
        if (!nested.ok) {
          return nested;
        }
        if (nested.snapshot) {
          operands.push({
            kind: "mutable",
            argv: child,
            snapshot: nested.snapshot,
            loginShellPayload: true,
          });
        }
        const launch = await prepareSystemRunExecutableIdentityBinding({
          ...input,
          segments,
          shellCommand: false,
        });
        if (!launch.ok) {
          return launch;
        }
        operands.push(...launch.binding.operands);
      }
      const payload = bindingArgv.length
        ? await resolveMutableFileOperandSnapshot({
            argv: bindingArgv,
            sourceArgv: redirectedLogin ? sourceArgv : undefined,
            literalPath: redirectedLogin,
            env: params.env,
            cwd: payloadCwd,
            shellCommand: null,
            expansions: offset
              ? new Set(Array.from(expansions, (index) => index - offset))
              : expansions,
          })
        : null;
      if (
        payload &&
        !payload.ok &&
        (payload.reason !== "unsupported-command-shape" ||
          (redirectedLogin && !isSystemRunCommandTextBoundInterpreterInvocation(bindingArgv)))
      ) {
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
    binding: { commands, operands, directories },
  };
}

async function prepareMutableFileBindingsForSegments(params: {
  segments: ExecCommandSegment[];
  existingGrant?: boolean;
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
  const viaShell = params.shellCommand ?? true;
  const ordinary = await prepareMutableFileBindingsForArgv({
    commands: ordinaryCommands,
    viaShell,
    existingGrant: params.existingGrant,
    env: params.env,
    cwd: params.cwd,
  });
  if (!ordinary.ok) {
    return ordinary;
  }
  const executables = await prepareSystemRunExecutableIdentityBinding({
    ...params,
    segments,
    shellCommand: viaShell,
  });
  if (!executables.ok) {
    return executables;
  }
  return {
    ok: true,
    binding: {
      ...ordinary.binding,
      viaShell,
      operands: [...ordinary.binding.operands, ...executables.binding.operands],
    },
  };
}

export async function prepareSystemRunExecutableIdentityBinding(params: {
  segments: readonly ExecCommandSegment[];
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
  existingGrant?: boolean;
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
      existingGrant: params.existingGrant,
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
      existingGrant: params.existingGrant,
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
    existingGrant: params.existingGrant,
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
    viaShell: params.binding.viaShell,
    cwd: params.cwd,
    env: params.env,
  });
  const directories = params.binding.directories ?? [];
  if (
    !current.ok ||
    directories.length !== (current.binding.directories?.length ?? 0) ||
    directories.some((expected, index) => {
      const actual = current.binding.directories?.[index];
      return (
        !actual || actual.cwd !== expected.cwd || !sameFileIdentity(expected.stat, actual.stat)
      );
    })
  ) {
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
