import {
  normalizeNullableString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import type { ExecAllowlistEntry } from "../infra/exec-approvals.types.js";
import {
  buildCwdBoundHashedArgPattern,
  matchesCwdBoundArgPattern,
  isInstalledGitShell,
  isPosixScriptShell,
  isShellApplet,
  isVerifiedShellApplet,
  realpathForExec,
  resolveCommandResolutionFromArgv,
  resolveExternalLauncher,
} from "../infra/exec-command-resolution.js";
import {
  extractEnvAssignmentKeysFromDispatchWrappers,
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
  POSIX_SHELL_WRAPPERS,
  normalizeExecutableToken,
  resolveShellWrapperTransportArgv,
} from "../infra/exec-wrapper-resolution.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
} from "../infra/host-env-security.js";
import {
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  isSystemShellPath,
  prepareShellReceiver,
  resolveMutableFileOperandSnapshot,
  revalidateApprovedMutableFileOperand,
  revalidateSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { formatExecCommand, resolveSystemRunCommandRequest } from "../infra/system-run-command.js";
import {
  type ApprovedCwdSnapshot,
  captureApprovedCwdSnapshot,
  APPROVAL_CWD_DRIFT_DENIED_MESSAGE,
  revalidateApprovedCwdSnapshot,
} from "../infra/system-run-cwd-binding.js";
import { snapshotFileOperandAtPath } from "../infra/system-run-file-snapshot.js";
import {
  APPROVAL_UNBOUND_LAUNCHER_MESSAGE,
  type SystemRunBindingFailure,
  unwrapArgvForMutableOperand,
} from "../infra/system-run-mutable-file-operand.js";
import { pathLooksMutableForShellPayload } from "../infra/system-run-mutable-file-policy.js";
import { isAmbiguousShellScriptPath } from "../infra/system-run-shell-file-operand.js";

type SystemRunPrepareEnv =
  | {
      ok: true;
      env: Record<string, string>;
    }
  | {
      ok: false;
      message: string;
    };
export function buildEnvOverrideRejectionMessage(params: {
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
}): string {
  const details: string[] = [];
  if (params.rejectedOverrideBlockedKeys.length > 0) {
    details.push(`blocked override keys: ${params.rejectedOverrideBlockedKeys.join(", ")}`);
  }
  if (params.rejectedOverrideInvalidKeys.length > 0) {
    details.push(
      `invalid non-portable override keys: ${params.rejectedOverrideInvalidKeys.join(", ")}`,
    );
  }
  return `SYSTEM_RUN_DENIED: environment override rejected (${details.join("; ")})`;
}

export function getEnvAssignmentError(argv: string[]): string | undefined {
  const envAssignmentKeys = extractEnvAssignmentKeysFromDispatchWrappers(argv);
  const envAssignmentOverrides =
    envAssignmentKeys.length > 0
      ? Object.fromEntries(envAssignmentKeys.map((key) => [key, "1"]))
      : undefined;
  const envAssignmentDiagnostics = inspectHostExecEnvOverrides({
    overrides: envAssignmentOverrides,
    blockPathOverrides: true,
  });
  if (envAssignmentDiagnostics.rejectedOverrideBlockedKeys.length > 0) {
    const keys = envAssignmentDiagnostics.rejectedOverrideBlockedKeys;
    const guidance = keys.some((key) => key.toUpperCase() === "PYTHONPLATLIBDIR")
      ? " Remove the assignment and retry with a Python interpreter packaged for your library layout."
      : " Remove the listed assignments and retry.";
    return `SYSTEM_RUN_DENIED: command env assignment rejected (blocked env assignment keys: ${keys.join(", ")})${guidance}`;
  }
  return undefined;
}

function buildSystemRunPrepareCoverageEnv(params: {
  argv: string[];
  env?: Record<string, string> | null;
}): SystemRunPrepareEnv {
  const diagnostics = inspectHostExecEnvOverrides({
    overrides: params.env ?? undefined,
    blockPathOverrides: true,
  });
  if (
    diagnostics.rejectedOverrideBlockedKeys.length > 0 ||
    diagnostics.rejectedOverrideInvalidKeys.length > 0
  ) {
    return {
      ok: false,
      message: buildEnvOverrideRejectionMessage(diagnostics),
    };
  }
  const envOverrides = sanitizeSystemRunEnvOverrides({
    overrides: params.env ?? undefined,
    shellWrapper: isShellWrapperInvocation(params.argv),
  });
  return {
    ok: true,
    env: sanitizeHostExecEnv({
      overrides: envOverrides,
      blockPathOverrides: true,
    }),
  };
}

export async function hardenApprovedExecutionPaths(params: {
  approvedByAsk: boolean;
  argv: string[];
  shellCommand: string | null;
  cwd: string | undefined;
}): Promise<
  | {
      ok: true;
      argv: string[];
      cwd: string | undefined;
      approvedCwdSnapshot: ApprovedCwdSnapshot | undefined;
    }
  | { ok: false; message: string }
> {
  if (!params.approvedByAsk) {
    return {
      ok: true,
      argv: params.argv,
      cwd: params.cwd,
      approvedCwdSnapshot: undefined,
    };
  }

  const canonicalCwd = await captureApprovedCwdSnapshot(params.cwd ?? process.cwd());
  if (!canonicalCwd.ok) {
    return canonicalCwd;
  }
  const hardened = {
    ok: true as const,
    argv: params.argv,
    cwd: canonicalCwd.snapshot.cwd,
    approvedCwdSnapshot: canonicalCwd.snapshot,
  };

  if (await isAmbiguousShellScriptPath(params.argv[0] ?? "", hardened.cwd)) {
    return {
      ok: false,
      message:
        "SYSTEM_RUN_DENIED: the executable path is ambiguous. Retry with the intended absolute executable path and an explicit working directory.",
    };
  }
  const resolution = await resolveCommandResolutionFromArgv(
    params.argv,
    hardened.cwd,
    undefined,
    process.platform,
    {
      literalArgv: true,
    },
  );
  if (
    params.argv.length === 0 ||
    params.shellCommand !== null ||
    (resolution?.wrapperChain?.length ?? 0) !== 0
  ) {
    return hardened;
  }

  const execution = resolution?.execution;
  const applet = execution && isShellApplet(execution);
  if (applet && !(await isVerifiedShellApplet(execution))) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const pinnedExecutable = applet
    ? execution.resolvedPath
    : (execution?.resolvedRealPath ?? execution?.resolvedPath);
  if (!pinnedExecutable) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable executable path",
    };
  }
  if (pinnedExecutable === params.argv[0]) {
    return hardened;
  }
  const argv = [...params.argv];
  argv[0] = pinnedExecutable;
  return { ...hardened, argv };
}

export async function prepareSystemRunReceiver(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowlist?: readonly ExecAllowlistEntry[];
}) {
  if (process.platform === "win32") {
    return undefined;
  }
  const argv = resolveShellWrapperTransportArgv(params.argv);
  if (!argv || !POSIX_SHELL_WRAPPERS.has(normalizeExecutableToken(argv[0] ?? ""))) {
    return undefined;
  }
  const receiver = await prepareShellReceiver({ ...params, argv });
  if (!receiver.ok) {
    return receiver;
  }
  if (isSystemShellPath(argv[0] ?? "")) {
    return { ...receiver, snapshot: undefined };
  }
  const argvIndex = params.argv.length - argv.length;
  const bound = receiver.binding.operands[0]?.snapshot;
  if (bound?.sha256) {
    return { ...receiver, snapshot: { argvIndex, path: bound.path, sha256: bound.sha256 } };
  }
  const file = await snapshotFileOperandAtPath({ argvIndex, filePath: receiver.realPath });
  return file.ok ? { ...receiver, snapshot: file.snapshot } : file;
}

export async function buildSystemRunApprovalPlan(
  params: {
    command?: unknown;
    rawCommand?: unknown;
    env?: Record<string, string> | null;
    cwd?: unknown;
    agentId?: unknown;
    sessionKey?: unknown;
  },
  bindApproval = true,
  allowlist: readonly ExecAllowlistEntry[] = [],
): Promise<
  { ok: true; plan: SystemRunApprovalPlan; env: Record<string, string> } | SystemRunBindingFailure
> {
  const command = resolveSystemRunCommandRequest({
    command: params.command,
    rawCommand: params.rawCommand,
  });
  if (!command.ok) {
    return { ok: false, message: command.message };
  }
  if (command.argv.length === 0) {
    return { ok: false, message: "command required" };
  }
  const assignmentError = getEnvAssignmentError(command.argv);
  if (assignmentError) {
    return { ok: false, message: assignmentError };
  }
  if (bindApproval && command.shellPayload === null && isBlockedShellWrapperCommand(command.argv)) {
    return {
      ok: false,
      reason: "unsupported-command-shape",
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
    };
  }
  let cwd = readNonBlankString(params.cwd);
  if (!bindApproval) {
    try {
      cwd = await realpathForExec(cwd ?? process.cwd());
    } catch {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: working directory does not exist or is inaccessible",
      };
    }
  }
  const hardening = await hardenApprovedExecutionPaths({
    approvedByAsk: bindApproval,
    argv: command.argv,
    shellCommand: command.shellPayload,
    cwd,
  });
  if (!hardening.ok) {
    return hardening;
  }
  const preparedEnv = buildSystemRunPrepareCoverageEnv({ argv: hardening.argv, env: params.env });
  if (!preparedEnv.ok) {
    return preparedEnv;
  }
  const commandText = formatExecCommand(hardening.argv);
  const commandPreview =
    command.previewText && command.previewText !== commandText ? command.previewText : null;
  const mutableFileOperand = bindApproval
    ? await resolveMutableFileOperandSnapshot({
        argv: hardening.argv,
        env: preparedEnv.env,
        cwd: hardening.cwd,
        shellCommand: command.shellPayload,
      })
    : { ok: true as const, snapshot: null };
  if (!mutableFileOperand.ok) {
    return mutableFileOperand;
  }
  const receiver =
    bindApproval && command.shellPayload !== null
      ? await prepareSystemRunReceiver({
          argv: hardening.argv,
          env: preparedEnv.env,
          cwd: hardening.cwd,
        })
      : undefined;
  if (receiver && !receiver.ok) {
    return receiver;
  }
  if (mutableFileOperand.snapshot && receiver?.snapshot) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  if (mutableFileOperand.snapshot && command.shellPayload === null) {
    const { argv, launchers } = unwrapArgvForMutableOperand(hardening.argv);
    if (isPosixScriptShell(argv[0] ?? "")) {
      for (const name of [...launchers, argv[0] ?? ""]) {
        const execution = await resolveExternalLauncher([name], {
          cwd: hardening.cwd,
          shellCommand: false,
        });
        const { resolvedPath } = execution;
        if (resolvedPath && !(await pathLooksMutableForShellPayload(resolvedPath))) {
          continue;
        }
        if (!launchers.length && resolvedPath && hardening.cwd) {
          if (await isInstalledGitShell(execution)) {
            continue;
          }
          const hash = buildCwdBoundHashedArgPattern(argv, hardening.cwd, process.platform);
          if (
            allowlist.some(
              (entry) => entry.pattern === resolvedPath && matchesCwdBoundArgPattern(entry, hash),
            )
          ) {
            continue;
          }
          return {
            ok: false,
            message:
              "SYSTEM_RUN_DENIED: approval cannot verify the shell launcher. No approval request was created. Use a trusted installation of the intended shell where the node account cannot change the launcher, its directory or any symlinks. Then review the command interactively with that absolute path and the same working directory.",
          };
        }
        return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
      }
    }
  }
  return {
    ok: true,
    env: preparedEnv.env,
    plan: {
      argv: hardening.argv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview,
      agentId: normalizeNullableString(params.agentId),
      sessionKey: normalizeNullableString(params.sessionKey),
      mutableFileOperand: mutableFileOperand.snapshot ?? receiver?.snapshot,
    },
  };
}

export async function revalidateApprovedExecutionPaths(params: {
  argv: string[];
  cwd?: string;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
  env?: NodeJS.ProcessEnv;
  mutableFileOperand?: SystemRunApprovalPlan["mutableFileOperand"];
  executableBinding?: SystemRunMutableFileBinding;
}): Promise<{ kind: "cwd" | "script" | "executable"; message: string } | undefined> {
  if (
    params.approvedCwdSnapshot &&
    !(await revalidateApprovedCwdSnapshot(params.approvedCwdSnapshot))
  ) {
    return { kind: "cwd", message: APPROVAL_CWD_DRIFT_DENIED_MESSAGE };
  }
  if (
    params.mutableFileOperand &&
    !(await revalidateApprovedMutableFileOperand({
      snapshot: params.mutableFileOperand,
      env: params.env,
      argv: params.argv,
      cwd: params.cwd,
    }))
  ) {
    return { kind: "script", message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE };
  }
  if (params.executableBinding) {
    const current = await revalidateSystemRunMutableFileBinding({
      binding: params.executableBinding,
      cwd: params.cwd,
    });
    if (!current.ok) {
      return { kind: "executable", message: current.message };
    }
  }
  return undefined;
}
