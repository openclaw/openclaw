import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { createUserChannelDisplayLookup } from "../state/user-channel-identities.js";
import {
  createPreparedLinkedChannelSenderDisplayResolver,
  readLinkedChannelSenderCandidates,
  type LinkedChannelSenderDisplay,
  type LinkedChannelSenderDisplayResolver,
} from "./chat-display-projection.linked-senders.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";

export type { LinkedChannelSenderDisplayResolver } from "./chat-display-projection.linked-senders.js";
export type LinkedChannelSenderDisplayPreparation = (
  messages: readonly unknown[],
) => Promise<LinkedChannelSenderDisplayResolver>;

/** A page-local presentation snapshot, never requester, ownership, or tool authority. */
export async function prepareLinkedChannelSenderDisplaySnapshot(
  candidates: ReturnType<typeof readLinkedChannelSenderCandidates>,
  lookup?: ReturnType<typeof createUserChannelDisplayLookup>,
): Promise<Map<string, LinkedChannelSenderDisplay>> {
  const displays = new Map<string, LinkedChannelSenderDisplay>();
  if (!candidates.length) {
    return displays;
  }
  // Native history supplies its admitted snapshot. Host callers use one shared-state read.
  const { profiles, readLink } =
    lookup ??
    (await (
      await import("../state/user-channel-identity-operations.js")
    ).readCanonicalUserChannelDisplayFacts(candidates));
  for (const candidate of candidates) {
    const profile = profiles.get(candidate.profileId);
    if (
      !profile ||
      profile.id === GATEWAY_OWNER_PROFILE_ID ||
      readLink(candidate.identity) !== profile.id
    ) {
      continue;
    }
    const display = resolveCurrentUserProfileDisplay(candidate.profileId, () => profile);
    if (display.kind === "resolved") {
      displays.set(JSON.stringify(candidate), display);
    }
  }
  return displays;
}

export async function prepareLinkedChannelSenderDisplay(
  messages: readonly unknown[],
  options?: Parameters<typeof prepareLinkedChannelSenderDisplaySnapshot>[1],
): Promise<LinkedChannelSenderDisplayResolver> {
  return createPreparedLinkedChannelSenderDisplayResolver(
    await prepareLinkedChannelSenderDisplaySnapshot(
      readLinkedChannelSenderCandidates(messages),
      options,
    ),
  );
}
