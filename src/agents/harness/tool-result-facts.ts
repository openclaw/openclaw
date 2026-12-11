import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import type { AgentRunTerminalReplyEvidence } from "../agent-run-terminal-reply.types.js";
import {
  deliveredMessageTextKey,
  projectMessagingToolText,
  type MessagingToolText,
} from "../embedded-agent-helpers/messaging-dedupe.js";
import {
  readEmbeddedMessageDeliveryFact,
  readDeliveredMessageText,
} from "../embedded-agent-message-delivery.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging.types.js";
import {
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
} from "../embedded-agent-tool-media.js";
import { readMcpConnectAction, type McpConnectAction } from "../mcp-connect-action.js";
import { resolveToolResultFailureKind, type ToolResultFailureKind } from "../tool-result-error.js";

export function recordAgentHarnessToolResultTelemetry(params: {
  toolName: string;
  args: Record<string, unknown>;
  result: AgentToolResult<unknown> | undefined;
  mediaTrustResult?: unknown;
  telemetry: AgentHarnessToolResultTelemetry;
  isError: boolean;
  messagingDelivered: boolean;
  mediaDeliveryConfirmed: boolean;
  extractSourceReplyPayload: (
    result: AgentToolResult<unknown> | undefined,
  ) => MessagingToolSourceReplyPayload | undefined;
  collectMessagingMediaUrls: (record: Record<string, unknown>) => string[];
  resolveMessagingMediaSourceUrls: (mediaUrls: readonly string[]) => readonly string[];
  signal: AbortSignal;
  autoDeliveryTtsMediaUrls?: readonly string[];
  coreTtsToolResult?: object;
  messagingTarget?: MessagingToolSend;
  sourceReplyFinal?: boolean;
  trustedLocalMediaToolNames?: ReadonlySet<string>;
}): MessagingToolSend | MessagingToolSourceReplyPayload | undefined {
  if (!params.isError && params.toolName === "cron" && isCronAddAction(params.args)) {
    params.telemetry.successfulCronAdds = (params.telemetry.successfulCronAdds ?? 0) + 1;
  }
  // The reply's sign-in button; the address never enters model text.
  const connectAction = readMcpConnectAction(params.result);
  if (connectAction) {
    params.telemetry.latestMcpConnectAction = connectAction;
  }
  // Only a live invocation may accept new media; committed effects remain evidence.
  if (!params.isError && params.result && !params.signal.aborted) {
    const media = recordAgentHarnessToolResultMedia({
      facts: params.telemetry,
      toolName: params.toolName,
      result: params.result,
      mediaTrustResult: params.coreTtsToolResult ?? params.mediaTrustResult,
      trustedLocalMediaToolNames: params.trustedLocalMediaToolNames,
    });
    if (media) {
      const autoDeliveryMediaUrls = new Set(params.telemetry.toolAutoDeliveryMediaUrls);
      const rawAutoDeliveryMediaUrls = new Set(params.autoDeliveryTtsMediaUrls);
      let retainsCoreTtsMedia = false;
      for (const mediaUrl of media.mediaUrls) {
        if (rawAutoDeliveryMediaUrls.has(mediaUrl)) {
          autoDeliveryMediaUrls.add(mediaUrl);
          retainsCoreTtsMedia = true;
        } else {
          autoDeliveryMediaUrls.delete(mediaUrl);
        }
      }
      params.telemetry.toolAutoDeliveryMediaUrls = [...autoDeliveryMediaUrls];
      if (
        retainsCoreTtsMedia &&
        params.coreTtsToolResult &&
        !params.telemetry.coreTtsToolResults.includes(params.coreTtsToolResult)
      ) {
        params.telemetry.coreTtsToolResults.push(params.coreTtsToolResult);
      }
    }
  }
  if (!params.messagingDelivered) {
    return undefined;
  }
  const delivery = readEmbeddedMessageDeliveryFact(
    asOptionalRecord(asOptionalRecord(params.mediaTrustResult ?? params.result)?.details)
      ?.messageDelivery,
  );
  const terminalReply = !params.isError ? delivery?.terminalReply : undefined;
  if (
    asOptionalRecord(asOptionalRecord(params.mediaTrustResult)?.details)?.sourceReplySink ===
    "internal-ui"
  ) {
    const sourceReplyPayload = params.extractSourceReplyPayload(params.result);
    const record = recordAgentHarnessMessagingDelivery({
      facts: params.telemetry,
      sourceReplyPayload,
      sourceReplyFinal: params.sourceReplyFinal,
      terminalReply,
    });
    if (record && params.mediaDeliveryConfirmed) {
      params.telemetry.confirmedMediaDeliveries.push({
        kind: "sourceReply",
        sourceUrls: params.resolveMessagingMediaSourceUrls(
          params.collectMessagingMediaUrls(record),
        ),
      });
    }
    return record;
  }
  const mediaUrls = params.mediaDeliveryConfirmed
    ? params.collectMessagingMediaUrls(params.args)
    : [];
  const record = recordAgentHarnessMessagingDelivery({
    facts: params.telemetry,
    messageAction: params.toolName === "message" ? params.args.action : undefined,
    text: readFirstString(params.args, ["text", "message", "body", "content"]),
    mediaUrls,
    target: params.messagingTarget ?? {
      tool: params.toolName,
      provider: readFirstString(params.args, ["provider", "channel"]) ?? params.toolName,
      accountId: readFirstString(params.args, ["accountId", "account_id"]),
      to: readFirstString(params.args, ["to", "target", "recipient"]),
      threadId: readFirstString(params.args, ["threadId", "thread_id", "messageThreadId"]),
      ...projectMessagingToolText(undefined, readDeliveredMessageText(params.mediaTrustResult)),
    },
    sourceReplyFinal: params.sourceReplyFinal,
    terminalReply,
  });
  if (mediaUrls.length > 0 && record) {
    params.telemetry.confirmedMediaDeliveries.push({
      kind: "outbound",
      target: record,
      sourceUrls: params.resolveMessagingMediaSourceUrls(mediaUrls),
    });
  }
  return record;
}

/** Presentation can add a failure, but cannot erase a failure from execution. */
export function resolveAgentHarnessToolResultPresentation(params: {
  result: AgentToolResult<unknown>;
  executionIsError: boolean;
  executionFailureKind?: ToolResultFailureKind;
}) {
  const presentationFailureKind = resolveToolResultFailureKind(params.result);
  const failureKind = params.executionFailureKind ?? presentationFailureKind;
  const result =
    params.executionFailureKind && params.executionFailureKind !== presentationFailureKind
      ? {
          ...params.result,
          details: {
            ...(isRecord(params.result.details) ? params.result.details : {}),
            status: params.executionFailureKind,
          },
        }
      : params.result;
  return {
    result,
    isError: params.executionIsError || presentationFailureKind !== undefined,
    failureKind,
  };
}

/** Records a delivery already established by the caller's messaging receipt. */
export function recordAgentHarnessMessagingDelivery(
  params: AgentHarnessMessagingDeliveryParams & {
    target: MessagingToolSend;
    sourceReplyPayload?: undefined;
    messageAction?: undefined;
  },
): MessagingToolSend;
export function recordAgentHarnessMessagingDelivery(
  params: AgentHarnessMessagingDeliveryParams & { sourceReplyPayload?: undefined },
): MessagingToolSend | undefined;
export function recordAgentHarnessMessagingDelivery(
  params: AgentHarnessMessagingDeliveryParams,
): MessagingToolSend | MessagingToolSourceReplyPayload | undefined;
export function recordAgentHarnessMessagingDelivery(
  params: AgentHarnessMessagingDeliveryParams & { target?: MessagingToolText },
): MessagingToolSend | MessagingToolSourceReplyPayload | undefined {
  const { facts, sourceReplyPayload, target, text, mediaUrls = [], sourceReplyFinal } = params;
  facts.didSendViaMessagingTool = true;
  const finality = {
    ...(sourceReplyFinal !== undefined ? { sourceReplyFinal } : {}),
    ...(params.terminalReply ? { terminalReply: params.terminalReply } : {}),
  };
  if (sourceReplyPayload) {
    const record = { ...sourceReplyPayload, ...finality };
    facts.messagingToolSourceReplyPayloads.push(record);
    return record;
  }
  // An edit or deletion changes an existing post. Its receipt updates that post;
  // the mutation's arguments never prove a separate message or attachment was sent.
  if (params.messageAction === "edit" || params.messageAction === "delete") {
    return undefined;
  }
  const sentText = projectMessagingToolText(
    text ?? target?.text,
    target?.[deliveredMessageTextKey],
  );
  if (sentText.text && !params.progress) {
    facts.messagingToolSentTexts.push(sentText.text);
  }
  facts.messagingToolSentMediaUrls.push(...mediaUrls);
  if (!target) {
    return undefined;
  }
  const { text: _requested, ...route } = target;
  const record = {
    ...route,
    ...sentText,
    ...(mediaUrls.length ? { mediaUrls } : {}),
    ...finality,
  };
  facts.messagingToolSentTargets.push(record);
  return record;
}

/** Result presentation supplies artifacts; the concrete tool supplies path trust. */
export function recordAgentHarnessToolResultMedia(params: {
  facts: AgentHarnessToolMediaFacts;
  toolName?: string;
  result: unknown;
  mediaTrustResult?: unknown;
  trustedLocalMediaToolNames?: ReadonlySet<string>;
}) {
  const media = extractToolResultMediaArtifact(params.result);
  if (!media) {
    return undefined;
  }
  const mediaUrls = filterToolResultMediaUrls(
    params.toolName,
    media.mediaUrls,
    params.mediaTrustResult ?? params.result,
    params.trustedLocalMediaToolNames,
  );
  const seen = new Set(params.facts.toolMediaUrls);
  for (const url of mediaUrls) {
    if (!seen.has(url)) {
      seen.add(url);
      params.facts.toolMediaUrls.push(url);
    }
  }
  if (media.audioAsVoice) {
    params.facts.toolAudioAsVoice = true;
  }
  return { ...media, mediaUrls };
}

type AgentHarnessMessagingDeliveryParams = {
  terminalReply?: AgentRunTerminalReplyEvidence;
  facts: AgentHarnessMessagingDeliveryFacts;
  messageAction?: unknown;
  sourceReplyPayload?: MessagingToolSourceReplyPayload;
  target?: MessagingToolSend;
  text?: string;
  mediaUrls?: string[];
  sourceReplyFinal?: boolean;
  progress?: boolean;
};

export type AgentHarnessMessagingDeliveryFacts = {
  didSendViaMessagingTool: boolean;
  messagingToolSentTexts: string[];
  messagingToolSentMediaUrls: string[];
  messagingToolSentTargets: MessagingToolSend[];
  messagingToolSourceReplyPayloads: MessagingToolSourceReplyPayload[];
};

export type AgentHarnessToolMediaFacts = {
  toolMediaUrls: string[];
  toolAudioAsVoice?: boolean;
};

export type AgentHarnessToolResultTelemetry = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts & {
    toolAudioAsVoice: boolean;
    toolAutoDeliveryMediaUrls: string[];
    coreTtsToolResults: object[];
    confirmedMediaDeliveries: Array<
      { sourceUrls: readonly string[] } & (
        | { kind: "outbound"; target: MessagingToolSend }
        | { kind: "sourceReply" }
      )
    >;
    successfulCronAdds?: number;
    latestMcpConnectAction?: McpConnectAction;
  };

export function readFirstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

export function isCronAddAction(args: Record<string, unknown>): boolean {
  const action = args.action;
  return typeof action === "string" && action.trim().toLowerCase() === "add";
}
