import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { expect } from "vitest";
import type { PreparedSlackMessage } from "./types.js";

export type DeliveryParams = Omit<
  Parameters<typeof import("../replies.js").deliverReplies>[0],
  "replies"
> & {
  replies: ReplyPayload[];
};

export function createSlackPlatformError(
  error: string,
  details?: { needed?: string; provided?: string },
) {
  // Mirrors @slack/web-api 7.18.0 platformErrorFromResult: message plus structured result data.
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: "slack_webapi_platform_error",
    data: { ok: false, error, ...details },
  });
}

export const requireRecord = createRequireRecord("object", "label-not-object");

function expectRecordFields(record: Record<string, unknown>, fields: Record<string, unknown>) {
  for (const [key, value] of Object.entries(fields)) {
    expect(record[key]).toEqual(value);
  }
}

function requireMockCall(mock: unknown, index: number, label: string): unknown[] {
  const call = (mock as { mock?: { calls?: unknown[][] } }).mock?.calls?.[index];
  if (!call) {
    throw new Error(`missing ${label} call ${index + 1}`);
  }
  return call;
}

export function expectMockCallArgFields(
  mock: unknown,
  index: number,
  fields: Record<string, unknown>,
) {
  expectRecordFields(requireRecord(requireMockCall(mock, index, "call")[0], "params"), fields);
}

export function createSlackPreparedMessageFactory(
  threadTs: string,
  chat: Record<"postMessage" | "update", () => Promise<{ ok: boolean; ts: string }>>,
) {
  return function createPreparedSlackMessage(params?: {
    cfg?: Record<string, unknown>;
    accountConfig?: Record<string, unknown>;
    ctxPayload?: Record<string, unknown>;
    message?: Partial<PreparedSlackMessage["message"]>;
    replyToMode?: "off" | "first" | "all" | "batched";
    isDirectMessage?: boolean;
    route?: Partial<PreparedSlackMessage["route"]>;
    typingReaction?: string;
    ackReactionMessageTs?: string;
    ackReactionPromise?: Promise<boolean> | null;
    relayIdentity?: { username?: string; iconUrl?: string; iconEmoji?: string };
    turnAdoptionLifecycle?: object;
    dispatchReplyFromConfig?: unknown;
    eventScope?: {
      teamId: string;
      client: Record<string, unknown>;
    };
  }) {
    const routeSessionKey = params?.route?.sessionKey ?? "agent:agent-1:slack:C123";
    const mainSessionKey = params?.route?.mainSessionKey ?? "main";
    const lastRoutePolicy =
      params?.route?.lastRoutePolicy ?? (routeSessionKey === mainSessionKey ? "main" : "session");
    const message = {
      channel: "C123",
      ts: "171234.111",
      thread_ts: threadTs,
      user: "U123",
      ...params?.message,
    };

    return {
      ctx: {
        cfg: params?.cfg ?? {},
        runtime: {},
        botToken: "xoxb-test",
        app: { client: { chat } },
        teamId: "T1",
        botUserId: "U_OPENCLAW",
        botId: "B_OPENCLAW",
        textLimit: 4000,
        typingReaction: params?.typingReaction ?? "",
        historyLimit: 0,
        allowFrom: [],
        dispatchReplyFromConfig: params?.dispatchReplyFromConfig,
        setSlackSessionStatus: async () => true,
      },
      account: {
        accountId: "default",
        config: params?.accountConfig ?? {},
      },
      relayIdentity: params?.relayIdentity,
      turnAdoptionLifecycle: params?.turnAdoptionLifecycle,
      eventScope: params?.eventScope,
      message,
      route: {
        agentId: "agent-1",
        accountId: "default",
        mainSessionKey,
        sessionKey: routeSessionKey,
        lastRoutePolicy,
        ...params?.route,
      },
      channelConfig: null,
      replyTarget: `channel:${message.channel}`,
      ctxPayload: {
        MessageThreadId: threadTs,
        ...params?.ctxPayload,
      },
      turn: {
        record: {},
      },
      replyToMode: params?.replyToMode ?? "all",
      isDirectMessage: params?.isDirectMessage ?? false,
      isRoomish: false,
      ackReactionValue: "eyes",
      ackReactionMessageTs: params?.ackReactionMessageTs,
      ackReactionPromise: params?.ackReactionPromise ?? null,
    } as never;
  };
}
