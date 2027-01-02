import { resolveAcpThreadSessionDetailLines } from "@openclaw/acp-core/runtime/session-identifiers";
import {
  isSessionIdentityPending,
  resolveSessionIdentityFromMeta,
} from "@openclaw/acp-core/runtime/session-identity";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { prefixSystemMessage } from "../../infra/system-message.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { cleanDeferredFinalText } from "../../tts/captioned-final.js";
import { extractTtsDirectiveFacts } from "../../tts/directive-facts.js";
import { stripTtsDirectivesForTextDelivery } from "../../tts/payload-directives.js";
import { resolveConfiguredTtsMode } from "../../tts/tts-config.js";
import type { PreparedTtsPreferences } from "../../tts/tts-preferences.js";
import { resolveTtsSettingsSnapshot } from "../../tts/tts-settings.js";
import { getReplyPayloadMetadata, markReplyPayloadAsTtsSupplement } from "../reply-payload.js";
import type { AcpDispatchDeliveryCoordinator } from "./dispatch-acp-delivery.js";
import { needsTtsFallback } from "./dispatch-from-config.finalize.js";

const loadDispatchAcpTtsRuntime = createLazyPromise(() => import("../../tts/tts.runtime.js"));
const loadDispatchAcpManagerRuntime = createLazyPromise(
  () => import("./dispatch-acp-manager.runtime.js"),
);

export async function finalizeAcpTurnOutput(params: {
  preparedTtsPreferences: PreparedTtsPreferences;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  delivery: AcpDispatchDeliveryCoordinator;
  inboundAudio: boolean;
  sessionTtsAuto?: TtsAutoMode;
  ttsChannel?: string;
  ttsAccountId?: string;
  shouldDeferVisibleTextForTts: boolean;
  shouldEmitResolvedIdentityNotice: boolean;
  abortSignal?: AbortSignal;
}): Promise<boolean> {
  const ttsMode = resolveConfiguredTtsMode(params.cfg, {
    agentId: params.agentId,
    channelId: params.ttsChannel,
    accountId: params.ttsAccountId,
  });
  const accumulatedBlockTtsText = params.delivery.getAccumulatedBlockTtsText();
  const hasAccumulatedBlockText = accumulatedBlockTtsText.trim().length > 0;
  const { autoMode } = resolveTtsSettingsSnapshot({
    cfg: params.cfg,
    preparedTtsPreferences: params.preparedTtsPreferences,
    sessionAuto: params.sessionTtsAuto,
    agentId: params.agentId,
    channelId: params.ttsChannel,
    accountId: params.ttsAccountId,
  });
  const deferredBlockFacts = hasAccumulatedBlockText
    ? extractTtsDirectiveFacts(accumulatedBlockTtsText).facts
    : undefined;
  const speechEligible = autoMode !== "off" && !(autoMode === "inbound" && !params.inboundAudio);
  const taggedBlockSpeech = autoMode === "tagged" && Boolean(deferredBlockFacts);
  const prelimCanAttemptFinalTts =
    hasAccumulatedBlockText &&
    speechEligible &&
    (ttsMode === "final" ||
      taggedBlockSpeech ||
      (ttsMode === "all" &&
        Boolean(deferredBlockFacts?.text?.trim()) &&
        !cleanDeferredFinalText(accumulatedBlockTtsText).trim()));
  const shouldDeferVisibleTextForTts =
    params.shouldDeferVisibleTextForTts && ttsMode === "final" && prelimCanAttemptFinalTts;
  const accumulatedVisibleBlockText = shouldDeferVisibleTextForTts
    ? cleanDeferredFinalText(accumulatedBlockTtsText)
    : params.delivery.getAccumulatedVisibleBlockText();
  if (!shouldDeferVisibleTextForTts) {
    await params.delivery.settleVisibleText();
  }
  if (params.abortSignal?.aborted) {
    return false;
  }
  const hasDeliveredNonTextAnswer = params.delivery.hasDeliveredNonTextAnswer();
  const hasNonTextAnswer = hasDeliveredNonTextAnswer || params.delivery.hasPendingNonTextAnswer();
  let queuedFinal =
    params.delivery.hasPendingAnswerDelivery() ||
    params.delivery.hasPendingFinalTtsMedia() ||
    hasNonTextAnswer ||
    (params.delivery.hasDeliveredVisibleText() && !params.delivery.hasFailedVisibleTextDelivery());
  const canAttemptFinalTts = prelimCanAttemptFinalTts && !(ttsMode === "all" && hasNonTextAnswer);

  if (
    canAttemptFinalTts &&
    !params.delivery.hasPendingFinalTtsMedia() &&
    !params.delivery.hasDeliveredFinalTtsMedia()
  ) {
    try {
      const { maybeApplyTtsToPayload } = await loadDispatchAcpTtsRuntime();
      if (params.abortSignal?.aborted) {
        return queuedFinal;
      }
      const ttsSyntheticReply = await maybeApplyTtsToPayload({
        preparedTtsPreferences: params.preparedTtsPreferences,
        payload: { text: accumulatedBlockTtsText },
        cfg: params.cfg,
        channel: params.ttsChannel,
        kind: "final",
        inboundAudio: params.inboundAudio,
        ttsAuto: params.sessionTtsAuto,
        agentId: params.agentId,
        accountId: params.ttsAccountId,
      });
      if (ttsSyntheticReply.mediaUrl) {
        const finalTtsPayload = markReplyPayloadAsTtsSupplement(
          {
            ...ttsSyntheticReply,
            text: shouldDeferVisibleTextForTts
              ? accumulatedVisibleBlockText || undefined
              : undefined,
            trustedLocalMedia: true,
          },
          accumulatedBlockTtsText,
          shouldDeferVisibleTextForTts || !params.delivery.hasDeliveredVisibleText()
            ? undefined
            : { visibleTextAlreadyDelivered: true },
        );
        const delivered = await params.delivery.deliver("final", finalTtsPayload, {
          transcriptSource: { kind: "blocks" },
        });
        queuedFinal = queuedFinal || delivered;
      } else if (
        !(getReplyPayloadMetadata(ttsSyntheticReply)?.ttsTextFallback === true && queuedFinal) &&
        ((shouldDeferVisibleTextForTts && ttsSyntheticReply.text?.trim()) ||
          needsTtsFallback(true, accumulatedVisibleBlockText, ttsSyntheticReply.text))
      ) {
        const delivered = await params.delivery.deliver(
          "final",
          { text: ttsSyntheticReply.text },
          { skipTts: true, transcriptSource: { kind: "blocks" } },
        );
        queuedFinal = queuedFinal || delivered;
      }
    } catch (err) {
      logVerbose(`dispatch-acp: accumulated ACP block TTS failed: ${formatErrorMessage(err)}`);
    }
  } else if (
    !speechEligible &&
    hasAccumulatedBlockText &&
    !queuedFinal &&
    !params.delivery.hasPendingFinalTtsMedia() &&
    !params.delivery.hasDeliveredFinalTtsMedia() &&
    !accumulatedVisibleBlockText.trim()
  ) {
    const fallback = stripTtsDirectivesForTextDelivery({
      payload: { text: accumulatedBlockTtsText },
      channel: params.ttsChannel,
      kind: "final",
    });
    if (fallback.text?.trim()) {
      const delivered = await params.delivery.deliver("final", fallback, {
        skipTts: true,
        transcriptSource: { kind: "blocks" },
      });
      queuedFinal = queuedFinal || delivered;
    }
  }

  queuedFinal =
    (await params.delivery.recoverBlockText({ onlyUndelivered: ttsMode === "all" })) || queuedFinal;

  if (params.shouldEmitResolvedIdentityNotice) {
    const { readAcpSessionEntryAsync } = await loadDispatchAcpManagerRuntime();
    const currentSession = await readAcpSessionEntryAsync({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
    });
    if (params.abortSignal?.aborted) {
      return queuedFinal;
    }
    const currentMeta = currentSession?.acp;
    const identityAfterTurn = resolveSessionIdentityFromMeta(currentMeta);
    if (!isSessionIdentityPending(identityAfterTurn)) {
      const resolvedDetails = resolveAcpThreadSessionDetailLines(currentMeta);
      if (resolvedDetails.length > 0) {
        const delivered = await params.delivery.deliver("final", {
          text: prefixSystemMessage(["Session ids resolved.", ...resolvedDetails].join("\n")),
          isStatusNotice: true,
        });
        queuedFinal = queuedFinal || delivered;
      }
    }
  }

  return queuedFinal;
}
