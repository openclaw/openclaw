import type { SessionCreatedActor as ProtocolSessionCreatedActor } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { SessionsListResult } from "../api/types.ts";
import type { AuthenticatedUser } from "../app/user-profile.ts";
import { takeGraphemes } from "./graphemes.ts";

export type SessionCreatedActor = ProtocolSessionCreatedActor;
export type SessionOwnerOption = NonNullable<SessionsListResult["owners"]>[number];

export type SessionOwnerFilterChoice = {
  owner: SessionOwnerOption;
  label: string;
  qualified: boolean;
};

/** Compare the labels actually shown, including each picker's own self label. */
export function sessionOwnerFilterChoices(
  owners: readonly SessionOwnerOption[],
  selfId: string | null | undefined,
  selfLabel: (name: string) => string,
) {
  const counts = new Map<string, number>();
  const choices = owners.map((owner) => {
    const name = owner.label?.trim() || owner.id;
    const label = owner.id === selfId ? selfLabel(name) : name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return { owner, label };
  });
  return choices.map(({ owner, label }): SessionOwnerFilterChoice => {
    const qualified = counts.get(label)! > 1 && label !== owner.id;
    return { owner, qualified, label: qualified ? `${label} (${owner.id})` : label };
  });
}

export function sessionSelfOwner(
  self: AuthenticatedUser | null | undefined,
): SessionOwnerOption | null {
  return self
    ? {
        type: "human",
        id: self.id,
        identity: { type: "profile", id: self.id },
        label: self.name,
        avatarUrl: self.avatarUrl,
      }
    : null;
}

export function sessionOwnerInitials(owner: SessionCreatedActor): string {
  const source = owner.label?.trim() || owner.id?.trim() || "";
  if (!source) {
    return "";
  }
  const parts = source
    .replace(/@.*$/u, "")
    .split(/[\s._-]+/u)
    .filter(Boolean);
  // Grapheme clusters, not UTF-16 units or bare code points: emoji display names
  // must render their complete visible initial (no lone surrogates or split ZWJ sequences).
  const firstChar = (value: string | undefined): string => (value ? takeGraphemes(value, 1) : "");
  const initials = (firstChar(parts[0]) + firstChar(parts[1])).toUpperCase();
  return initials || firstChar(source).toUpperCase();
}
