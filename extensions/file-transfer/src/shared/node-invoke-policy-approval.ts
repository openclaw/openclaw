import type { OpenClawPluginNodeInvokePolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import { bindFileTransferAudit } from "./audit-context.js";
import type { FileTransferAuditOp } from "./audit.js";
import type { FileTransferNodeInvokeCommand } from "./node-invoke-policy-commands.js";
import { evaluateFilePolicy, type FilePolicyKind } from "./policy.js";

export type GrantedAuthorization = {
  ok: true;
  source: "authored" | "literal" | "approval";
  persist: boolean;
  expectedCanonicalPath?: string;
  pendingReapprovalSelector?: string;
  followSymlinks: boolean;
  maxBytes?: number;
};

export function commandKind(command: FileTransferNodeInvokeCommand): FilePolicyKind {
  return command === "file.write" || command === "file.create" ? "write" : "read";
}

export function promptVerb(command: FileTransferNodeInvokeCommand): string {
  return {
    "dir.fetch": "Fetch directory",
    "dir.list": "List directory",
    "file.create": "Create file",
    "file.write": "Write file",
    "file.fetch": "Read file",
    "file.stat": "Read file metadata",
  }[command];
}

/**
 * Prompt titles show the path without the `.` and empty segments the node drops, so padding
 * cannot push the name out of a shortened card. Backslash is a separator only on Windows
 * nodes, where a leading `\\server` prefix is kept. A trailing `/.` keeps its separator so a
 * root or a name ending in whitespace stays intact. Prompt bodies keep the exact spelling
 * that allow-always saves.
 */
export function promptPath(path: string, platform: string | undefined): string {
  const windows = platform?.toLowerCase().startsWith("win") === true;
  const sep = windows ? "[\\\\/]" : "/";
  const uncPrefix = new RegExp(`^${sep}{2}(?=[^\\\\/.])`).exec(path)?.[0] ?? "";
  return (
    uncPrefix +
    path
      .slice(uncPrefix.length)
      .replace(new RegExp(`(${sep})(?:\\.?${sep})+`, "g"), "$1")
      .replace(new RegExp(`(${sep})\\.$`), "$1")
  );
}

export async function requestApproval(input: {
  ctx: OpenClawPluginNodeInvokePolicyContext;
  op: FileTransferAuditOp;
  kind: FilePolicyKind;
  path: string;
  startedAt: number;
}): Promise<GrantedAuthorization | { ok: false; message: string; code: string }> {
  const nodeDisplayName = input.ctx.node?.displayName;
  const audit = bindFileTransferAudit(
    { op: input.op, nodeId: input.ctx.nodeId, nodeDisplayName, requestedPath: input.path },
    input.startedAt,
  );
  const decision = evaluateFilePolicy({
    nodeId: input.ctx.nodeId,
    nodeDisplayName,
    kind: input.kind,
    command: input.op,
    path: input.path,
    pluginConfig: input.ctx.pluginConfig,
  });

  if (decision.ok && decision.reason === "matched-allow") {
    return {
      ok: true,
      source: "authored",
      persist: false,
      followSymlinks: decision.followSymlinks,
      maxBytes: decision.maxBytes,
    };
  }
  if (decision.ok && decision.reason === "matched-literal") {
    return {
      ok: true,
      source: "literal",
      persist: false,
      expectedCanonicalPath: decision.expectedCanonicalPath,
      followSymlinks: decision.followSymlinks,
      maxBytes: decision.maxBytes,
    };
  }

  if (!decision.ok && !decision.askable) {
    await audit({
      decision: decision.code === "NO_POLICY" ? "denied:no_policy" : "denied:policy",
      errorCode: decision.code,
      reason: decision.reason,
    });
    return {
      ok: false,
      code: decision.code,
      message: `${input.op} ${decision.code}: ${decision.reason}`,
    };
  }

  const approvals = input.ctx.approvals;
  if (!approvals) {
    await audit({
      decision: "denied:approval",
      reason: "plugin approvals unavailable",
    });
    return {
      ok: false,
      code: "APPROVAL_UNAVAILABLE",
      message: `${input.op} APPROVAL_UNAVAILABLE: plugin approvals unavailable`,
    };
  }

  const verb = promptVerb(input.op);
  const subject = nodeDisplayName ?? input.ctx.nodeId;
  const approval = await approvals.request({
    title: `${verb}: ${promptPath(input.path, input.ctx.node?.platform)}`,
    description: `${
      input.op === "dir.fetch"
        ? `Allow ${verb.toLowerCase()} on ${subject}\nPath: ${input.path}\n\nThis fetch includes descendants of this directory; deny rules still apply.`
        : `Allow ${verb.toLowerCase()} on ${subject}\nPath: ${input.path}`
    }\nNode ID: ${input.ctx.nodeId}\n\n"allow-always" saves this exact command and path for this node.`,
    severity: input.kind === "write" ? "warning" : "info",
    toolName: input.op,
  });
  const approvalDecision: unknown = approval.decision;

  if (approvalDecision !== "allow-once" && approvalDecision !== "allow-always") {
    const unavailable = approvalDecision === null || approvalDecision === undefined;
    const deniedByOperator = approvalDecision === "deny";
    const reason = deniedByOperator
      ? "operator denied"
      : unavailable
        ? "no operator available"
        : "invalid approval decision";
    await audit({
      decision: "denied:approval",
      reason,
    });
    return {
      ok: false,
      code: unavailable ? "APPROVAL_UNAVAILABLE" : "APPROVAL_DENIED",
      message: unavailable
        ? `${input.op} APPROVAL_UNAVAILABLE: no operator client connected to approve the request`
        : deniedByOperator
          ? `${input.op} APPROVAL_DENIED: operator denied the prompt`
          : `${input.op} APPROVAL_DENIED: invalid approval decision`,
    };
  }

  await audit({
    decision: approvalDecision === "allow-always" ? "allowed:always" : "allowed:once",
  });
  return {
    ok: true,
    source: "approval",
    persist: approvalDecision === "allow-always",
    followSymlinks: decision.followSymlinks ?? false,
    maxBytes: decision.maxBytes,
    pendingReapprovalSelector: decision.ok ? undefined : decision.pendingReapprovalSelector,
  };
}
