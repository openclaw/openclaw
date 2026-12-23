import {
  normalizeOptionalString,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { resolveConfiguredTtsMode } from "../../tts/tts-config.js";
import type { PreparedTtsPreferences } from "../../tts/tts-preferences.js";
import { resolveTtsSettingsSnapshot } from "../../tts/tts-settings.js";
import { copyReplyPayloadMetadata, isReplyPayloadStatusNotice } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { hasBlockReplyDeliveryCustody } from "./block-reply-delivery.js";
import type { BlockReplySource } from "./block-reply-source.types.js";
import type { AcpBlockText, AcpDispatchDeliveryState } from "./dispatch-acp-delivery.types.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";

const dispatchAcpTtsRuntimeLoader = createLazyImportLoader(
  () => import("../../tts/tts.runtime.js"),
);

export async function maybeApplyAcpTts(params: {
  preparedTtsPreferences: PreparedTtsPreferences;
  payload: ReplyPayload;
  cfg: OpenClawConfig;
  agentId?: string;
  channel?: string;
  accountId?: string;
  kind: ReplyDispatchKind;
  inboundAudio: boolean;
  ttsAuto?: TtsAutoMode;
  skipTts?: boolean;
}): Promise<ReplyPayload> {
  if (params.skipTts || isReplyPayloadStatusNotice(params.payload)) {
    return params.payload;
  }
  const { autoMode } = resolveTtsSettingsSnapshot({
    cfg: params.cfg,
    preparedTtsPreferences: params.preparedTtsPreferences,
    sessionAuto: params.ttsAuto,
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  if (autoMode === "off" || (autoMode === "inbound" && !params.inboundAudio)) {
    return params.payload;
  }
  if (
    params.kind !== "final" &&
    resolveConfiguredTtsMode(params.cfg, {
      agentId: params.agentId,
      channelId: params.channel,
      accountId: params.accountId,
    }) === "final"
  ) {
    return params.payload;
  }
  const { maybeApplyTtsToPayload } = await dispatchAcpTtsRuntimeLoader.load();
  const applied = await maybeApplyTtsToPayload(params);
  return copyReplyPayloadMetadata(params.payload, applied);
}

const channelPluginRuntimeLoader = createLazyImportLoader(
  () => import("../../channels/plugins/index.js"),
);

export async function shouldTreatDeliveredTextAsVisible(params: {
  channel: string | undefined;
  kind: ReplyDispatchKind;
  text: string | undefined;
}): Promise<boolean> {
  if (!normalizeOptionalString(params.text)) {
    return false;
  }
  if (params.kind === "final") {
    return true;
  }
  const channelId = normalizeOptionalLowercaseString(params.channel);
  if (!channelId) {
    return false;
  }
  const { getChannelPlugin } = await channelPluginRuntimeLoader.load();
  const outbound = getChannelPlugin(channelId)?.outbound;
  const visibilityOverride =
    outbound?.shouldTreatDeliveredTextAsVisible ?? outbound?.shouldTreatRoutedTextAsVisible;
  return visibilityOverride?.({ kind: params.kind, text: params.text }) ?? false;
}

type AcpTranscriptSource = {
  sourceText: string;
  sourceBoundaries: ReadonlySet<number>;
};

export function getAcpBlockTranscriptText(
  blocks: AcpBlockText[],
  pendingBlockSource: BlockReplySource | undefined,
  confirmedOnly = false,
  source: AcpTranscriptSource = { sourceText: "", sourceBoundaries: new Set() },
) {
  const deliveredSources = new Set(
    blocks.filter((block) => block.delivered).map((block) => block.source),
  );
  const recoveredSources = new Set(
    blocks.filter((block) => block.delivered === "final").map((block) => block.source),
  );
  recoveredSources.delete(pendingBlockSource);
  for (const block of blocks) {
    if (block.payload.text && !block.delivered) {
      recoveredSources.delete(block.source);
    }
  }
  const fragments = blocks.flatMap((block) => {
    const sourceConfirmed = block.source
      ? (block.source.complete && deliveredSources.has(block.source)) ||
        recoveredSources.has(block.source)
      : block.delivered;
    const text =
      !confirmedOnly || sourceConfirmed
        ? block.transcriptText
        : block.delivered
          ? block.payload.text
          : undefined;
    return text ? [{ text, sourceStart: block.sourceStart }] : [];
  });
  return joinAcpTranscriptFragments(fragments, source);
}

function joinAcpTranscriptFragments(
  fragments: { text: string; sourceStart?: number }[],
  { sourceText, sourceBoundaries }: AcpTranscriptSource,
) {
  let joined = "";
  let previousEnd: number | undefined;
  for (const [index, { text, sourceStart }] of fragments.entries()) {
    const content = text.trim();
    const start =
      sourceStart !== undefined && sourceText.startsWith(content, sourceStart) ? sourceStart : -1;
    const gap =
      previousEnd !== undefined && start >= previousEnd
        ? sourceText.slice(previousEnd, start)
        : undefined;
    const crossesBoundary = [...sourceBoundaries].some(
      (boundary) => previousEnd !== undefined && boundary >= previousEnd && boundary <= start,
    );
    if (gap !== undefined && !gap.trim() && !crossesBoundary) {
      joined = joined.trimEnd() + gap + content;
    } else {
      joined += index ? `\n${text}` : text;
    }
    previousEnd = start >= 0 ? start + content.length : undefined;
  }
  return joined;
}

export function joinAcpBlockText(blocks: AcpBlockText[]) {
  let text = "";
  let previousSource: BlockReplySource | undefined;
  for (const block of blocks) {
    if (block.payload.text) {
      if (text && (!block.source || block.source !== previousSource)) {
        text += "\n";
      }
      text += block.payload.text;
      previousSource = block.source;
    }
  }
  return text;
}

export async function recoverAcpBlockText(
  state: AcpDispatchDeliveryState,
  params: {
    shouldRouteToOriginating: boolean;
    suppressBlockUserDelivery?: boolean;
    abortSignal?: AbortSignal;
    channel?: string;
    onlyUndelivered?: boolean;
  },
) {
  if (
    state.deliveredAnswerFinalToUser ||
    (!params.shouldRouteToOriginating &&
      state.untrackedVisibleText !== "none" &&
      !params.suppressBlockUserDelivery &&
      state.deliveredVisibleText &&
      !state.failedVisibleTextDelivery)
  ) {
    return false;
  }
  const blocks = state.blockTexts.filter(
    (block) => block.needsFinalDelivery && (!params.onlyUndelivered || !block.delivered),
  );
  let queued = false;
  for (const block of blocks) {
    if (params.abortSignal?.aborted) {
      break;
    }
    if (
      block.source &&
      !params.suppressBlockUserDelivery &&
      (await shouldTreatDeliveredTextAsVisible({
        channel: params.channel,
        kind: "block",
        text: block.payload.text,
      })) &&
      hasBlockReplyDeliveryCustody(await block.source.settle())
    ) {
      continue;
    }
    if (params.abortSignal?.aborted) {
      break;
    }
    queued = (await block.deliver("final", true)) || queued;
    if (block.delivered !== "final") {
      break;
    }
  }
  return queued;
}

export function buildAcpTextContinuation(
  payload: ReplyPayload,
  text: string | undefined,
): ReplyPayload {
  return copyReplyPayloadMetadata(payload, {
    text,
    replyToId: payload.replyToId,
    replyToTag: payload.replyToTag,
    replyToCurrent: payload.replyToCurrent,
    isCommentary: payload.isCommentary,
    isReasoning: payload.isReasoning,
  });
}
