import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatConfigRecoveryCommand } from "../cli/config-recovery-hints.js";
import type { BestEffortConfigSnapshot } from "../config/io.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import { getSystemdCgroupHygieneSummary } from "../daemon/service-runtime.js";
import { formatRuntimeStatusWithDetails } from "../infra/runtime-status.ts";
import type { SessionStatus } from "../status/types.js";
import { formatTokenCount, resolvePromptCacheStats } from "../utils/token-format.js";

export const formatStatusConfigDiagnosticEntries = (
  diagnostics: NonNullable<BestEffortConfigSnapshot["configDiagnostics"]>,
): string[] => [
  `- Config file is invalid: ${sanitizeTerminalText(diagnostics.path)}`,
  ...formatConfigIssueLines(diagnostics.issues, "-", { normalizeRoot: true }),
  `- Fix: ${formatConfigRecoveryCommand("openclaw doctor --fix")}`,
];

export const formatTokensCompact = (
  sess: Pick<
    SessionStatus,
    | "inputTokens"
    | "totalTokens"
    | "contextTokens"
    | "percentUsed"
    | "cacheRead"
    | "cacheWrite"
    | "cacheUnmeasuredInput"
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
  sess: Pick<
    SessionStatus,
    "inputTokens" | "totalTokens" | "cacheRead" | "cacheWrite" | "cacheUnmeasuredInput"
  >,
) => {
  const cacheStats = resolvePromptCacheStats(sess);
  if (!cacheStats || (cacheStats.cacheRead === 0 && cacheStats.cacheWrite === 0)) {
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
