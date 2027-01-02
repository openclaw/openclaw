import {
  normalizeNullableString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { matchBoundLoginRule } from "../infra/exec-approvals-allow-always.js";
import {
  evaluateShellAllowlistWithAuthorization,
  resolveLiteralWindowsFileDispatch,
} from "../infra/exec-approvals-allowlist.js";
import type { ExecApprovalsResolved, SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import type { ExecAllowlistEntry } from "../infra/exec-approvals.types.js";
import {
  buildCwdBoundHashedArgPattern,
  isInstalledGitExecutable,
  isPosixScriptShell,
  isShellApplet,
  isVerifiedShellApplet,
  matchesCwdBoundArgPattern,
  realpathForExec,
  resolveCommandResolutionFromArgv,
  resolveExternalLauncher,
} from "../infra/exec-command-resolution.js";
import {
  extractEnvAssignmentKeysFromDispatchWrappers,
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
} from "../infra/exec-wrapper-resolution.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
} from "../infra/host-env-security.js";
import { resolvePowerShellFileOperand } from "../infra/shell-inline-command.js";
import { hasSegmentLoginStartup } from "../infra/shell-wrapper-resolution.js";
import {
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  prepareLoginOperation,
  resolvePreparedFileOperandSnapshot,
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
      overrides?: Record<string, string>;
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
    overrides: envOverrides,
    env: sanitizeHostExecEnv({
      overrides: envOverrides,
      blockPathOverrides: true,
    }),
  };
}

export async function hardenApprovedExecutionPaths(params: {
  approvedByAsk: boolean;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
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
      approvedCwdSnapshot: params.approvedCwdSnapshot,
    };
  }

  let approvedCwdSnapshot = params.approvedCwdSnapshot;
  if (!approvedCwdSnapshot) {
    const canonicalCwd = await captureApprovedCwdSnapshot(params.cwd ?? process.cwd());
    if (!canonicalCwd.ok) {
      return canonicalCwd;
    }
    approvedCwdSnapshot = canonicalCwd.snapshot;
  }
  const hardened = {
    ok: true as const,
    argv: params.argv,
    cwd: approvedCwdSnapshot.cwd,
    approvedCwdSnapshot,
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
    resolution?.dispatch ||
    (resolution?.wrapperChain?.length ?? 0) !== 0
  ) {
    return hardened;
  }

  const execution = resolution?.execution;
  const applet = execution && isShellApplet(execution);
  if (applet && !(await isVerifiedShellApplet(execution))) {
    return { ok: false, message: APPROVAL_UNBOUND_LAUNCHER_MESSAGE };
  }
  const pinnedExecutable =
    applet || resolvePowerShellFileOperand(params.argv)
      ? execution?.resolvedPath
      : (execution?.resolvedRealPath ?? execution?.resolvedPath);
  if (!pinnedExecutable) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable executable path",
    };
  }
  if (
    pinnedExecutable === params.argv[0] ||
    hasSegmentLoginStartup({ argv: params.argv, resolution })
  ) {
    return hardened;
  }
  const argv = [...params.argv];
  argv[0] = pinnedExecutable;
  return { ...hardened, argv };
}

export async function buildSystemRunApprovalPlan(
  params: {
    command?: unknown;
    rawCommand?: unknown;
    pty?: boolean;
    env?: Record<string, string> | null;
    cwd?: unknown;
    agentId?: unknown;
    sessionKey?: unknown;
  },
  bindApproval = true,
  allowlist: readonly ExecAllowlistEntry[] = [],
  nodeId?: string,
  loginApprovals?: Pick<ExecApprovalsResolved, "allowlist" | "file">,
): Promise<
  | {
      ok: true;
      plan: SystemRunApprovalPlan;
      env: Record<string, string>;
      wholeLoginAllowed?: true;
      loginInlineEval?: boolean;
      pty?: true;
      oneShotDirectory?: true;
      loginRule?: {
        id: string;
        binding: string;
        active: boolean;
        unique: boolean;
        scriptPath?: string;
      };
    }
  | SystemRunBindingFailure
> {
  let command = resolveSystemRunCommandRequest({
    command: params.command,
    rawCommand: params.rawCommand,
  });
  if (!command.ok) {
    return { ok: false, message: command.message };
  }
  if (command.argv.length === 0) {
    return { ok: false, message: "command required" };
  }
  const { previewText } = command;
  let cwd = readNonBlankString(params.cwd);
  if (bindApproval && process.platform === "win32" && command.shellPayload) {
    const dispatch = await resolveLiteralWindowsFileDispatch(
      command.argv,
      command.shellPayload,
      cwd,
    );
    if (dispatch) {
      command = resolveSystemRunCommandRequest({ command: dispatch });
      if (!command.ok) {
        return { ok: false, message: command.message };
      }
    }
  }
  const assignmentError = getEnvAssignmentError(command.argv);
  if (assignmentError) {
    return { ok: false, message: assignmentError };
  }
  if (
    bindApproval &&
    command.shellPayload === null &&
    isBlockedShellWrapperCommand(command.argv) &&
    !resolvePowerShellFileOperand(unwrapArgvForMutableOperand(command.argv).argv)
  ) {
    return {
      ok: false,
      reason: "unsupported-command-shape",
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
    };
  }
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
  const agentId = normalizeNullableString(params.agentId);
  const login = bindApproval
    ? await prepareLoginOperation({
        host: "node",
        pty: params.pty,
        argv: hardening.argv,
        cwd: hardening.cwd,
        approvedCwdSnapshot: hardening.approvedCwdSnapshot,
        agentId,
        env: preparedEnv.env,
        overrides: preparedEnv.overrides,
        nodeId,
        approvalsFile: loginApprovals?.file,
      })
    : undefined;
  if (login && !login.ok) {
    return login;
  }
  const commandText = formatExecCommand(hardening.argv);
  const commandPreview = previewText && previewText !== commandText ? previewText : null;
  const loginScript =
    command.shellPayload && login?.binding.operands.find((operand) => !operand.executable);
  const mutableFileOperand =
    bindApproval && !loginScript && login?.preparedOperand === undefined
      ? await resolvePreparedFileOperandSnapshot({
          argv: hardening.argv,
          env: preparedEnv.env,
          cwd: hardening.cwd,
          shellCommand: command.shellPayload,
        })
      : { ok: true as const, snapshot: login?.preparedOperand ?? null };
  if (!mutableFileOperand.ok) {
    return mutableFileOperand;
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
          if (await isInstalledGitExecutable(execution, "shell")) {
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
  const rules = loginApprovals?.allowlist ?? allowlist;
  const boundShell =
    login &&
    matchBoundLoginRule(rules, login.wrappedArgv ?? hardening.argv, login.execution, hardening.cwd);
  let wholeLoginAllowed = Boolean(boundShell);
  if (boundShell && login?.wrappedArgv) {
    const evaluation =
      command.shellPayload &&
      (await evaluateShellAllowlistWithAuthorization({
        command: command.shellPayload,
        shellArgv: login.wrappedArgv,
        transportArgv: hardening.argv,
        allowlist: [...rules],
        safeBins: new Set(),
        cwd: hardening.cwd,
        env: preparedEnv.env,
      }));
    wholeLoginAllowed = Boolean(
      evaluation && evaluation.analysisOk && evaluation.allowlistSatisfied,
    );
  }
  return {
    ok: true,
    env: preparedEnv.env,
    ...(wholeLoginAllowed ? { wholeLoginAllowed: true as const } : {}),
    ...(login ? { loginInlineEval: login.inlineEval } : {}),
    ...(login?.nodePty ? { pty: true as const } : {}),
    ...(login?.oneShotDirectory ? { oneShotDirectory: true as const } : {}),
    ...(login?.rule
      ? {
          loginRule: {
            ...login.rule.preview,
            ...(loginScript ? { scriptPath: loginScript.snapshot.path } : {}),
          },
        }
      : {}),
    plan: {
      argv: hardening.argv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview,
      agentId,
      ...(login ? { loginOperation: login.operation } : {}),
      sessionKey: normalizeNullableString(params.sessionKey),
      mutableFileOperand: mutableFileOperand.snapshot ?? undefined,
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
