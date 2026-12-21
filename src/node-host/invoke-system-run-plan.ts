import {
  normalizeNullableString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import { planShellAuthorization } from "../infra/exec-authorization-plan.js";
import { buildReviewedShellCommandFromPlan } from "../infra/exec-authorization-render.js";
import {
  realpathForExec,
  resolveCommandResolutionFromArgv,
} from "../infra/exec-command-resolution.js";
import {
  extractShellWrapperCommand,
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
} from "../infra/exec-wrapper-resolution.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
} from "../infra/host-env-security.js";
import {
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  prepareSystemRunExecutableIdentityBinding,
  resolveMutableFileOperandSnapshot,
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
import { revalidateApprovedMutableFileOperand } from "../infra/system-run-file-snapshot.js";
import type { SystemRunBindingFailure } from "../infra/system-run-mutable-file-operand.js";
import { isLikelyScriptLikePath } from "../infra/system-run-mutable-file-policy.js";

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

export function buildSystemRunPrepareCoverageEnv(params: {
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
    env: sanitizeHostExecEnv({ overrides: envOverrides, blockPathOverrides: true }),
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

  const resolution = await resolveCommandResolutionFromArgv(params.argv, hardened.cwd);
  if (
    params.argv.length === 0 ||
    params.shellCommand !== null ||
    (resolution?.wrapperChain?.length ?? 0) !== 0
  ) {
    return hardened;
  }

  const pinnedExecutable =
    resolution?.execution.resolvedRealPath ?? resolution?.execution.resolvedPath;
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

async function prepareNodeShellExecutableBinding(params: {
  argv: string[];
  shellCommand: string;
  shellPayloadIndex: number;
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
}): Promise<
  | { ok: true; argv: string[]; binding: SystemRunMutableFileBinding; commandText: string }
  | { ok: false; message: string }
  | null
> {
  const plan = await planShellAuthorization({
    command: params.shellCommand,
    cwd: params.cwd,
    env: params.env,
  });
  if (!plan.ok || plan.dialect !== "posix-shell" || plan.groups.length !== 1) {
    return null;
  }
  const transport = extractShellWrapperCommand(params.argv, formatExecCommand(params.argv));
  if (
    !transport.isWrapper ||
    transport.command !== params.shellCommand ||
    (params.argv[0] !== "/bin/sh" && params.argv[0] !== "sh")
  ) {
    return null;
  }
  const candidates = plan.groups[0]?.candidates ?? [];
  if (candidates.length !== 1) {
    return null;
  }
  const candidate = candidates[0];
  if (!candidate) {
    return null;
  }
  if (
    candidate.sourceSegment.argv[0]?.includes("/") &&
    (await isLikelyScriptLikePath(candidate.sourceSegment.argv[0] ?? ""))
  ) {
    return null;
  }
  const prepared = await prepareSystemRunExecutableIdentityBinding({
    segments: [candidate.sourceSegment],
    cwd: params.cwd,
    env: params.env,
    shellCommand: false,
  });
  if (!prepared.ok) {
    return prepared;
  }
  if (prepared.binding.operands.length !== 1) {
    return null;
  }
  const rendered = buildReviewedShellCommandFromPlan({ plan, binding: prepared.binding });
  if (!rendered.ok) {
    return { ok: false, message: "SYSTEM_RUN_DENIED: approval cannot safely bind this command" };
  }
  const argv = [...params.argv];
  argv[params.shellPayloadIndex] = rendered.command;
  return {
    ok: true,
    argv,
    binding: prepared.binding,
    commandText: formatExecCommand(argv),
  };
}

export async function buildSystemRunApprovalPlan(
  params: {
    command?: unknown;
    rawCommand?: unknown;
    cwd?: unknown;
    agentId?: unknown;
    sessionKey?: unknown;
  },
  bindApproval = true,
): Promise<{ ok: true; plan: SystemRunApprovalPlan } | SystemRunBindingFailure> {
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
  const shellPayloadIndex = command.shellPayload ? command.argv.indexOf(command.shellPayload) : -1;
  const shellBinding =
    bindApproval && shellPayloadIndex >= 0
      ? await prepareNodeShellExecutableBinding({
          argv: hardening.argv,
          shellCommand: command.shellPayload ?? "",
          shellPayloadIndex,
          cwd: hardening.cwd,
        })
      : null;
  if (shellBinding && !shellBinding.ok) {
    return shellBinding;
  }
  const commandText = shellBinding?.commandText ?? formatExecCommand(hardening.argv);
  const planArgv = shellBinding?.argv ?? hardening.argv;
  const commandPreview =
    command.previewText && command.previewText !== commandText ? command.previewText : null;
  const mutableFileOperand =
    bindApproval && !shellBinding
      ? await resolveMutableFileOperandSnapshot({
          argv: hardening.argv,
          cwd: hardening.cwd,
          shellCommand: command.shellPayload,
        })
      : { ok: true as const, snapshot: null };
  if (!mutableFileOperand.ok) {
    return mutableFileOperand;
  }
  return {
    ok: true,
    plan: {
      argv: planArgv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview,
      agentId: normalizeNullableString(params.agentId),
      sessionKey: normalizeNullableString(params.sessionKey),
      mutableFileOperand: mutableFileOperand.snapshot ?? undefined,
    },
  };
}

export async function revalidateApprovedExecutionPaths(params: {
  argv: string[];
  cwd?: string;
  approvedCwdSnapshot?: ApprovedCwdSnapshot;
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
