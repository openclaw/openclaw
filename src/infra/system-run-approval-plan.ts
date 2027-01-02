import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
import type { SystemRunApprovalFileOperand, SystemRunApprovalPlan } from "./exec-approvals.js";
import { unwrapArgvForMutableOperand } from "./system-run-mutable-file-operand.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";

function normalizeSystemRunApprovalFileOperand(
  candidate: unknown,
  argv: string[],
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
  const filePath =
    unwrapArgvForMutableOperand(argv).powerShell?.kind === "file"
      ? readNonBlankString(candidate.path)
      : normalizeNonEmptyString(candidate.path);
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

export function normalizeSystemRunApprovalPlan(candidate: unknown): SystemRunApprovalPlan | null {
  if (!isRecord(candidate)) {
    return null;
  }
  const argv = normalizeStringArray(candidate.argv);
  const loginOperation = candidate.loginOperation;
  if (
    loginOperation !== undefined &&
    (typeof loginOperation !== "string" || !/^[a-f0-9]{64}$/u.test(loginOperation))
  ) {
    return null;
  }
  if (argv.length === 0) {
    return null;
  }
  const mutableFileOperand = normalizeSystemRunApprovalFileOperand(
    candidate.mutableFileOperand,
    argv,
  );
  if (candidate.mutableFileOperand !== undefined && mutableFileOperand === null) {
    return null;
  }
  const policySnapshot = normalizeExecApprovalPolicySnapshot(candidate.policySnapshot);
  if (candidate.policySnapshot !== undefined && policySnapshot === null) {
    return null;
  }
  const commandText =
    normalizeNonEmptyString(candidate.commandText) ?? normalizeNonEmptyString(candidate.rawCommand);
  if (!commandText) {
    return null;
  }
  return {
    argv,
    ...(loginOperation ? { loginOperation } : {}),
    cwd: readNonBlankString(candidate.cwd) ?? null,
    commandText,
    commandPreview: normalizeNonEmptyString(candidate.commandPreview),
    agentId: normalizeNonEmptyString(candidate.agentId),
    sessionKey: normalizeNonEmptyString(candidate.sessionKey),
    ...(policySnapshot ? { policySnapshot } : {}),
    mutableFileOperand: mutableFileOperand ?? undefined,
  };
}
