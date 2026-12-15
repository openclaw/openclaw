import { workboardHost } from "../../host.ts";
import { isActiveWorkboardCard } from "./card-state.ts";
import type { WorkboardCard } from "./types.ts";

export function isReservedSessionKey(sessionKey: string): boolean {
  const key = workboardHost().sessions.normalizeKey(sessionKey);
  return key === "global" || key === "unknown";
}

function workboardSessionLookupKeys(sessionKey: string): string[] {
  const key = workboardHost().sessions.normalizeKey(sessionKey);
  if (!key) {
    return [];
  }
  const suffixIndex = key.lastIndexOf(":subagent:workboard-");
  return suffixIndex < 0 ? [key] : [key, key.slice(suffixIndex + 1)];
}

export function workboardSessionKeyMatches(
  candidate: string | undefined,
  linkedSessionKey: string,
): boolean {
  return Boolean(
    candidate &&
    workboardSessionLookupKeys(candidate).includes(
      workboardHost().sessions.normalizeKey(linkedSessionKey),
    ),
  );
}

function cardSessionKeys(card: WorkboardCard): string[] {
  return [
    card.sessionKey,
    card.execution?.sessionKey,
    ...(card.metadata?.attempts?.map((attempt) => attempt.sessionKey) ?? []),
    ...(card.events?.map((event) => event.sessionKey) ?? []),
  ]
    .filter((key): key is string => typeof key === "string")
    .map((key) => workboardHost().sessions.normalizeKey(key))
    .filter(Boolean);
}

function compareSessionCards(left: WorkboardCard, right: WorkboardCard): number {
  return (
    Number(!isActiveWorkboardCard(left)) - Number(!isActiveWorkboardCard(right)) ||
    right.updatedAt - left.updatedAt
  );
}

export function findWorkboardSessionCard(
  cards: readonly WorkboardCard[],
  sessionKey: string,
): WorkboardCard | null {
  if (isReservedSessionKey(sessionKey)) {
    return null;
  }
  const key = workboardHost().sessions.normalizeKey(sessionKey);
  let selected: WorkboardCard | null = null;
  for (const card of cards) {
    if (
      cardSessionKeys(card).includes(key) &&
      (!selected || compareSessionCards(card, selected) < 0)
    ) {
      selected = card;
    }
  }
  return selected;
}
