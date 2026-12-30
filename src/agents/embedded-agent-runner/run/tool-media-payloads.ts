import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import { hasReplyPayloadContent } from "../../../interactive/payload.js";
import { splitMediaFromOutput } from "../../../media/parse.js";
import {
  copyCoreTtsAttemptResultProvenance,
  getCoreTtsAttemptResultMediaUrls,
} from "../../tools/tts-tool-result-provenance.js";
import type { EmbeddedAgentRunResult } from "../types.js";

type EmbeddedRunPayload = NonNullable<EmbeddedAgentRunResult["payloads"]>[number];

type ToolMediaBatch = {
  toolMediaUrls?: readonly string[];
  inspectedImageUrls?: readonly string[];
  hostOwnedToolMediaUrls?: readonly string[];
  toolAutoDeliveryMediaUrls?: readonly string[];
  toolAudioAsVoice?: boolean;
  toolVoiceMediaUrls?: readonly string[];
  carriedMediaSends?: ReplyPayloadMetadata["carriedMediaSends"];
  toolTrustedLocalMedia?: boolean;
  toolCreatedMediaUrls?: readonly string[];
};

type ToolMediaMergeParams = ToolMediaBatch & {
  payloads?: EmbeddedRunPayload[];
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  finalAnswerOnly?: boolean;
  allowImplicitToolMedia?: boolean;
};

function findAnswerWithSelectedMedia(payloads: EmbeddedRunPayload[], toolMediaUrls: string[]) {
  let index = -1;
  let selected: string[] = [];
  for (const [candidate, payload] of payloads.entries()) {
    if (
      payload.isReasoning ||
      payload.isError ||
      payload.isCommentary ||
      getReplyPayloadMetadata(payload)?.precedingInputAnswer
    ) {
      continue;
    }
    index = candidate;
    const referenced = new Set(
      normalizeUniqueTrimmedStringList([
        ...(payload.mediaUrls ?? []),
        ...(payload.mediaUrl ? [payload.mediaUrl] : []),
        ...(splitMediaFromOutput(payload.text ?? "", { markdownImageAllowlist: toolMediaUrls })
          .mediaUrls ?? []),
      ]),
    );
    selected = toolMediaUrls.filter((url) => referenced.has(url));
    if (selected.length) {
      break;
    }
  }
  return { index, selected };
}

function selectToolMedia(params: ToolMediaMergeParams) {
  let mediaUrls = normalizeUniqueTrimmedStringList(params.toolMediaUrls);
  const payloads = params.payloads?.length ? [...params.payloads] : [];
  const answer = params.finalAnswerOnly
    ? findAnswerWithSelectedMedia(payloads, mediaUrls)
    : undefined;
  if (answer) {
    const automatic = normalizeUniqueTrimmedStringList(params.toolAutoDeliveryMediaUrls);
    mediaUrls = mediaUrls.filter((url) => answer.selected.includes(url) || automatic.includes(url));
  }
  const payloadIndex =
    answer?.index ?? payloads.findIndex((payload) => !payload.isReasoning && !payload.isError);
  const visiblePayload = payloads[payloadIndex];
  const isSourceReplyTranscriptMirror =
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    visiblePayload &&
    getReplyPayloadMetadata(visiblePayload)?.sourceReplyTranscriptMirror;
  const explicitlySelected = new Set(
    normalizeUniqueTrimmedStringList([
      ...(answer?.selected ?? []),
      ...(visiblePayload?.mediaUrls ?? []),
      ...(visiblePayload?.mediaUrl ? [visiblePayload.mediaUrl] : []),
    ]),
  );
  if (visiblePayload?.text && mediaUrls.length > 0 && !isSourceReplyTranscriptMirror) {
    const selected = splitMediaFromOutput(visiblePayload.text, {
      extractAudioDirectives: false,
      extractMediaDirectives: false,
      markdownImageAllowlist: mediaUrls,
    });
    if (selected.mediaUrls?.length) {
      const selectedMediaUrls = new Set(selected.mediaUrls);
      for (const url of selectedMediaUrls) {
        explicitlySelected.add(url);
      }
      if (!answer) {
        mediaUrls = mediaUrls.filter((url) => selectedMediaUrls.has(url));
      }
      payloads[payloadIndex] = copyReplyPayloadMetadata(visiblePayload, {
        ...visiblePayload,
        text: selected.text,
      });
    }
  }
  // A paused turn has no final reply to own generic tool output. Explicit
  // selections and artifacts with their own delivery contract still survive.
  if (params.allowImplicitToolMedia === false) {
    const owned = new Set(
      normalizeUniqueTrimmedStringList([
        ...(params.hostOwnedToolMediaUrls ?? []),
        ...(params.toolAutoDeliveryMediaUrls ?? []),
      ]),
    );
    mediaUrls = mediaUrls.filter((url) => explicitlySelected.has(url) || owned.has(url));
  }
  return { payloads, mediaUrls, payloadIndex, isSourceReplyTranscriptMirror };
}

export function mergeAttemptToolMediaPayloads(
  params: ToolMediaMergeParams,
): EmbeddedRunPayload[] | undefined {
  return mergeSelectedToolMedia(params, selectToolMedia(params));
}

function mergeSelectedToolMedia(
  params: ToolMediaMergeParams,
  {
    payloads,
    mediaUrls,
    payloadIndex,
    isSourceReplyTranscriptMirror,
  }: ReturnType<typeof selectToolMedia>,
): EmbeddedRunPayload[] | undefined {
  const mediaUrlSet = new Set(mediaUrls);
  const autoDeliveryMediaUrls = normalizeUniqueTrimmedStringList(params.toolAutoDeliveryMediaUrls);
  const hostOwnedMediaUrls = normalizeUniqueTrimmedStringList(params.hostOwnedToolMediaUrls).filter(
    (url) => mediaUrlSet.has(url),
  );
  // Direct and carried batches share this gate: an empty final selection
  // must not turn a retained voice or trust flag into an attachment.
  if (
    mediaUrls.length === 0 &&
    (params.finalAnswerOnly ||
      (autoDeliveryMediaUrls.length === 0 &&
        (params.allowImplicitToolMedia === false ||
          (!params.toolAudioAsVoice && !params.toolTrustedLocalMedia))))
  ) {
    return params.payloads;
  }

  // A retained batch can outlive its voice note. Only delivery of the
  // original audio may apply its voice setting to the selected files.
  const voiceFor = (urls: string[]) =>
    params.toolAudioAsVoice &&
    (!params.toolVoiceMediaUrls?.length ||
      params.toolVoiceMediaUrls.some((url) => urls.includes(url)));
  // A generated file can be split out of the answer that originally
  // referenced it. Both projections need the same delivery evidence.
  const markToolMedia = (payload: EmbeddedRunPayload, toolVoice: boolean) => {
    if (toolVoice && params.toolVoiceMediaUrls?.length) {
      setReplyPayloadMetadata(payload, { toolVoiceMediaUrls: params.toolVoiceMediaUrls });
    }
    const created = payload.mediaUrls?.filter(
      (url) =>
        mediaUrlSet.has(url) &&
        (params.toolTrustedLocalMedia || params.toolCreatedMediaUrls?.includes(url)),
    );
    if (!payload.trustedLocalMedia && created?.length) {
      setReplyPayloadMetadata(payload, { toolCreatedMediaUrls: created });
    }
    if (params.carriedMediaSends?.length) {
      setReplyPayloadMetadata(payload, { carriedMediaSends: params.carriedMediaSends });
    }
    return payload;
  };
  const buildMediaPayload = (urls: string[], includeAudio: boolean): EmbeddedRunPayload => {
    const voice = Boolean(includeAudio && voiceFor(urls));
    return markToolMedia(
      {
        mediaUrls: urls.length ? urls : undefined,
        mediaUrl: urls[0],
        audioAsVoice: voice || undefined,
        trustedLocalMedia: params.toolTrustedLocalMedia || undefined,
      },
      voice,
    );
  };
  const shouldSplitHostOwnedMedia =
    params.sourceReplyDeliveryMode === "message_tool_only" && hostOwnedMediaUrls.length > 0;
  const hostOwnedMediaUrlSet = new Set(hostOwnedMediaUrls);
  const autoDeliveryOnlyMediaUrls = autoDeliveryMediaUrls.filter(
    (url) => !hostOwnedMediaUrlSet.has(url),
  );
  const shouldSplitAutoDeliveryMedia =
    params.sourceReplyDeliveryMode === "message_tool_only" && autoDeliveryOnlyMediaUrls.length > 0;
  const autoDeliveryMediaUrlSet = new Set(autoDeliveryMediaUrls);
  const mergeableMediaUrls =
    shouldSplitHostOwnedMedia || shouldSplitAutoDeliveryMedia
      ? mediaUrls.filter(
          (url) => !hostOwnedMediaUrlSet.has(url) && !autoDeliveryMediaUrlSet.has(url),
        )
      : mediaUrls;
  const appendOwnedMedia = (nextPayloads: EmbeddedRunPayload[]): EmbeddedRunPayload[] => {
    const owned = [
      shouldSplitHostOwnedMedia &&
        markReplyPayloadForSourceSuppressionDelivery(buildMediaPayload(hostOwnedMediaUrls, false)),
      shouldSplitAutoDeliveryMedia &&
        markReplyPayloadForSourceSuppressionDelivery({
          ...buildMediaPayload(autoDeliveryOnlyMediaUrls, true),
          trustedLocalMedia: true,
        }),
    ].filter((payload) => payload !== false);
    return owned.length ? [...nextPayloads, ...owned] : nextPayloads;
  };

  if (isSourceReplyTranscriptMirror) {
    return appendOwnedMedia(payloads);
  }

  const payload = payloads[payloadIndex];
  if (payload && !payload.isCommentary) {
    if (
      mergeableMediaUrls.length === 0 &&
      (shouldSplitHostOwnedMedia || shouldSplitAutoDeliveryMedia)
    ) {
      return appendOwnedMedia(payloads);
    }
    const mergedMediaUrls = Array.from(
      new Set([...(payload.mediaUrls ?? []), ...mergeableMediaUrls]),
    );
    const explicit = new Set([
      ...(payload.mediaUrls ?? []),
      ...(payload.mediaUrl ? [payload.mediaUrl] : []),
    ]);
    // Trust covers the entire payload. Combining an explicit file with a
    // generated one cannot extend either source's trust to unrelated files.
    const combined = new Set([...explicit, ...mergeableMediaUrls]);
    const trusted =
      combined.size > 0 &&
      [...combined].every(
        (url) =>
          (payload.trustedLocalMedia && explicit.has(url)) ||
          (params.toolTrustedLocalMedia && mediaUrlSet.has(url)),
      );
    payloads[payloadIndex] = copyReplyPayloadMetadata(payload, {
      ...payload,
      mediaUrls: mergedMediaUrls.length ? mergedMediaUrls : undefined,
      mediaUrl: payload.mediaUrl ?? mergedMediaUrls[0],
      audioAsVoice: payload.audioAsVoice || voiceFor(mergedMediaUrls) || undefined,
      trustedLocalMedia: trusted || undefined,
    });
    markToolMedia(
      payloads[payloadIndex],
      !payload.audioAsVoice && Boolean(voiceFor(mergedMediaUrls)),
    );
    if (params.inspectedImageUrls?.length) {
      const inspected = mergeableMediaUrls.filter(
        (url) => params.inspectedImageUrls?.includes(url) && !explicit.has(url),
      );
      if (explicit.size && inspected.length) {
        setReplyPayloadMetadata(payloads[payloadIndex], {
          imageComparison: { explicit, inspected: new Set(inspected) },
        });
      }
    }
    return appendOwnedMedia(payloads);
  }

  const needsMediaPayload =
    mergeableMediaUrls.length > 0 || (!shouldSplitHostOwnedMedia && !shouldSplitAutoDeliveryMedia);
  return appendOwnedMedia(
    needsMediaPayload ? [...payloads, buildMediaPayload(mergeableMediaUrls, true)] : payloads,
  );
}

export function createPendingToolMediaCarry() {
  const batches: ToolMediaBatch[] = [];
  return {
    capture(attempt: ToolMediaBatch, toolMediaUrls = attempt.toolMediaUrls): void {
      if (!toolMediaUrls?.length && !attempt.toolAudioAsVoice) {
        return;
      }
      batches.push(
        copyCoreTtsAttemptResultProvenance(attempt, {
          toolMediaUrls,
          hostOwnedToolMediaUrls: attempt.hostOwnedToolMediaUrls,
          inspectedImageUrls: attempt.inspectedImageUrls,
          toolAudioAsVoice: attempt.toolAudioAsVoice,
          toolVoiceMediaUrls: attempt.toolVoiceMediaUrls,
          toolTrustedLocalMedia: attempt.toolTrustedLocalMedia,
          toolCreatedMediaUrls: attempt.toolCreatedMediaUrls,
        }),
      );
    },
    get hasMedia() {
      return batches.some((batch) => batch.toolMediaUrls?.length);
    },
    takeForAnswer() {
      const pending = batches.splice(0);
      return {
        toolMediaUrls: pending.flatMap((batch) => batch.toolMediaUrls ?? []),
        toolAudioAsVoice: pending.some((batch) => batch.toolAudioAsVoice),
        toolVoiceMediaUrls: pending.flatMap((batch) =>
          batch.toolAudioAsVoice ? (batch.toolVoiceMediaUrls ?? batch.toolMediaUrls ?? []) : [],
        ),
        toolTrustedLocalMedia: pending.every((batch) => batch.toolTrustedLocalMedia),
        toolCreatedMediaUrls: pending.flatMap(
          (batch) =>
            (batch.toolTrustedLocalMedia ? batch.toolMediaUrls : batch.toolCreatedMediaUrls) ?? [],
        ),
        carriedMediaSends: pending.flatMap((batch) => batch.carriedMediaSends ?? []),
      };
    },
    retainSends(
      receipts: Pick<
        NonNullable<ReplyPayloadMetadata["carriedMediaSends"]>[number],
        "messagingToolSentTargets" | "messagingToolSentMediaUrls"
      >,
      regenerated?: ReadonlySet<string>,
    ) {
      // A new generation owns its URL even if the earlier answer had no
      // text to consume its pending batch. Drop both the old file and receipt.
      if (regenerated?.size) {
        for (let i = batches.length - 1; i >= 0; i--) {
          const batch = batches[i]!;
          const urls = batch.toolMediaUrls?.filter((url) => !regenerated.has(url));
          if (urls?.length === batch.toolMediaUrls?.length) {
            continue;
          }
          if (!urls?.length) {
            batches.splice(i, 1);
            continue;
          }
          batch.toolMediaUrls = urls;
          batch.carriedMediaSends = batch.carriedMediaSends?.map((send) =>
            Object.assign({}, send, { sources: urls }),
          );
        }
      }
      const { messagingToolSentTargets, messagingToolSentMediaUrls } = receipts;
      if (
        !messagingToolSentMediaUrls.length &&
        !messagingToolSentTargets.some((sent) => sent.mediaUrls?.length)
      ) {
        return;
      }
      for (const batch of batches) {
        if (batch.toolMediaUrls?.length) {
          // Delay comparison until reply threading and path normalization.
          // Only these files were pending when the input changed.
          batch.carriedMediaSends ??= [
            { sources: batch.toolMediaUrls, messagingToolSentTargets, messagingToolSentMediaUrls },
          ];
        }
      }
    },
    merge(
      this: void,
      params: ToolMediaMergeParams,
      operationalRunInstance?: object,
    ): EmbeddedRunPayload[] | undefined {
      if (batches.length === 0) {
        return mergeAttemptToolMediaPayloads(params);
      }
      const pending = batches.map((batch) => ({
        ...batch,
        toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
          batch,
          batch.toolMediaUrls,
          operationalRunInstance,
        ),
      }));
      const allBatches = [...pending, params];
      const selected = selectToolMedia({
        ...params,
        toolMediaUrls: allBatches.flatMap((batch) => batch.toolMediaUrls ?? []),
        // A host-owned claim belongs to its producing batch, not another
        // batch that happens to contain the same URL.
        hostOwnedToolMediaUrls: allBatches.flatMap((batch) => {
          const produced = new Set(normalizeUniqueTrimmedStringList(batch.toolMediaUrls));
          return normalizeUniqueTrimmedStringList(batch.hostOwnedToolMediaUrls).filter((url) =>
            produced.has(url),
          );
        }),
        toolAutoDeliveryMediaUrls: allBatches.flatMap(
          (batch) => batch.toolAutoDeliveryMediaUrls ?? [],
        ),
      });
      const selectedUrls = new Set(selected.mediaUrls);
      const projected = allBatches.map((batch) =>
        Object.assign({}, batch, {
          hadMedia: Boolean(batch.toolMediaUrls?.length || batch.toolAutoDeliveryMediaUrls?.length),
          toolMediaUrls: normalizeUniqueTrimmedStringList(batch.toolMediaUrls).filter((url) =>
            selectedUrls.has(url),
          ),
        }),
      );
      const owners = new Map<string, ToolMediaBatch>();
      for (const field of [
        "hostOwnedToolMediaUrls",
        "toolAutoDeliveryMediaUrls",
        "toolMediaUrls",
      ] as const) {
        for (const batch of projected) {
          for (const raw of batch[field] ?? []) {
            const url = raw.trim();
            if (
              (field !== "hostOwnedToolMediaUrls" || batch.toolMediaUrls.includes(url)) &&
              !owners.has(url)
            ) {
              owners.set(url, batch);
            }
          }
        }
      }
      const visible = selected.payloads[selected.payloadIndex];
      let payloads: EmbeddedRunPayload[] | undefined;
      if (visible?.mediaUrl || visible?.mediaUrls?.length) {
        payloads = selected.payloads;
      }
      if (visible && payloads && !selected.isSourceReplyTranscriptMirror) {
        const mediaUrl =
          visible.mediaUrl && !owners.has(visible.mediaUrl.trim()) ? visible.mediaUrl : undefined;
        const mediaUrls = visible.mediaUrls?.filter((url) => !owners.has(url.trim()));
        if (mediaUrl !== visible.mediaUrl || mediaUrls?.length !== visible.mediaUrls?.length) {
          payloads[selected.payloadIndex] = copyReplyPayloadMetadata(visible, {
            ...visible,
            mediaUrl,
            mediaUrls: mediaUrls?.length ? mediaUrls : undefined,
            ...(!mediaUrl && !mediaUrls?.length
              ? { audioAsVoice: undefined, trustedLocalMedia: undefined }
              : {}),
          });
        }
      }
      for (const batch of projected) {
        const owned = (urls: readonly string[] | undefined) =>
          urls?.filter((url) => owners.get(url.trim()) === batch);
        const mediaUrls = owned(batch.toolMediaUrls) ?? [];
        const toolAutoDeliveryMediaUrls = owned(batch.toolAutoDeliveryMediaUrls);
        if (batch.hadMedia && mediaUrls.length === 0 && !toolAutoDeliveryMediaUrls?.length) {
          continue;
        }
        const first = payloads === undefined;
        const current = first
          ? selected
          : {
              payloads: [],
              payloadIndex: -1,
              isSourceReplyTranscriptMirror: selected.isSourceReplyTranscriptMirror,
            };
        const next = mergeSelectedToolMedia(
          {
            ...batch,
            toolAutoDeliveryMediaUrls,
            hostOwnedToolMediaUrls: owned(batch.hostOwnedToolMediaUrls),
            payloads: first ? selected.payloads : undefined,
            sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
            allowImplicitToolMedia: params.allowImplicitToolMedia,
            finalAnswerOnly: params.finalAnswerOnly,
          },
          {
            ...current,
            mediaUrls,
          },
        );
        payloads = payloads === undefined ? next : [...payloads, ...(next ?? [])];
      }
      const emptied = payloads?.[selected.payloadIndex];
      if (
        payloads &&
        visible &&
        emptied &&
        !hasReplyPayloadContent(emptied, {
          extraContent: emptied.audioAsVoice,
        })
      ) {
        const originalUrls = new Set(
          [...(visible.mediaUrls ?? []), ...(visible.mediaUrl ? [visible.mediaUrl] : [])].map(
            (url) => url.trim(),
          ),
        );
        const replacement = payloads.find(
          (payload, index) =>
            index >= selected.payloads.length &&
            [...(payload.mediaUrls ?? []), ...(payload.mediaUrl ? [payload.mediaUrl] : [])].some(
              (url) => originalUrls.has(url),
            ),
        );
        if (replacement) {
          copyReplyPayloadMetadata(visible, replacement);
          payloads.splice(selected.payloadIndex, 1);
        }
      }
      return payloads ?? selected.payloads;
    },
    clear(): void {
      batches.length = 0;
    },
  };
}
