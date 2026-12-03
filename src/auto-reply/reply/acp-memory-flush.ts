import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isToolsMemoryFlushPlan,
  resolveMemoryFlushPlanForRun,
} from "./memory-flush-plan.js";

const log = createSubsystemLogger("auto-reply/acp-memory-flush");

const DEFAULT_ACP_FLUSH_TURN_THRESHOLD = 20;
const MAX_ACP_FLUSH_SUMMARY_CHARS = 1_500;

/** Parameters for evaluating and running a bounded post-turn ACP memory flush. */
export type AcpMemoryFlushParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  meta?: SessionAcpMeta;
  usageTokens?: number;
  summaryText?: string;
  nowMs?: number;
  turnThreshold?: number;
  onFlushed?: (params: { relativePath: string; agentId: string; sessionKey: string }) => Promise<void> | void;
};

/** Outcome of evaluating/running a post-turn ACP memory flush. */
export type AcpMemoryFlushResult = {
  flushed: boolean;
  reason: "no-plan" | "ineligible-runtime" | "below-threshold" | "turn-threshold" | "token-threshold" | "empty-summary";
  nextTurnCount: number;
  relativePath?: string;
};

function isEligibleAcpFlushRuntime(meta: SessionAcpMeta | undefined): boolean {
  if (!meta) {
    return false;
  }
  const agent = normalizeLowercaseStringOrEmpty(meta.agent);
  return meta.mode === "persistent" || agent === "antigravity" || agent === "agy";
}

function formatUtcDateStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function formatFlushSummary(rawSummary: string | undefined): string {
  const trimmed = rawSummary?.trim() ?? "";
  if (!trimmed) {
    return "";
  }
  return trimmed.length > MAX_ACP_FLUSH_SUMMARY_CHARS
    ? `${trimmed.slice(0, MAX_ACP_FLUSH_SUMMARY_CHARS)}...`
    : trimmed;
}

/**
 * Evaluates whether a persistent/Antigravity ACP session has crossed its turn or token threshold
 * and, if so, appends a bounded, provenance-tagged flush note to `<workspace>/memory/YYYY-MM-DD.md`.
 */
export async function maybeRunAcpMemoryFlush(
  params: AcpMemoryFlushParams,
): Promise<AcpMemoryFlushResult> {
  const nowMs = params.nowMs ?? Date.now();
  const nextTurnCount = (params.meta?.memoryFlushTurnCount ?? 0) + 1;
  const resolution = resolveMemoryFlushPlanForRun({ cfg: params.cfg, nowMs });
  if (!resolution) {
    return { flushed: false, reason: "no-plan", nextTurnCount };
  }
  if (!isEligibleAcpFlushRuntime(params.meta)) {
    return { flushed: false, reason: "ineligible-runtime", nextTurnCount };
  }

  const turnThreshold = params.turnThreshold ?? DEFAULT_ACP_FLUSH_TURN_THRESHOLD;
  const tokenThreshold = resolution.plan.softThresholdTokens;
  const hitTokens =
    typeof params.usageTokens === "number" &&
    Number.isFinite(params.usageTokens) &&
    params.usageTokens >= tokenThreshold;
  const hitTurns = nextTurnCount >= turnThreshold;

  if (!hitTokens && !hitTurns) {
    return { flushed: false, reason: "below-threshold", nextTurnCount };
  }

  const summary = formatFlushSummary(params.summaryText);
  if (!summary) {
    return { flushed: false, reason: "empty-summary", nextTurnCount };
  }

  const relativePath = isToolsMemoryFlushPlan(resolution.plan)
    ? `memory/${formatUtcDateStamp(nowMs)}.md`
    : resolution.plan.relativePath;

  const targetPath = path.resolve(params.workspaceDir, relativePath);
  const workspaceRoot = path.resolve(params.workspaceDir);
  if (!targetPath.startsWith(workspaceRoot + path.sep) && targetPath !== workspaceRoot) {
    log.warn(`acp memory flush skipped: path escapes workspace (${relativePath})`);
    return { flushed: false, reason: "ineligible-runtime", nextTurnCount };
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const timestamp = new Date(nowMs).toISOString();
  const entry = [
    `<!-- source: acp-memory-flush sessionKey=${params.sessionKey} agentId=${params.agentId} at=${timestamp} -->`,
    `- **${timestamp}**: ${summary}`,
    "",
  ].join("\n");
  await fs.appendFile(targetPath, entry, "utf8");

  await params.onFlushed?.({
    relativePath,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });

  return {
    flushed: true,
    reason: hitTokens ? "token-threshold" : "turn-threshold",
    nextTurnCount: 0,
    relativePath,
  };
}
