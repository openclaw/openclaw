import { getRuntimeConfig } from "../../../config/config.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { renderSubagentRateLimitPauseNotice } from "../../failover/rate-limit-reset-format.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/**
 * A child whose CLI turn hit a rate limit leaves one pending `rateLimitResume` record on its
 * own session entry (written before the error lifecycle event is emitted). When that record
 * exists the failure is a deferral, not a result: the registry parks the run instead of
 * completing it as failed.
 */
export async function readPendingChildRateLimitResume(
  entry: Pick<SubagentRunRecord, "childSessionKey" | "childAgentId">,
): Promise<{ dueAtMs: number; notice: string } | undefined> {
  try {
    const cfg = getRuntimeConfig();
    const owner = resolveSubagentChildSessionOwner(entry, cfg);
    const session = await readSessionEntryReadOnlyInWorker({
      agentId: owner.agentId,
      sessionKey: entry.childSessionKey,
      storePath: owner.storePath,
      readConsistency: "latest",
    });
    const record = session?.rateLimitResume;
    if (!record || record.attempted) {
      return undefined;
    }
    return {
      dueAtMs: record.dueAtMs,
      notice: renderSubagentRateLimitPauseNotice({
        resumeAtMs: record.dueAtMs,
        locale: cfg.ui?.prefs?.locale,
        timeZone: cfg.agents?.defaults?.userTimezone,
      }),
    };
  } catch {
    // An unreadable record keeps the ordinary failed completion, which still names the reset.
    return undefined;
  }
}
