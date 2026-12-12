import { createHash } from "node:crypto";
import {
  decryptPollVote,
  getKeyAuthor,
  jidNormalizedUser,
  type WAMessage,
  type WAMessageKey,
  type proto,
} from "baileys";
import { projectWhatsAppInboundMessage } from "./message-projection.js";

export type WhatsAppPollCreatedEvent = {
  kind: "poll_created";
  updateId: string;
  pollId: string;
  groupJid: string;
  pollCreatorJid: string;
  senderName?: string;
  question: string;
  options: string[];
  timestampMs?: number;
  direction: "inbound" | "outbound";
};

export type WhatsAppPollVoteEvent = {
  kind: "poll_vote";
  updateId: string;
  pollId: string;
  groupJid: string;
  pollCreatorJid: string;
  voterJid: string;
  voterName?: string;
  selectedOptions: string[];
  addedOptions: string[];
  removedOptions: string[];
  timestampMs?: number;
  direction: "inbound" | "outbound";
};

export type WhatsAppPollEvent = WhatsAppPollCreatedEvent | WhatsAppPollVoteEvent;

type StoredPoll = {
  pollId: string;
  groupJid: string;
  pollCreatorJid: string;
  question: string;
  options: Array<{ name: string; hash: string }>;
  messageSecret: string;
  selectionsByVoter: Record<string, string[]>;
};

const MAX_TRACKED_POLLS = 500;

function pollKey(groupJid: string, pollId: string): string {
  return `${groupJid}\u0000${pollId}`;
}

function optionHash(name: string): string {
  return createHash("sha256").update(name).digest("hex");
}

function asTimestampMs(value: unknown): number | undefined {
  if (value == null) {
    return undefined;
  }
  try {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds * 1_000 : undefined;
  } catch {
    return undefined;
  }
}

function asMilliseconds(value: unknown): number | undefined {
  if (value == null) {
    return undefined;
  }
  try {
    const milliseconds = Number(value);
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  } catch {
    return undefined;
  }
}

function requiredKeyAuthor(key: WAMessageKey, meId: string): string | undefined {
  const author = getKeyAuthor(key, meId)?.trim();
  return author || undefined;
}

function candidateKeyAuthors(
  key: WAMessageKey,
  meId: string,
  alternateMeIds: readonly string[],
): string[] {
  const rawCandidates = key.fromMe
    ? [meId, ...alternateMeIds, key.participantAlt, key.participant]
    : [
        getKeyAuthor(key, meId),
        key.participantAlt,
        key.participant,
        key.remoteJidAlt,
        key.remoteJid,
      ];
  const candidates = new Set<string>();
  for (const rawCandidate of rawCandidates) {
    const candidate = rawCandidate?.trim();
    if (!candidate) {
      continue;
    }
    candidates.add(candidate);
    candidates.add(jidNormalizedUser(candidate));
  }
  return [...candidates];
}

function candidatePollCreators(
  storedPollCreatorJid: string,
  creationKey: WAMessageKey,
  meId: string,
  alternateMeIds: readonly string[],
): string[] {
  const rawCandidates = creationKey.fromMe
    ? [storedPollCreatorJid, meId, ...alternateMeIds]
    : [storedPollCreatorJid];
  const candidates = new Set<string>();
  for (const rawCandidate of rawCandidates) {
    const candidate = rawCandidate?.trim();
    if (!candidate) {
      continue;
    }
    candidates.add(candidate);
    candidates.add(jidNormalizedUser(candidate));
  }
  return [...candidates];
}

export function createWhatsAppPollEventProcessor() {
  const polls = new Map<string, StoredPoll>();

  const recordVoteEvent = (params: {
    stored: StoredPoll;
    updateId: string;
    voterJid: string;
    selectedOptionHashes: readonly Uint8Array[];
    timestampMs?: number;
    direction: "inbound" | "outbound";
    voterName?: string;
  }): WhatsAppPollVoteEvent => {
    const optionByHash = new Map(params.stored.options.map((option) => [option.hash, option.name]));
    const selectedOptions = params.selectedOptionHashes
      .map((hash) => optionByHash.get(Buffer.from(hash).toString("hex")))
      .filter((name): name is string => Boolean(name));
    const previous = params.stored.selectionsByVoter[params.voterJid] ?? [];
    const addedOptions = selectedOptions.filter((name) => !previous.includes(name));
    const removedOptions = previous.filter((name) => !selectedOptions.includes(name));
    params.stored.selectionsByVoter[params.voterJid] = selectedOptions;
    return {
      kind: "poll_vote",
      updateId: params.updateId,
      pollId: params.stored.pollId,
      groupJid: params.stored.groupJid,
      pollCreatorJid: params.stored.pollCreatorJid,
      voterJid: params.voterJid,
      ...(params.voterName ? { voterName: params.voterName } : {}),
      selectedOptions,
      addedOptions,
      removedOptions,
      timestampMs: params.timestampMs,
      direction: params.direction,
    };
  };

  const processMessage = (
    message: WAMessage,
    meId: string,
    alternateMeIds: readonly string[] = [],
  ): WhatsAppPollEvent | undefined => {
    const updateId = message.key.id?.trim();
    const groupJid = message.key.remoteJid?.trim();
    if (!updateId || !groupJid || !groupJid.endsWith("@g.us")) {
      return undefined;
    }

    const direction = message.key.fromMe ? "outbound" : "inbound";
    const projection = projectWhatsAppInboundMessage(message.message ?? undefined);
    for (const candidate of projection) {
      const poll =
        candidate.pollCreationMessage ??
        candidate.pollCreationMessageV2 ??
        candidate.pollCreationMessageV3 ??
        candidate.pollCreationMessageV5;
      const messageSecret = candidate.messageContextInfo?.messageSecret;
      if (poll && messageSecret?.length) {
        if (!message.key.fromMe) {
          return undefined;
        }
        const pollCreatorJid = requiredKeyAuthor(message.key, meId);
        if (!pollCreatorJid) {
          return undefined;
        }
        const optionNames = (poll.options ?? [])
          .map((option) => option.optionName?.trim())
          .filter((option): option is string => Boolean(option));
        const key = pollKey(groupJid, updateId);
        if (!polls.has(key) && polls.size >= MAX_TRACKED_POLLS) {
          const oldestKey = polls.keys().next().value;
          if (oldestKey) {
            polls.delete(oldestKey);
          }
        }
        polls.set(key, {
          pollId: updateId,
          groupJid,
          pollCreatorJid,
          question: poll.name?.trim() ?? "",
          options: optionNames.map((name) => ({ name, hash: optionHash(name) })),
          messageSecret: Buffer.from(messageSecret).toString("base64"),
          selectionsByVoter: {},
        });
        return {
          kind: "poll_created",
          updateId,
          pollId: updateId,
          groupJid,
          pollCreatorJid,
          ...(message.pushName?.trim() ? { senderName: message.pushName.trim() } : {}),
          question: poll.name?.trim() ?? "",
          options: optionNames,
          timestampMs: asTimestampMs(message.messageTimestamp),
          direction,
        };
      }

      const update = candidate.pollUpdateMessage;
      const creationKey = update?.pollCreationMessageKey;
      const encryptedVote = update?.vote;
      if (
        !update ||
        !creationKey?.id ||
        !encryptedVote?.encPayload?.length ||
        !encryptedVote.encIv?.length
      ) {
        continue;
      }
      const stored = polls.get(pollKey(groupJid, creationKey.id));
      const voterJids = candidateKeyAuthors(message.key, meId, alternateMeIds);
      if (!stored || voterJids.length === 0) {
        return undefined;
      }
      const pollCreatorJids = candidatePollCreators(
        stored.pollCreatorJid,
        creationKey,
        meId,
        alternateMeIds,
      );
      let decrypted: { vote: proto.Message.IPollVoteMessage; voterJid: string } | undefined;
      for (const pollCreatorJid of pollCreatorJids) {
        for (const voterJid of voterJids) {
          try {
            decrypted = {
              vote: decryptPollVote(encryptedVote, {
                pollCreatorJid,
                pollMsgId: stored.pollId,
                pollEncKey: Buffer.from(stored.messageSecret, "base64"),
                voterJid,
              }),
              voterJid,
            };
            break;
          } catch {
            // Linked-device events can address the poll creator and voter by PN
            // or LID. GCM authentication selects the pair used for encryption.
          }
        }
        if (decrypted) {
          break;
        }
      }
      if (!decrypted) {
        return undefined;
      }
      return recordVoteEvent({
        stored,
        updateId,
        voterJid: decrypted.voterJid,
        selectedOptionHashes: decrypted.vote.selectedOptions ?? [],
        timestampMs:
          update.senderTimestampMs != null
            ? asMilliseconds(update.senderTimestampMs)
            : asTimestampMs(message.messageTimestamp),
        direction,
        ...(message.pushName?.trim() ? { voterName: message.pushName.trim() } : {}),
      });
    }
    return undefined;
  };

  const processMessageUpdate = (
    key: WAMessageKey,
    update: Partial<WAMessage>,
    meId: string,
  ): WhatsAppPollVoteEvent[] => {
    const pollId = key.id?.trim();
    const groupJid = key.remoteJid?.trim();
    if (!pollId || !groupJid || !groupJid.endsWith("@g.us")) {
      return [];
    }
    const stored = polls.get(pollKey(groupJid, pollId));
    if (!stored) {
      return [];
    }
    const events: WhatsAppPollVoteEvent[] = [];
    for (const pollUpdate of update.pollUpdates ?? []) {
      const voteKey = pollUpdate.pollUpdateMessageKey;
      const updateId = voteKey?.id?.trim();
      const voterJid = voteKey ? requiredKeyAuthor(voteKey, meId) : undefined;
      if (!updateId || !voterJid || !pollUpdate.vote) {
        continue;
      }
      events.push(
        recordVoteEvent({
          stored,
          updateId,
          voterJid,
          selectedOptionHashes: pollUpdate.vote.selectedOptions ?? [],
          timestampMs: asMilliseconds(pollUpdate.senderTimestampMs),
          direction: voteKey?.fromMe ? "outbound" : "inbound",
        }),
      );
    }
    return events;
  };

  return { processMessage, processMessageUpdate } as const;
}
