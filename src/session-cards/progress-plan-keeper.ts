import type { ProgressCard } from "../../packages/gateway-protocol/src/schema/progress-card.js";
import type { ProgressPlanDraft } from "../channels/progress-continuation.js";
import { projectProgressCardChannelUpdate } from "./progress-card-channel-summary.js";

type SessionOwner = { sessionKey: string; agentId: string };
type StoredCard = Pick<ProgressCard, "markdown" | "steps" | "revision"> | null;
type KeptDraft = { draft: ProgressPlanDraft; revision: number };

// Process-local: a kept channel message cannot outlive this Gateway. After a
// restart the message stays as last shown (accepted; the card itself persists).
// One kept draft per session: when chats share a session, the latest wins. No
// cap: entries leave when their steps complete or the card is cleared or reset.
const kept = new Map<string, KeptDraft>();

const ownerKey = (owner: SessionOwner) => `${owner.agentId}\u0000${owner.sessionKey}`;

function showCard(key: string, entry: KeptDraft, card: StoredCard) {
  const update = card
    ? projectProgressCardChannelUpdate({ markdown: card.markdown, plan: card.steps })
    : undefined;
  if (card && update?.steps.some((step) => step.status !== "completed")) {
    entry.revision = card.revision;
    entry.draft.showPlan(update);
    return;
  }
  kept.delete(key);
  entry.draft.retire();
}

/**
 * Keep a turn's plan draft for later card writes; it replaces the session's
 * older one. The stored card decides what it shows: a session without a card
 * or without open steps retires it at once.
 */
export function keepProgressPlanDraft(
  owner: SessionOwner,
  draft: ProgressPlanDraft,
  readCard: () => Promise<StoredCard>,
): boolean {
  const key = ownerKey(owner);
  kept.get(key)?.draft.retire();
  const entry: KeptDraft = { draft, revision: 0 };
  kept.set(key, entry);
  const showStored = (card: StoredCard) => {
    // A card write applied meanwhile wins unless this read is newer still.
    if (kept.get(key) === entry && (card ? card.revision > entry.revision : entry.revision === 0)) {
      showCard(key, entry, card);
    }
  };
  void readCard().then(showStored, () => showStored(null));
  return true;
}

/**
 * Show a committed card on the session's kept draft. A card without open steps,
 * or a cleared card, retires the draft, which deletes its message. A card older
 * than the one shown is ignored.
 */
export function showProgressCardOnKeptDraft(owner: SessionOwner, card: StoredCard): void {
  const key = ownerKey(owner);
  const entry = kept.get(key);
  if (entry && !(card && card.revision < entry.revision)) {
    showCard(key, entry, card);
  }
}
