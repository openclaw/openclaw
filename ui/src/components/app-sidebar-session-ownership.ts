import { SESSION_EXPANDED_PARTICIPANT_LIMIT } from "../../../packages/gateway-protocol/src/session-limits.js";
import type { SessionsListResult } from "../api/types.ts";
import { sessionParticipantIdentityKey } from "../lib/chat/sender-label.ts";
import { sessionSelfOwner, type SessionOwnerOption } from "../lib/session-owner.ts";
import { findSidebarSessionInTree } from "./app-sidebar-session-navigation-logic.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

function hasMultipleSidebarSessionIdentities(
  ownerOptions: readonly SessionOwnerOption[],
  rows: readonly SidebarRecentSession[],
  humansOnly: boolean,
): boolean {
  const identities = new Set(
    ownerOptions
      .filter((owner) => !humansOnly || owner.type === "human")
      .map((owner) =>
        sessionParticipantIdentityKey(
          owner.identity ?? { type: owner.type === "human" ? "profile" : "agent", id: owner.id },
        ),
      ),
  );
  if (identities.size >= 2) {
    return true;
  }
  return Boolean(
    findSidebarSessionInTree(rows, (row) => {
      const participants = row.participants ?? [];
      for (const participant of participants) {
        const identity = participant.identity;
        if (
          humansOnly &&
          identity.type !== "profile" &&
          !(identity.type === "observation" && identity.senderKind === "human") &&
          !(identity.type === "legacy" && identity.actorType === "human")
        ) {
          continue;
        }
        identities.add(sessionParticipantIdentityKey(identity));
        if (identities.size >= 2) {
          return true;
        }
      }
      return !humansOnly && (row.participantCount ?? participants.length) > participants.length;
    }),
  );
}

function withOwnerFilteredChildren(
  row: SidebarRecentSession,
  children: readonly SidebarRecentSession[],
): SidebarRecentSession {
  const childSessionKeys = new Set(row.childSessionKeys);
  for (const child of row.children) {
    childSessionKeys.delete(child.key);
  }
  for (const child of children) {
    childSessionKeys.add(child.key);
  }
  return { ...row, children, childSessionKeys: [...childSessionKeys] };
}

export function matchesSidebarSessionOwner(
  row: SidebarRecentSession | undefined,
  ownerId: string,
  profileId?: string,
): boolean {
  const actor = row?.owner?.actor;
  return (
    actor?.id === ownerId && (!profileId || (actor.type === "human" && actor.id === profileId))
  );
}

function filterTreeByOwner(
  treeRows: readonly SidebarRecentSession[],
  activeOwnerId: string,
  profileId?: string,
): SidebarRecentSession[] {
  const filtered: SidebarRecentSession[] = [];
  for (const row of treeRows) {
    const children = filterTreeByOwner(row.children, activeOwnerId, profileId);
    if (matchesSidebarSessionOwner(row, activeOwnerId, profileId)) {
      filtered.push(withOwnerFilteredChildren(row, children));
    } else {
      for (const child of children) {
        filtered.push({ ...child, isChild: false });
      }
    }
  }
  return filtered;
}

export function filterPinnedSessionChildrenByOwner(
  pin: SidebarRecentSession,
  ownerId: string | null,
): SidebarRecentSession {
  if (!ownerId) {
    return pin;
  }
  const rows = filterTreeByOwner(pin.children, ownerId);
  return withOwnerFilteredChildren(
    pin,
    rows.map((row) => (row.isChild ? row : Object.assign({}, row, { isChild: true }))),
  );
}

export function applySidebarSessionOwnerFilter(input: {
  projected: SidebarRecentSession[];
  ownerFacet: SessionsListResult["owners"];
  selectedOwnerId: string | null;
  selectedProfileId?: string;
  self?: { id: string; name?: string; avatarUrl?: string } | null;
  singleSharingIdentity?: boolean;
}): {
  rows: SidebarRecentSession[];
  ownerOptions: readonly SessionOwnerOption[];
  ownershipVisibility: { filters: boolean; avatars: boolean };
  activeOwnerId: string | null;
} {
  const facetOwners = input.ownerFacet ?? [];
  const selfId = input.self?.id;
  const selfOwner =
    facetOwners.find((owner) => owner.id === selfId)?.type === "agent"
      ? null
      : sessionSelfOwner(input.self);
  const ownerOptions = selfOwner
    ? [selfOwner, ...facetOwners.filter((owner) => owner.id !== selfOwner.id)]
    : facetOwners;
  const soleUser =
    input.singleSharingIdentity === true &&
    input.ownerFacet?.every((owner) => owner.type === "human" && owner.id === selfId) === true &&
    !findSidebarSessionInTree(input.projected, (row) => {
      const known = row.expandedParticipants ?? row.participants ?? [];
      const count = row.participantCount ?? known.length;
      return (
        count > known.length ||
        count >= SESSION_EXPANDED_PARTICIPANT_LIMIT - 1 ||
        known.some(({ identity }) => identity.type === "profile" && identity.id !== selfId)
      );
    });
  const ownershipVisibility = {
    filters: !soleUser && hasMultipleSidebarSessionIdentities(ownerOptions, input.projected, false),
    avatars: hasMultipleSidebarSessionIdentities(ownerOptions, input.projected, true),
  };
  const activeOwnerId = input.selectedOwnerId?.trim() || null;
  return {
    rows: activeOwnerId
      ? filterTreeByOwner(input.projected, activeOwnerId, input.selectedProfileId)
      : input.projected,
    ownerOptions,
    ownershipVisibility,
    activeOwnerId,
  };
}
