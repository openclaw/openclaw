import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionAgentActivity } from "../shared/session-types.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type { SelectionRow } from "./session-row-selection-facts.js";

export function readAgentActivity(
  cfg: OpenClawConfig,
  projection: SessionRowProjection,
  target: SelectionRow,
): SessionAgentActivity {
  const { key, agentId, entry, selection } = target;
  const row = projection.capture({ key, agentId, storePath: target.storeTarget.storePath });
  const facts = row?.retainedDatabaseFacts;
  const lastMessagePreview = facts
    ? (facts.transcriptPreview ?? undefined)
    : row?.lastMessagePreview;
  const reply = facts ? facts.transcriptAssistantMessage : row?.lastAssistantMessage;
  const main =
    cfg.session?.scope === "global"
      ? key === "global"
      : key === resolveAgentMainSessionKey({ cfg, agentId });
  return {
    agentId,
    recent: { key, updatedAt: entry.updatedAt ?? 0, lastMessagePreview },
    main: main ? { key, lastMessagePreview } : undefined,
    reply:
      !selection.isSystem && !selection.isSubagent && reply && reply !== "unknown"
        ? { key, ...reply }
        : undefined,
  };
}

export function mergeAgentActivity(
  byAgent: Map<string, SessionAgentActivity>,
  next: SessionAgentActivity,
) {
  const current = byAgent.get(next.agentId);
  if (!current) {
    byAgent.set(next.agentId, { ...next });
    return;
  }
  current.main ??= next.main;
  if (next.recent.updatedAt > current.recent.updatedAt) {
    current.recent = next.recent;
  }
  if (next.reply && (!current.reply || next.reply.timestamp > current.reply.timestamp)) {
    current.reply = next.reply;
  }
}
