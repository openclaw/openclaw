import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const EXEC_COMPLETED_RE = /^exec completed:\s*([\s\S]*)$/i;
const EXEC_METADATA_PREFIXES = [
  ["denied", "exec denied (", ":"],
  ["finished", "exec finished (", "\n"],
  ["outcome-unknown", "exec outcome unknown (", "\n"],
  ["not-dispatched", "exec not dispatched (", "\n"],
] as const;
const EXEC_METADATA_PREFIX_MAX_LENGTH = Math.max(
  ...EXEC_METADATA_PREFIXES.map(([, prefix]) => prefix.length),
);

// Approval-system-generated wrappers always start with either `gateway id=` or
// `node=` inside the parenthesized metadata (see bash-tools.exec-host-gateway.ts,
// bash-tools.exec-host-node.ts, and gateway/server-node-events.ts). Untrusted
// command stdout that happens to start with "Exec denied (...)" or
// "Exec finished (...)" should be rejected by the parser to prevent CWE-841
// spoofed approval events from arbitrary tool output.
const APPROVAL_METADATA_SOURCE_RE = /^(?:gateway\s+id=|node=)/i;

function parseExecApprovalResultWithMetadata(
  raw: string,
  metadataStart: number,
  bodySeparator: ":" | "\n",
): { metadata: string; body: string } | null {
  let depth = 1;
  let metadataEnd = -1;
  for (let index = metadataStart; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        metadataEnd = index;
        break;
      }
    }
  }

  if (metadataEnd < 0) {
    return null;
  }

  const metadata = raw.slice(metadataStart, metadataEnd).trim();
  if (!APPROVAL_METADATA_SOURCE_RE.test(metadata)) {
    return null;
  }

  const remainder = raw.slice(metadataEnd + 1);
  if (!remainder.startsWith(bodySeparator) && (bodySeparator === ":" || remainder)) {
    return null;
  }

  return {
    metadata,
    body: remainder.slice(1).trim(),
  };
}

export function parseExecApprovalResultText(resultText: string) {
  const raw = resultText.trim();
  if (!raw) {
    return { kind: "other" as const, raw };
  }

  // Only the fixed wrapper prefix is case-insensitive, never the command output.
  const normalizedPrefix = raw.slice(0, EXEC_METADATA_PREFIX_MAX_LENGTH).toLowerCase();
  for (const [kind, prefix, separator] of EXEC_METADATA_PREFIXES) {
    if (normalizedPrefix.startsWith(prefix)) {
      const result = parseExecApprovalResultWithMetadata(raw, prefix.length, separator);
      return result ? { kind, raw, ...result } : { kind: "other" as const, raw };
    }
  }

  const completedMatch = EXEC_COMPLETED_RE.exec(raw);
  if (completedMatch) {
    return {
      kind: "completed" as const,
      raw,
      body: completedMatch[1]?.trim() ?? "",
    };
  }

  return { kind: "other" as const, raw };
}

export function isExecDeniedResultText(resultText: string): boolean {
  return parseExecApprovalResultText(resultText).kind === "denied";
}

export function formatExecDeniedUserMessage(resultText: string): string | null {
  const parsed = parseExecApprovalResultText(resultText);
  if (parsed.kind !== "denied") {
    return null;
  }

  return formatExecDeniedReasonMessage(parsed.metadata);
}

export function formatExecDeniedReasonMessage(deniedReason: string): string {
  const metadata = normalizeLowercaseStringOrEmpty(deniedReason);
  const reason = APPROVAL_METADATA_SOURCE_RE.test(metadata)
    ? metadata.slice(metadata.indexOf(",") + 1).trimStart()
    : metadata;
  switch (reason) {
    case "approval-timeout: policy-unavailable":
      return "Command did not run: approval timed out and the host policy could not be checked. Check the connection to the execution host before retrying.";
    case "approval-timeout: execution-plan-miss":
    case "ask-fallback-deny: execution-plan-miss":
    case "execution-plan-miss":
      return "Command did not run: OpenClaw could not verify an execution plan for this command. Review the command and use a directly named executable if possible.";
    case "user-denied":
      return "Command did not run: an operator declined this execution approval.";
    case "participant-allowlist-miss":
      return "Command did not run: it is not on the allowlist, and a participant cannot request approval for it. Use an allowed command or ask the session creator to run it.";
    case "allowlist-miss":
      return "Command did not run: it is not on the host's allowlist. Use an allowed command or ask the operator to check the host's exec approvals.";
    case "approval-required":
      return "Command did not run: it needs approval. Ask the operator to review a new request for this command.";
    case "request-failed":
    case "approval-request-failed":
    case "approval-request-failed: retry from a new worker turn":
      return "Command did not run: the approval request failed. Check the connection to the approval client before requesting approval again.";
    case "approval-state-write-failed":
      return "Command did not run: OpenClaw could not save the approval. Ask the operator to check that the execution host can write its approval state.";
    case "gateway-draining":
      return "Command did not run: the Gateway is shutting down. Wait until it is ready before retrying.";
    case "run-aborted":
      return "Command did not run: the run ended before execution. Start a new request if you still need the command.";
    case "spawn-failed":
      return "Command did not run: the process could not be started. Check the executable and working directory on the execution host.";
  }
  if (reason.startsWith("approval-timeout")) {
    return "Command did not run: approval timed out. To try again, request the command again and review the new approval prompt.";
  }
  if (reason.startsWith("system_run_denied: ") && reason.endsWith(" changed before execution")) {
    return "Command did not run: it no longer matches its approval. Review the current command and request a new approval.";
  }
  return "Command did not run.";
}
