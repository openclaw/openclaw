import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { BestEffortConfigSnapshot } from "../config/io.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import { getSystemdCgroupHygieneSummary } from "../daemon/service-runtime.js";
import { formatRuntimeStatusWithDetails } from "../infra/runtime-status.ts";
import type { SessionStatus } from "../status/types.js";
import { formatTokenCount } from "../utils/token-format.js";

export const formatStatusConfigDiagnosticEntries = (
  diagnostics: NonNullable<BestEffortConfigSnapshot["configDiagnostics"]>,
): string[] => [
  `- Config file is invalid: ${sanitizeTerminalText(diagnostics.path)}`,
  ...formatConfigIssueLines(diagnostics.issues, "-", { normalizeRoot: true }),
  `- Fix: ${formatCliCommand("openclaw doctor --fix")}`,
];

export const formatTokensCompact = (
  sess: Pick<
    SessionStatus,
    "inputTokens" | "totalTokens" | "contextTokens" | "percentUsed" | "cacheRead" | "cacheWrite"
  >,
) => {
  const used = sess.totalTokens;
  const ctx = sess.contextTokens;

  let result;
  if (used == null) {
    result = ctx ? `unknown/${formatTokenCount(ctx)} (?%)` : "unknown used";
  } else if (!ctx) {
    result = `${formatTokenCount(used)} used`;
  } else {
    const pctLabel = sess.percentUsed != null ? `${sess.percentUsed}%` : "?%";
    result = `${formatTokenCount(used)}/${formatTokenCount(ctx)} (${pctLabel})`;
  }

  const cacheStats = resolvePromptCacheStats(sess);
  if (cacheStats && cacheStats.cacheRead > 0) {
    result += ` · 🗄️ ${cacheStats.hitRate}% cached`;
  }

  return result;
};

export const formatPromptCacheCompact = (
  sess: Pick<SessionStatus, "inputTokens" | "totalTokens" | "cacheRead" | "cacheWrite">,
) => {
  const cacheStats = resolvePromptCacheStats(sess);
  if (!cacheStats) {
    return "";
  }
  const parts = [`${cacheStats.hitRate}% hit`];
  if (cacheStats.cacheRead > 0) {
    parts.push(`read ${formatTokenCount(cacheStats.cacheRead)}`);
  }
  if (cacheStats.cacheWrite > 0) {
    parts.push(`write ${formatTokenCount(cacheStats.cacheWrite)}`);
  }
  return parts.join(" · ");
};

function resolvePromptCacheStats(
  sess: Pick<SessionStatus, "inputTokens" | "totalTokens" | "cacheRead" | "cacheWrite">,
) {
  const cacheRead = asNonNegativeFiniteNumber(sess.cacheRead) ?? 0;
  const cacheWrite = asNonNegativeFiniteNumber(sess.cacheWrite) ?? 0;
  if (cacheRead <= 0 && cacheWrite <= 0) {
    return null;
  }
  const inputTokens = asNonNegativeFiniteNumber(sess.inputTokens);
  const promptTokensFromParts =
    inputTokens != null ? inputTokens + cacheRead + cacheWrite : undefined;
  const total =
    promptTokensFromParts ??
    Math.max(asPositiveFiniteNumber(sess.totalTokens) ?? 0, cacheRead + cacheWrite);
  return {
    cacheRead,
    cacheWrite,
    hitRate: total > 0 ? Math.round((cacheRead / total) * 100) : 0,
  };
}

export const formatDaemonRuntimeShort = (runtime?: GatewayServiceRuntime) => {
  if (!runtime) {
    return null;
  }
  const details: string[] = [];
  const detail = runtime.inspectionFailure ? "" : runtime.detail?.replace(/\s+/g, " ").trim() || "";
  const noisyLaunchctlDetail =
    runtime.missingUnit === true &&
    normalizeLowercaseStringOrEmpty(detail).includes("could not find service");
  if (detail && !noisyLaunchctlDetail) {
    details.push(detail);
  }
  const cgroupSummary = getSystemdCgroupHygieneSummary(runtime.systemd);
  if (cgroupSummary) {
    details.push(cgroupSummary);
  }
  return formatRuntimeStatusWithDetails({
    status: runtime.status,
    pid: runtime.pid,
    state: runtime.state,
    details,
  });
};
