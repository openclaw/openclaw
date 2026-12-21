import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
import type { SystemRunApprovalFileOperand, SystemRunApprovalPlan } from "./exec-approvals.js";
import type { SystemRunMutableFileBinding } from "./system-run-approval-binding.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";

function normalizeSystemRunApprovalFileOperand(
  candidate: unknown,
): SystemRunApprovalFileOperand | null | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  if (!isRecord(candidate)) {
    return null;
  }
  const argvIndex =
    typeof candidate.argvIndex === "number" &&
    Number.isInteger(candidate.argvIndex) &&
    candidate.argvIndex >= 0
      ? candidate.argvIndex
      : null;
  const filePath = normalizeNonEmptyString(candidate.path);
  const sha256 = normalizeNonEmptyString(candidate.sha256);
  if (argvIndex === null || !filePath || !sha256) {
    return null;
  }
  return {
    argvIndex,
    path: filePath,
    sha256,
  };
}

function normalizeExecutableBinding(
  candidate: unknown,
): SystemRunMutableFileBinding | null | undefined {
  const operands: SystemRunMutableFileBinding["operands"] = [];
  if (candidate === undefined) {
    return undefined;
  }
  if (
    !isRecord(candidate) ||
    !Array.isArray(candidate.commands) ||
    !Array.isArray(candidate.operands)
  ) {
    return null;
  }
  const commands = candidate.commands.map((command) => normalizeStringArray(command));
  if (commands.some((command) => command.length === 0)) {
    return null;
  }
  for (const rawOperand of candidate.operands) {
    if (!isRecord(rawOperand)) {
      return null;
    }
    const argv = normalizeStringArray(rawOperand.argv);
    const snapshot = normalizeSystemRunApprovalFileOperand(rawOperand.snapshot);
    const invocationPath = normalizeNonEmptyString(rawOperand.invocationPath);
    if (
      argv.length === 0 ||
      !snapshot ||
      (rawOperand.kind !== "mutable" && rawOperand.kind !== "identity") ||
      (rawOperand.kind === "identity" && snapshot.sha256 !== undefined) ||
      (rawOperand.executable === true && !invocationPath) ||
      (rawOperand.executable !== undefined && rawOperand.executable !== true) ||
      (rawOperand.loginShellPayload !== undefined && rawOperand.loginShellPayload !== true)
    ) {
      return null;
    }
    let pathSearch: { path?: string; pathExt?: string } | undefined;
    if (rawOperand.pathSearch !== undefined) {
      if (!isRecord(rawOperand.pathSearch)) {
        return null;
      }
      pathSearch = {
        ...(typeof rawOperand.pathSearch.path === "string"
          ? { path: rawOperand.pathSearch.path }
          : {}),
        ...(typeof rawOperand.pathSearch.pathExt === "string"
          ? { pathExt: rawOperand.pathSearch.pathExt }
          : {}),
      };
    }
    const common = {
      argv,
      ...(pathSearch ? { pathSearch } : {}),
    };
    if (rawOperand.executable === true) {
      operands.push({
        ...common,
        ...(rawOperand.kind === "mutable"
          ? { kind: "mutable" as const, snapshot: snapshot as Required<typeof snapshot> }
          : {
              kind: "identity" as const,
              snapshot: { argvIndex: snapshot.argvIndex, path: snapshot.path },
            }),
        executable: true as const,
        invocationPath: invocationPath as string,
      });
    } else {
      operands.push({
        ...common,
        kind: "mutable" as const,
        snapshot: snapshot as Required<typeof snapshot>,
        ...(rawOperand.loginShellPayload === true ? { loginShellPayload: true as const } : {}),
      });
    }
  }
  return { commands, operands };
}

export function normalizeSystemRunApprovalPlan(candidate: unknown): SystemRunApprovalPlan | null {
  if (!isRecord(candidate)) {
    return null;
  }
  const argv = normalizeStringArray(candidate.argv);
  if (argv.length === 0) {
    return null;
  }
  const mutableFileOperand = normalizeSystemRunApprovalFileOperand(candidate.mutableFileOperand);
  if (candidate.mutableFileOperand !== undefined && mutableFileOperand === null) {
    return null;
  }
  const policySnapshot = normalizeExecApprovalPolicySnapshot(candidate.policySnapshot);
  if (candidate.policySnapshot !== undefined && policySnapshot === null) {
    return null;
  }
  const executableBinding = normalizeExecutableBinding(candidate.executableBinding);
  if (candidate.executableBinding !== undefined && executableBinding === null) {
    return null;
  }
  const commandText =
    normalizeNonEmptyString(candidate.commandText) ?? normalizeNonEmptyString(candidate.rawCommand);
  if (!commandText) {
    return null;
  }
  const transportCommandText = normalizeNonEmptyString(candidate.transportCommandText);
  const transportShellPayload = normalizeNonEmptyString(candidate.transportShellPayload);
  return {
    argv,
    cwd: readNonBlankString(candidate.cwd) ?? null,
    commandText,
    ...(transportCommandText ? { transportCommandText } : {}),
    ...(transportShellPayload ? { transportShellPayload } : {}),
    commandPreview: normalizeNonEmptyString(candidate.commandPreview) ?? null,
    agentId: normalizeNonEmptyString(candidate.agentId) ?? null,
    sessionKey: normalizeNonEmptyString(candidate.sessionKey) ?? null,
    ...(policySnapshot ? { policySnapshot } : {}),
    mutableFileOperand: mutableFileOperand ?? undefined,
    ...(executableBinding ? { executableBinding } : {}),
  };
}
