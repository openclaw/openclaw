import type { ProgressCard } from "../../packages/gateway-protocol/src/schema/progress-card.js";
import type { ProgressPlanDraft } from "../channels/progress-continuation.js";
import { projectProgressCardChannelUpdate } from "./progress-card-channel-summary.js";

type SessionOwner = { sessionKey: string; agentId: string };

// Process-local: a kept channel message cannot outlive this Gateway. After a
// restart the message stays as last shown (accepted; the card itself persists).
// One kept draft per session: when chats share a session, the latest wins.
const kept = new Map<string, ProgressPlanDraft>();

const ownerKey = (owner: SessionOwner) => `${owner.agentId}\u0000${owner.sessionKey}`;

/** Keep a turn's plan draft for later card writes; it replaces the session's older one. */
export function keepProgressPlanDraft(owner: SessionOwner, draft: ProgressPlanDraft): boolean {
  const key = ownerKey(owner);
  kept.get(key)?.retire();
  kept.set(key, draft);
  return true;
}

/**
 * Show a committed card on the session's kept draft. A card without open steps,
 * or a cleared card, retires the draft, which deletes its message.
 */
export function showProgressCardOnKeptDraft(
  owner: SessionOwner,
  card: Pick<ProgressCard, "markdown" | "steps"> | null,
): void {
  const key = ownerKey(owner);
  const draft = kept.get(key);
  if (!draft) {
    return;
  }
  const update = card
    ? projectProgressCardChannelUpdate({ markdown: card.markdown, plan: card.steps })
    : undefined;
  if (update?.steps.some((step) => step.status !== "completed")) {
    draft.showPlan(update);
    return;
  }
  kept.delete(key);
  draft.retire();
}
