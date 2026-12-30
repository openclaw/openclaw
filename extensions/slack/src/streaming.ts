import type { AnyChunk, KnownBlock, MessageMetadata } from "@slack/types";
import type { WebClient, WebClientOptions } from "@slack/web-api";
import type { ChatStreamer } from "@slack/web-api/dist/chat-stream.js";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { SLACK_MAX_BLOCKS } from "./blocks-input.js";
import { getSlackListenerWriteClient } from "./client.js";
import { buildSlackMessageIdentityPayload } from "./post-message-identity.js";
import type { SlackSendIdentity } from "./send.js";

export type SlackStreamSession = {
  streamer: ChatStreamer;
  channel: string;
  threadTs: string;
  stopped: boolean;
  stoppedBySlack?: boolean;
  delivered: boolean;
  pendingText: string;
  streamedBlocks?: number;
};

type StartSlackStreamParams = {
  client: WebClient;
  clientOptions?: WebClientOptions;
  channel: string;
  threadTs: string;
  text?: string;
  textBlocks?: KnownBlock[];
  chunks?: AnyChunk[];
  taskDisplayMode?: "plan" | "timeline";
  identity?: SlackSendIdentity;
  teamId?: string;
  userId?: string;
};

type AppendSlackStreamParams = {
  session: SlackStreamSession;
  text?: string;
  textBlocks?: KnownBlock[];
  chunks?: AnyChunk[];
};

type StopSlackStreamParams = {
  session: SlackStreamSession;
  chunks?: AnyChunk[];
  metadata?: MessageMetadata;
};

export class SlackStreamNotDeliveredError extends Error {
  readonly pendingText: string;
  readonly slackCode: string;
  constructor(pendingText: string, slackCode: string) {
    super(
      `slack-stream: finalize failed with ${slackCode} before buffered text reached Slack ` +
        `(${pendingText.length} chars pending)`,
    );
    this.name = "SlackStreamNotDeliveredError";
    this.pendingText = pendingText;
    this.slackCode = slackCode;
  }
}

export class SlackStreamMessageTooLongError extends SlackStreamNotDeliveredError {
  constructor(pendingText: string) {
    super(pendingText, "msg_too_long");
    this.name = "SlackStreamMessageTooLongError";
  }
}

type SlackClientStreams = {
  sessions: Set<SlackStreamSession>;
  stopped: Map<string, true>;
};
const streamsByClient = new WeakMap<WebClient, SlackClientStreams>();
const stateBySession = new WeakMap<SlackStreamSession, SlackClientStreams>();
const SLACK_STOPPED_STREAMS_MAX = 1024;

function getSlackClientStreams(client: WebClient): SlackClientStreams {
  let state = streamsByClient.get(client);
  if (!state) {
    state = { sessions: new Set(), stopped: new Map() };
    streamsByClient.set(client, state);
  }
  return state;
}

function releaseSlackStream(session: SlackStreamSession): void {
  stateBySession.get(session)?.sessions.delete(session);
}

function applySlackStreamStop(session: SlackStreamSession): boolean {
  if (session.stoppedBySlack) {
    return true;
  }
  const state = stateBySession.get(session);
  const ts = session.streamer.ts;
  if (!ts || !state?.stopped.delete(`${session.channel}:${ts}`)) {
    return false;
  }
  session.stopped = true;
  session.stoppedBySlack = true;
  releaseSlackStream(session);
  return true;
}

export function markSlackStreamsStopped(
  client: WebClient,
  channelId: string,
  streamingMessageTs: string[],
): void {
  const state = getSlackClientStreams(client);
  for (const ts of streamingMessageTs) {
    state.stopped.set(`${channelId}:${ts}`, true);
  }
  for (const session of state.sessions) {
    applySlackStreamStop(session);
  }
  pruneMapToMaxSize(state.stopped, SLACK_STOPPED_STREAMS_MAX);
}

export async function startSlackStream(
  params: StartSlackStreamParams,
): Promise<SlackStreamSession> {
  const {
    client,
    channel,
    threadTs,
    text,
    textBlocks,
    chunks,
    taskDisplayMode,
    teamId,
    userId,
    identity,
  } = params;
  const writeClient = getSlackListenerWriteClient({
    listenerClient: client,
    clientOptions: params.clientOptions,
    teamId: params.clientOptions?.teamId,
  });
  if (!writeClient) {
    throw new Error(
      "Slack streaming requires an authenticated client with matching workspace scope",
    );
  }
  const streamer = writeClient.chatStream({
    channel,
    thread_ts: threadTs,
    ...(taskDisplayMode ? { task_display_mode: taskDisplayMode } : {}),
    ...(teamId ? { recipient_team_id: teamId } : {}),
    ...(userId ? { recipient_user_id: userId } : {}),
    ...buildSlackMessageIdentityPayload(identity),
  });

  const session: SlackStreamSession = {
    streamer,
    channel,
    threadTs,
    stopped: false,
    delivered: false,
    pendingText: "",
  };
  const state = getSlackClientStreams(client);
  state.sessions.add(session);
  stateBySession.set(session, state);

  await appendSlackStream({ session, text, textBlocks, chunks });
  return session;
}

async function appendSlackTextBlocks(
  session: SlackStreamSession,
  blocks: KnownBlock[],
  chunks: AnyChunk[] | undefined,
) {
  const streamedBlocks = (session.streamedBlocks ?? 0) + blocks.length;
  if (streamedBlocks > SLACK_MAX_BLOCKS) {
    return undefined;
  }
  try {
    const result = await session.streamer.append({
      chunks: [...(chunks ?? []), { type: "blocks", blocks }],
    });
    session.streamedBlocks = streamedBlocks;
    return result;
  } catch (err) {
    const code = extractSlackErrorCode(err);
    if (applySlackStreamStop(session) || !code || !SLACK_REJECTED_BLOCKS_ERROR_CODES.has(code)) {
      throw err;
    }
    logVerbose(`slack-stream: native list blocks rejected (${code}); streaming the text instead`);
    return undefined;
  }
}

export async function appendSlackStream(params: AppendSlackStreamParams): Promise<void> {
  const { session, text, textBlocks, chunks } = params;

  if (applySlackStreamStop(session) || session.stopped) {
    return;
  }

  if (!text && !chunks?.length) {
    return;
  }

  if (text) {
    session.pendingText += text;
  }
  try {
    const blocksResult = textBlocks?.length
      ? await appendSlackTextBlocks(session, textBlocks, chunks)
      : undefined;
    const result =
      blocksResult ??
      (await session.streamer.append({
        ...(text ? { markdown_text: text } : {}),
        ...(chunks ? { chunks } : {}),
      }));
    if (result) {
      session.delivered = true;
      session.pendingText = "";
    }
    applySlackStreamStop(session);
  } catch (err) {
    if (applySlackStreamStop(session)) {
      return;
    }
    releaseSlackStream(session);
    throwSlackStreamFailure(session, err);
  }
}

export async function stopSlackStream(
  params: StopSlackStreamParams,
): Promise<{ messageId?: string; rejected?: string }> {
  const { session, chunks, metadata } = params;

  if (applySlackStreamStop(session) || session.stopped) {
    return {};
  }

  session.stopped = true;

  try {
    const stopResponse = await session.streamer.stop(
      chunks?.length || metadata
        ? {
            ...(chunks?.length ? { chunks } : {}),
            ...(metadata ? { metadata } : {}),
          }
        : undefined,
    );
    if (applySlackStreamStop(session)) {
      return {};
    }
    session.delivered = true;
    session.pendingText = "";
    const messageId = stopResponse?.ts ?? stopResponse?.message?.ts;
    return messageId ? { messageId } : {};
  } catch (err) {
    if (applySlackStreamStop(session)) {
      return {};
    }
    const code = extractSlackErrorCode(err) ?? "unknown";
    if (!session.pendingText && session.delivered && BENIGN_SLACK_FINALIZE_ERROR_CODES.has(code)) {
      logVerbose(
        `slack-stream: finalize rejected by Slack (${code}); prior appends delivered, treating stream as stopped`,
      );
      return { rejected: code };
    }
    return throwSlackStreamFailure(session, err);
  } finally {
    releaseSlackStream(session);
  }
}

const BENIGN_SLACK_FINALIZE_ERROR_CODES = new Set<string>([
  "user_not_found",
  "team_not_found",
  "missing_recipient_user_id",
  "missing_recipient_team_id",
  "message_not_in_streaming_state",
  "method_not_supported_for_channel_type",
  "channel_type_not_supported",
  "enterprise_is_restricted",
]);

const SLACK_REJECTED_BLOCKS_ERROR_CODES = new Set<string>([
  ...BENIGN_SLACK_FINALIZE_ERROR_CODES,
  "invalid_arguments",
  "invalid_blocks",
  "invalid_chunks",
  "missing_scope",
  "msg_blocks_too_long",
  "msg_blocks_too_many",
  "msg_too_long",
]);

function throwSlackStreamFailure(session: SlackStreamSession, err: unknown): never {
  const code = extractSlackErrorCode(err) ?? "unknown";
  if (code === "msg_too_long") {
    if (session.delivered || session.streamer.ts) {
      stateBySession.get(session)?.sessions.add(session);
    }
    throw new SlackStreamMessageTooLongError(session.pendingText);
  }
  if (code === "message_not_in_streaming_state") {
    session.stopped = true;
  }
  if (
    session.pendingText &&
    (BENIGN_SLACK_FINALIZE_ERROR_CODES.has(code) || code === "missing_scope")
  ) {
    throw new SlackStreamNotDeliveredError(session.pendingText, code);
  }
  session.stopped = true;
  throw err;
}

function extractSlackErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const record = err as Record<string, unknown>;
  if (record.data && typeof record.data === "object") {
    const inner = (record.data as Record<string, unknown>).error;
    if (typeof inner === "string") {
      return inner;
    }
  }
  const message = typeof record.message === "string" ? record.message : "";
  const match = message.match(/An API error occurred:\s*([a-z_][a-z0-9_]*)/i);
  return match?.[1];
}

export function discardSlackStreamPendingText(session: SlackStreamSession): void {
  session.pendingText = "";
  (session.streamer as unknown as { buffer: string }).buffer = "";
}

export function markSlackStreamFallbackDelivered(session: SlackStreamSession): void {
  if (applySlackStreamStop(session)) {
    return;
  }
  const nativeStreamWasStarted = session.delivered || Boolean(session.streamer.ts);
  discardSlackStreamPendingText(session);
  session.stopped = !nativeStreamWasStarted;
  if (session.stopped) {
    releaseSlackStream(session);
  } else {
    stateBySession.get(session)?.sessions.add(session);
  }
}
