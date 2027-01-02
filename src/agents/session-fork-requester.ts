import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { isSteeredTurnInput } from "../sessions/user-turn-transcript.metadata.js";
import type { RequesterOrigin } from "./requester-origin.js";
import type { SessionEntry } from "./sessions/session-manager-types.js";

const REQUESTER_FIELDS = [
  "agentAccountId",
  "messageProvider",
  "messageChannel",
  "groupId",
  "groupChannel",
  "groupSpace",
  "spawnedBy",
  "senderId",
  "senderName",
  "senderUsername",
  "senderE164",
  "senderIsOwner",
] as const;

export type SessionForkRequester = Partial<
  Record<Exclude<(typeof REQUESTER_FIELDS)[number], "senderIsOwner">, string>
> & { senderIsOwner?: boolean; requesterOrigin?: RequesterOrigin };

export type SessionForkTurn = {
  requester?: SessionForkRequester;
  model?: { provider: string; model: string };
};

function projectSessionForkRequester(context: SessionForkRequester): SessionForkRequester {
  const requester: SessionForkRequester = {};
  for (const field of REQUESTER_FIELDS) {
    if (context[field] !== undefined) {
      Object.assign(requester, { [field]: context[field] });
    }
  }
  return requester;
}

function readSessionForkRequesterFromTurn(meta: unknown): SessionForkRequester | undefined {
  const record = asOptionalRecord(meta);
  const origin = asOptionalRecord(record?.requesterOrigin);
  if (!record || (!origin && !record.senderId)) {
    return undefined;
  }
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const channel = text(origin?.messageProvider);
  return projectSessionForkRequester({
    agentAccountId: text(origin?.accountId),
    messageProvider: channel,
    messageChannel: channel,
    groupId: text(origin?.groupId),
    groupChannel: text(origin?.groupChannel),
    groupSpace: text(origin?.groupSpace),
    senderId: text(origin?.senderId) ?? text(record.senderId),
    senderName: text(origin?.senderName) ?? text(record.senderName),
    senderUsername: text(origin?.senderUsername) ?? text(record.senderUsername),
    senderE164: text(origin?.senderE164),
  });
}

/** Entries run newest first. */
export function findSessionForkTurn(entries: Iterable<SessionEntry>): SessionForkTurn | undefined {
  let model: SessionForkTurn["model"];
  for (const entry of entries) {
    if (entry.type !== "message") {
      continue;
    }
    const message: { role?: unknown; provider?: unknown; model?: unknown } = entry.message;
    if (Reflect.get(message, "excludeFromContext") === true) {
      continue;
    }
    if (
      !model &&
      message.role === "assistant" &&
      typeof message.provider === "string" &&
      typeof message.model === "string" &&
      message.provider &&
      message.model &&
      !isTranscriptArtifactProvider(message.provider)
    ) {
      model = { provider: message.provider, model: message.model };
    }
    if (message.role === "user" && !isSteeredTurnInput(message)) {
      const requester = readSessionForkRequesterFromTurn(Reflect.get(message, "__openclaw"));
      return { ...(requester ? { requester } : {}), ...(model ? { model } : {}) };
    }
  }
  return undefined;
}
