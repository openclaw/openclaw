import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type ChannelMessageSendResult,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import {
  type MarkdownIR,
  renderMarkdownIRChunksWithinLimit,
  sanitizeAssistantVisibleText,
  stripMarkdown,
} from "openclaw/plugin-sdk/text-chunking";
import { assertSmsCredentialOwnerAvailable } from "./credential-availability.js";
import { recordInitialSmsDeliveryResult } from "./delivery-observations.js";
import { resolveSignalWireStatusCallbackUrl } from "./public-webhook-url.js";
import { getSmsRuntime } from "./runtime.js";
import { sendSmsViaSignalWire, SIGNALWIRE_MESSAGE_BODY_MAX_LENGTH } from "./signalwire.js";
import { sendSmsViaTwilio, TWILIO_MESSAGE_BODY_MAX_LENGTH } from "./twilio.js";
import type { ResolvedSmsAccount, SmsSendResult } from "./types.js";

const SMS_ASSISTANT_TRANSCRIPT_ROLE_PREFIX = "[assistant-authored transcript] ";
type SmsMessageKind = "text" | "media";
type SmsDeliveryProgressResult = ChannelMessageSendResult & {
  channel: "sms";
  messageId: string;
  chatId: string;
};
type SmsDeliveryProgress = (result: SmsDeliveryProgressResult) => Promise<void> | void;

export type PreparedSmsMediaAttempt = {
  hostedMediaUrl: string;
  cleanupHostedMedia: () => Promise<void>;
  caption?: string;
  remainingChunks: readonly string[];
};

function createSmsMessageReceipt(params: { results: SmsSendResult[]; kind: SmsMessageKind }) {
  const receipt = createMessageReceiptFromOutboundResults({
    results: params.results.map((result) => ({
      channel: "sms",
      messageId: result.sid,
      chatId: result.to,
      toJid: result.to,
      conversationId: result.to,
      meta: {
        ...(result.from ? { from: result.from } : {}),
        ...(result.status ? { status: result.status } : {}),
      },
    })),
    // No threadId: SMS has no threads, and core reads a receipt threadId as the reply's
    // thread placement, so the recipient number would mark it as sent to another thread.
    kind: params.kind,
  });
  if (params.kind === "media") {
    receipt.parts = receipt.parts.map((part, index) =>
      index === 0 ? part : { ...part, kind: "text" },
    );
  }
  return receipt;
}

export function createSmsSendResult(params: {
  results: SmsSendResult[];
  kind: SmsMessageKind;
}): SmsDeliveryProgressResult {
  const first = params.results[0];
  if (!first) {
    throw new Error("SMS send did not return a message ID.");
  }
  return {
    channel: "sms",
    messageId: first.sid,
    chatId: first.to,
    receipt: createSmsMessageReceipt(params),
  };
}

function throwSmsPartialDeliveryError(
  error: unknown,
  results: SmsSendResult[],
  kind: SmsMessageKind,
): never {
  if (results.length === 0) {
    throw error;
  }
  throw createChannelPartialDeliveryError(error, {
    messageIds: results.map((result) => result.sid),
    receipt: createSmsMessageReceipt({ results, kind }),
    visibleReplySent: true,
  });
}

export function toSmsPlainText(text: string): string {
  const visibleText = sanitizeAssistantVisibleText(text);
  return stripMarkdown(visibleText, {
    assistantTranscriptRoleHeaders: true,
    assistantTranscriptRolePrefix: SMS_ASSISTANT_TRANSCRIPT_ROLE_PREFIX,
    linkStyle: "label-and-url",
  })
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function prepareSmsTextChunks(params: { text: string; account: ResolvedSmsAccount }): string[] {
  const text = toSmsPlainText(params.text);
  if (!text) {
    return [];
  }
  const ir: MarkdownIR = { text, styles: [], links: [] };
  const providerLimit =
    params.account.provider === "signalwire"
      ? SIGNALWIRE_MESSAGE_BODY_MAX_LENGTH
      : TWILIO_MESSAGE_BODY_MAX_LENGTH;
  return renderMarkdownIRChunksWithinLimit({
    ir,
    limit: Math.min(params.account.textChunkLimit, providerLimit),
    assistantTranscriptRoleMessageBoundaries: true,
    renderChunk: (chunk) =>
      chunk.annotations?.some((annotation) => annotation.type === "assistant_transcript_role")
        ? `${SMS_ASSISTANT_TRANSCRIPT_ROLE_PREFIX}${chunk.text}`
        : chunk.text,
    measureRendered: (rendered) => rendered.length,
  })
    .map(({ rendered }) => rendered)
    .filter(Boolean);
}

type SmsSendContext = {
  account: ResolvedSmsAccount;
  to: string;
  signal?: AbortSignal;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
  onDeliveryResult?: SmsDeliveryProgress;
};

function requireTwilioHostedMms(account: ResolvedSmsAccount): void {
  if (account.provider !== "twilio") {
    throw new PlatformMessageNotDispatchedError("SignalWire MMS is not available in this build.", {
      cause: undefined,
      retryable: false,
    });
  }
}

export async function sendSmsTextChunks(
  params: SmsSendContext & { text: string },
): Promise<SmsSendResult[]> {
  const chunks = prepareSmsTextChunks(params);
  if (chunks.length === 0) {
    if (params.account.provider === "signalwire") {
      throw new PlatformMessageNotDispatchedError("SignalWire SMS requires non-empty text.", {
        cause: undefined,
        retryable: false,
      });
    }
    throw new Error("SMS send requires non-empty text.");
  }
  return await sendSmsMessages(
    params,
    chunks.map((text) => ({ text })),
    "text",
  );
}

type SmsMessageInput = { text?: string; mediaUrls?: readonly string[] };

async function dispatchSmsMessage(
  params: SmsSendContext,
  message: SmsMessageInput,
): Promise<SmsSendResult> {
  const { account, to } = params;
  switch (account.provider) {
    case "signalwire": {
      const statusCallbackUrl = resolveSignalWireStatusCallbackUrl(account.publicWebhookUrl);
      return await sendSmsViaSignalWire({
        account,
        to,
        ...message,
        ...(statusCallbackUrl ? { statusCallbackUrl } : {}),
        signal: params.signal,
        onPlatformSendDispatch: params.onPlatformSendDispatch,
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      });
    }
    case "twilio": {
      let platformDispatchStarted = false;
      try {
        return await sendSmsViaTwilio({
          account,
          to,
          ...message,
          onPlatformSendDispatch: async () => {
            await params.onPlatformSendDispatch?.();
            platformDispatchStarted = true;
          },
        });
      } catch (error) {
        if (platformDispatchStarted || error instanceof PlatformMessageNotDispatchedError) {
          throw error;
        }
        throw new PlatformMessageNotDispatchedError(
          `SMS send failed before Twilio dispatch: ${formatErrorMessage(error)}`,
          { cause: error },
        );
      }
    }
    default:
      void (account.provider satisfies never);
      throw new PlatformMessageNotDispatchedError("SMS requires a supported provider.", {
        cause: undefined,
        retryable: false,
      });
  }
}

async function sendSmsMessages(
  params: SmsSendContext,
  messages: SmsMessageInput[],
  kind: SmsMessageKind,
): Promise<SmsSendResult[]> {
  const results: SmsSendResult[] = [];
  try {
    for (const [index, message] of messages.entries()) {
      const result = await dispatchSmsMessage(params, message);
      if (params.account.provider === "twilio") {
        try {
          await recordInitialSmsDeliveryResult({ account: params.account, result });
        } catch (error) {
          try {
            getSmsRuntime()
              .logging.getChildLogger({ plugin: "sms", feature: "delivery-status" })
              .warn("SMS delivery initial state could not be persisted.", {
                messageSid: result.sid,
                errorType: error instanceof Error ? error.name : typeof error,
              });
          } catch {}
        }
      }
      results.push(result);
      await params.onDeliveryResult?.(
        createSmsSendResult({ results: [result], kind: index === 0 ? kind : "text" }),
      );
    }
  } catch (error) {
    throwSmsPartialDeliveryError(error, results, kind);
  }
  return results;
}

export async function prepareSmsMediaAttempt(params: {
  account: ResolvedSmsAccount;
  text: string;
  mediaUrl: string;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
}): Promise<PreparedSmsMediaAttempt> {
  requireTwilioHostedMms(params.account);
  if (!params.mediaUrl) {
    throw new Error("MMS send requires mediaUrl.");
  }
  const chunks = prepareSmsTextChunks(params);
  const [caption, ...remainingChunks] = chunks;
  let hostedMedia: Pick<PreparedSmsMediaAttempt, "hostedMediaUrl" | "cleanupHostedMedia">;
  try {
    const { prepareHostedSmsMedia } = await import("./media.js");
    assertSmsCredentialOwnerAvailable(params.account);
    const prepared = await prepareHostedSmsMedia({
      account: params.account,
      mediaUrl: params.mediaUrl,
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: params.mediaLocalRoots,
      mediaReadFile: params.mediaReadFile,
      captionByteLength: Buffer.byteLength(caption ?? "", "utf8"),
    });
    hostedMedia = {
      hostedMediaUrl: prepared.url,
      cleanupHostedMedia: prepared.cleanup,
    };
  } catch (error) {
    if (error instanceof PlatformMessageNotDispatchedError) {
      throw error;
    }
    throw new PlatformMessageNotDispatchedError(
      `SMS media preparation failed before Twilio dispatch: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
  return {
    ...hostedMedia,
    ...(caption ? { caption } : {}),
    remainingChunks,
  };
}

export async function sendPreparedSmsMediaAttempt(
  params: SmsSendContext & { attempt: PreparedSmsMediaAttempt },
): Promise<SmsSendResult[]> {
  requireTwilioHostedMms(params.account);
  return await sendSmsMessages(
    params,
    [
      {
        ...(params.attempt.caption ? { text: params.attempt.caption } : {}),
        mediaUrls: [params.attempt.hostedMediaUrl],
      },
      ...params.attempt.remainingChunks.map((text) => ({ text })),
    ],
    "media",
  );
}
