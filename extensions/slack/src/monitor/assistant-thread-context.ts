import type { WebClient } from "@slack/web-api";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { SlackEventScope } from "./event-scope.js";

export type SlackAssistantThreadContext = {
  assistantChannelId: string;
  threadTs: string;
  channelId?: string;
  teamId?: string;
  enterpriseId?: string | null;
  updatedAt: number;
};

const SLACK_ASSISTANT_THREAD_CONTEXT_METADATA_EVENT = "assistant_thread_context";
const SLACK_ASSISTANT_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;
const SLACK_ASSISTANT_CONTEXT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const SLACK_ASSISTANT_CONTEXT_MAX_ENTRIES = 5_000;

export function buildSlackAssistantThreadMetadata(
  context: Omit<SlackAssistantThreadContext, "updatedAt">,
) {
  const eventPayload: Record<string, string> = {};
  if (context.channelId) {
    eventPayload.channel_id = context.channelId;
  }
  if (context.teamId) {
    eventPayload.team_id = context.teamId;
  }
  if (context.enterpriseId) {
    eventPayload.enterprise_id = context.enterpriseId;
  }
  return {
    event_type: SLACK_ASSISTANT_THREAD_CONTEXT_METADATA_EVENT,
    event_payload: eventPayload,
  };
}

function parseSlackAssistantThreadMetadata(value: unknown) {
  const metadata = asOptionalRecord(value);
  if (metadata?.event_type !== SLACK_ASSISTANT_THREAD_CONTEXT_METADATA_EVENT) {
    return undefined;
  }
  const payload = asOptionalRecord(metadata.event_payload);
  if (!payload) {
    return undefined;
  }
  return {
    channelId: normalizeOptionalString(payload.channel_id),
    teamId: normalizeOptionalString(payload.team_id),
    enterpriseId: normalizeOptionalString(payload.enterprise_id),
  };
}

export async function readSlackAssistantThreadContext(params: {
  client: WebClient;
  channelId: string;
  threadTs: string;
}): Promise<Omit<SlackAssistantThreadContext, "updatedAt"> | undefined> {
  const response = await params.client.conversations.replies({
    channel: params.channelId,
    ts: params.threadTs,
    include_all_metadata: true,
    limit: 4,
  });
  for (const message of response.messages ?? []) {
    const context = parseSlackAssistantThreadMetadata(message.metadata);
    if (context) {
      return {
        assistantChannelId: params.channelId,
        threadTs: params.threadTs,
        ...context,
      };
    }
  }
  return undefined;
}

export function createSlackAssistantThreadContextStore(params: { accountId: string }) {
  const contexts = new Map<string, SlackAssistantThreadContext>();
  let lastCleanupAt = Date.now();

  const get = (
    channelId: string | undefined,
    threadTs: string | undefined,
    eventScope?: SlackEventScope,
  ) => {
    if (!channelId || !threadTs) {
      return undefined;
    }
    const key = buildContextKey(params.accountId, channelId, threadTs, eventScope);
    const entry = contexts.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() - entry.updatedAt > SLACK_ASSISTANT_CONTEXT_TTL_MS) {
      contexts.delete(key);
      return undefined;
    }
    return entry;
  };

  const save = (
    context: Omit<SlackAssistantThreadContext, "updatedAt">,
    eventScope?: SlackEventScope,
  ) => {
    const now = Date.now();
    if (now - lastCleanupAt >= SLACK_ASSISTANT_CONTEXT_CLEANUP_INTERVAL_MS) {
      lastCleanupAt = now;
      const cutoff = now - SLACK_ASSISTANT_CONTEXT_TTL_MS;
      for (const [key, entry] of contexts) {
        if (entry.updatedAt < cutoff) {
          contexts.delete(key);
        }
      }
    }
    const key = buildContextKey(
      params.accountId,
      context.assistantChannelId,
      context.threadTs,
      eventScope,
    );
    contexts.delete(key);
    contexts.set(key, { ...context, updatedAt: now });
    pruneMapToMaxSize(contexts, SLACK_ASSISTANT_CONTEXT_MAX_ENTRIES);
  };

  return { get, save };
}

function buildContextKey(
  accountId: string,
  channelId: string,
  threadTs: string,
  eventScope?: SlackEventScope,
) {
  const key = `${channelId}:${threadTs}`;
  return eventScope ? `${accountId}:${eventScope.teamId}:${key}` : key;
}
