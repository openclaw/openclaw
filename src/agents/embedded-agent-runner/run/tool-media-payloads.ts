import { isDeepStrictEqual } from "node:util";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isRenderablePayload,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayload,
  type ReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import { collectReplyMediaEntries } from "../../../infra/outbound/reply-media-entries.js";
import { hasReplyPayloadContent } from "../../../interactive/payload.js";
import { normalizeMediaReferenceForComparison } from "../../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../../media/parse.js";
import {
  copyCoreTtsAttemptResultProvenance,
  getCoreTtsAttemptResultMediaUrls,
} from "../../tools/tts-tool-result-provenance.js";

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
  payloads?: ReplyPayload[];
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  finalAnswerOnly?: boolean;
  allowImplicitToolMedia?: boolean;
};

const replyMediaReferences = (payload: ReplyPayload) =>
  collectReplyMediaEntries(payload).flatMap(({ url, sourceUrls }) =>
    [url].concat(sourceUrls ?? []),
  );

const payloadMediaUrls = (payload: ReplyPayload) => [
  ...(payload.mediaUrls ?? []),
  ...(payload.mediaUrl ? [payload.mediaUrl] : []),
];

function findAnswerWithSelectedMedia(
  payloads: ReplyPayload[],
  toolMediaUrls: string[],
  mediaReferences = replyMediaReferences,
) {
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
        ...mediaReferences(payload),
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
    ? findAnswerWithSelectedMedia(payloads, mediaUrls, payloadMediaUrls)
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
  if (visiblePayload?.text && mediaUrls.length > 0 && !isSourceReplyTranscriptMirror) {
    const selected = splitMediaFromOutput(visiblePayload.text, {
      extractAudioDirectives: false,
      extractMediaDirectives: false,
      markdownImageAllowlist: mediaUrls,
    });
    if (selected.mediaUrls?.length) {
      const selectedMediaUrls = new Set(selected.mediaUrls);
      if (!answer) {
        mediaUrls = mediaUrls.filter((url) => selectedMediaUrls.has(url));
      }
      payloads[payloadIndex] = copyReplyPayloadMetadata(visiblePayload, {
        ...visiblePayload,
        text: selected.text,
      });
    }
  }
  return { payloads, mediaUrls, payloadIndex, isSourceReplyTranscriptMirror };
}

function mergeSelectedToolMedia(
  params: ToolMediaMergeParams,
  {
    payloads,
    mediaUrls,
    payloadIndex,
    isSourceReplyTranscriptMirror,
  }: ReturnType<typeof selectToolMedia>,
): ReplyPayload[] | undefined {
  const mediaUrlSet = new Set(mediaUrls);
  const autoDeliveryMediaUrls = normalizeUniqueTrimmedStringList(params.toolAutoDeliveryMediaUrls);
  const hostOwnedMediaUrls = normalizeUniqueTrimmedStringList(params.hostOwnedToolMediaUrls).filter(
    (url) => mediaUrlSet.has(url),
  );
  if (
    mediaUrls.length === 0 &&
    autoDeliveryMediaUrls.length === 0 &&
    !params.toolAudioAsVoice &&
    !params.toolTrustedLocalMedia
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
  const markToolMedia = (payload: ReplyPayload, toolVoice: boolean) => {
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
  const buildMediaPayload = (urls: string[], includeAudio: boolean): ReplyPayload => {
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
  const appendOwnedMedia = (nextPayloads: ReplyPayload[]): ReplyPayload[] => {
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

function mergeToolMediaBatches(
  params: ToolMediaMergeParams,
  batches: ToolMediaBatch[],
  carried: boolean,
): ReplyPayload[] | undefined {
  const payloads = params.payloads?.length ? [...params.payloads] : [];
  const entries = payloads.map((payload) => collectReplyMediaEntries(payload));
  const urlsFor = (payload: ReplyPayload) =>
    normalizeUniqueTrimmedStringList(collectReplyMediaEntries(payload).map(({ url }) => url));
  const references = (index: number, url: string) =>
    entries[index]?.some(
      (entry) =>
        entry.url.trim() === url || entry.sourceUrls?.some((source) => source.trim() === url),
    );
  const allUrls = normalizeUniqueTrimmedStringList(
    batches.flatMap((batch) => batch.toolMediaUrls ?? []),
  );
  const automatic = normalizeUniqueTrimmedStringList(
    batches.flatMap((batch) => batch.toolAutoDeliveryMediaUrls ?? []),
  );
  const strict = params.allowImplicitToolMedia === false && !params.finalAnswerOnly;
  const answer = params.finalAnswerOnly
    ? findAnswerWithSelectedMedia(payloads, allUrls)
    : undefined;
  const first = payloads.findIndex((payload) => !payload.isReasoning && !payload.isError);
  const eligible = payloads.flatMap((payload, index) =>
    !payload.isReasoning &&
    !payload.isError &&
    !getReplyPayloadMetadata(payload)?.precedingInputAnswer &&
    !(
      params.sourceReplyDeliveryMode === "message_tool_only" &&
      getReplyPayloadMetadata(payload)?.sourceReplyTranscriptMirror
    )
      ? [index]
      : [],
  );
  const anchor = answer?.index ?? (strict ? (eligible[0] ?? -1) : first);
  const mirror =
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    getReplyPayloadMetadata(payloads[answer ? anchor : first] ?? {})?.sourceReplyTranscriptMirror;
  const selected = new Set(
    answer
      ? allUrls.filter((url) => answer.selected.includes(url) || automatic.includes(url))
      : allUrls,
  );
  const explicit = new Set(answer?.selected);
  const markdown = new Set<string>();
  const markdownSource = new Map<string, number>();
  for (const index of strict ? eligible : anchor < 0 ? [] : [anchor]) {
    const payload = payloads[index]!;
    for (const url of allUrls) {
      if (references(index, url)) {
        explicit.add(url);
      }
    }
    if (!mirror && payload.text && selected.size) {
      const parsed = splitMediaFromOutput(payload.text, {
        extractAudioDirectives: false,
        extractMediaDirectives: false,
        markdownImageAllowlist: [...selected],
      });
      if (parsed.mediaUrls?.length) {
        for (const url of parsed.mediaUrls) {
          explicit.add(url);
          markdown.add(url);
          if (!markdownSource.has(url)) {
            markdownSource.set(url, index);
          }
        }
        payloads[index] = copyReplyPayloadMetadata(payload, { ...payload, text: parsed.text });
      }
    }
  }
  if (!answer && markdown.size) {
    for (const url of selected) {
      if (!(strict ? explicit : markdown).has(url)) {
        selected.delete(url);
      }
    }
  }
  if (params.allowImplicitToolMedia === false) {
    const owned = new Set(
      batches.flatMap((batch) => [
        ...normalizeUniqueTrimmedStringList(batch.hostOwnedToolMediaUrls).filter((url) =>
          batch.toolMediaUrls?.some((source) => source.trim() === url),
        ),
        ...(batch.toolAutoDeliveryMediaUrls ?? []),
      ]),
    );
    for (const url of selected) {
      if (!explicit.has(url) && !owned.has(url)) {
        selected.delete(url);
      }
    }
  }
  type File = {
    raw: string;
    url: string;
    index: number;
    batch: ToolMediaBatch;
    kind: "normal" | "host" | "auto";
  };
  const files = new Map<string, File>();
  const assignedUrls = new Set<string>();
  for (const kind of ["host", "auto", "normal"] as const) {
    for (const batch of batches) {
      const produced = normalizeUniqueTrimmedStringList(batch.toolMediaUrls);
      const candidates =
        kind === "host"
          ? normalizeUniqueTrimmedStringList(batch.hostOwnedToolMediaUrls).filter((url) =>
              produced.includes(url),
            )
          : kind === "auto"
            ? normalizeUniqueTrimmedStringList(batch.toolAutoDeliveryMediaUrls)
            : produced;
      for (const raw of candidates) {
        const independent =
          params.sourceReplyDeliveryMode === "message_tool_only" && kind !== "normal";
        if (
          files.has(raw) ||
          (!selected.has(raw) && !(independent && kind === "auto")) ||
          (mirror && !independent)
        ) {
          continue;
        }
        const authored = references(anchor, raw)
          ? anchor
          : strict
            ? eligible.find((index) => references(index, raw))
            : undefined;
        const index = authored ?? markdownSource.get(raw) ?? anchor;
        const entry = entries[index]?.find(
          (candidate) => candidate.url.trim() === raw || candidate.sourceUrls?.includes(raw),
        );
        const url = entry?.url ?? raw;
        if (assignedUrls.has(url)) {
          continue;
        }
        assignedUrls.add(url);
        files.set(raw, { raw, url, index, batch, kind: independent ? kind : "normal" });
      }
    }
  }
  const empty =
    !files.size &&
    !mirror &&
    !params.finalAnswerOnly &&
    params.allowImplicitToolMedia !== false &&
    batches.some((batch) => batch.toolAudioAsVoice || batch.toolTrustedLocalMedia);
  if (!files.size && !empty) {
    return carried ? payloads : params.payloads;
  }
  const sourceVoiceFor = (index: number, urls: string[]) => {
    const source = payloads[index];
    const voice = source && getReplyPayloadMetadata(source)?.toolVoiceMediaUrls;
    return Boolean(
      source?.audioAsVoice &&
      (!voice?.length ||
        urls.some((url) =>
          voice?.some(
            (raw) =>
              raw === url ||
              entries[index]?.some((entry) => entry.url === url && entry.sourceUrls?.includes(raw)),
          ),
        )),
    );
  };
  const matches = (index: number, url: string, file: File) =>
    file.url === url ||
    file.raw === url ||
    entries[index]?.some((entry) => entry.url === url && entry.sourceUrls?.includes(file.raw));
  const base = payloads.map((payload, index) => {
    if (mirror || !(strict ? eligible.includes(index) : index === anchor)) {
      return payload;
    }
    const remaining = entries[index]!.filter(
      (entry) => ![...files.values()].some((file) => matches(index, entry.url, file)),
    );
    if (remaining.length === entries[index]!.length) {
      return payload;
    }
    const urls = normalizeUniqueTrimmedStringList(remaining.map(({ url }) => url));
    return {
      ...payload,
      mediaUrl: urls.includes(payload.mediaUrl ?? "") ? payload.mediaUrl : undefined,
      mediaUrls: urls.length ? urls : undefined,
      attachments: payload.attachments
        ? collectReplyMediaEntries(payload, urls).map(({ attachment }) => attachment ?? {})
        : undefined,
      audioAsVoice: urls.length && sourceVoiceFor(index, urls) ? true : undefined,
      trustedLocalMedia: urls.length ? payload.trustedLocalMedia : undefined,
    };
  });
  type Group = { index: number; batch: ToolMediaBatch; kind: File["kind"]; files: File[] };
  const groups: Group[] = [];
  const producedPosition = (file: File) => {
    const position = normalizeUniqueTrimmedStringList(file.batch.toolMediaUrls).indexOf(file.raw);
    return position < 0 ? Number.MAX_SAFE_INTEGER : position;
  };
  for (const batch of batches) {
    const batchFiles = [...files.values()]
      .filter((file) => file.batch === batch)
      .toSorted((left, right) => producedPosition(left) - producedPosition(right));
    for (const file of batchFiles) {
      let group = groups.find(
        (candidate) =>
          candidate.index === file.index &&
          candidate.batch === batch &&
          candidate.kind === file.kind,
      );
      if (!group) {
        group = { index: file.index, batch, kind: file.kind, files: [] };
        groups.push(group);
      }
      group.files.push(file);
    }
  }
  if (empty) {
    groups.push({
      index: anchor,
      batch: batches.find((batch) => batch.toolAudioAsVoice || batch.toolTrustedLocalMedia)!,
      kind: "normal",
      files: [],
    });
  }
  const kindOrder = { normal: 0, host: 1, auto: 2 };
  groups.sort(
    (left, right) =>
      (strict
        ? (left.index < 0 ? payloads.length : left.index) -
          (right.index < 0 ? payloads.length : right.index)
        : 0) ||
      batches.indexOf(left.batch) - batches.indexOf(right.batch) ||
      kindOrder[left.kind] - kindOrder[right.kind],
  );
  const claimed = new Set<number>();
  const appended: Array<{ index: number; payload: ReplyPayload }> = [];
  const project = (
    source: ReplyPayload | undefined,
    target: ReplyPayload,
    assigned: File[],
    text: boolean,
    independent = false,
  ) => {
    const urls = urlsFor(target);
    const sourceFiles = independent ? new Set(source ? urlsFor(source) : []) : undefined;
    const sourceEntries = source
      ? collectReplyMediaEntries(source, urls).filter(
          (entry) => !sourceFiles || sourceFiles.has(entry.url),
        )
      : [];
    const raw = new Set([
      ...urls,
      ...assigned.map((file) => file.raw),
      ...sourceEntries.flatMap((entry) => entry.sourceUrls ?? []),
    ]);
    const original = source ? getReplyPayloadMetadata(source) : undefined;
    const scoped = (values?: readonly string[]) =>
      normalizeUniqueTrimmedStringList(values).filter((url) => raw.has(url));
    const projectedUrls = (values?: readonly string[]) =>
      urls.filter(
        (url) =>
          (!sourceFiles || sourceFiles.has(url)) &&
          values?.some(
            (value) =>
              value === url ||
              assigned.some((file) => file.url === url && file.raw === value) ||
              sourceEntries.some((entry) => entry.url === url && entry.sourceUrls?.includes(value)),
          ),
      );
    const created = projectedUrls(original?.toolCreatedMediaUrls);
    for (const file of assigned) {
      if (
        !target.trustedLocalMedia &&
        (file.batch.toolTrustedLocalMedia || file.batch.toolCreatedMediaUrls?.includes(file.raw))
      ) {
        created.push(file.url);
      }
    }
    const voice = projectedUrls(original?.toolVoiceMediaUrls);
    if (target.audioAsVoice) {
      for (const file of assigned) {
        if (file.batch.toolVoiceMediaUrls?.includes(file.raw)) {
          voice.push(file.url);
        }
      }
      if (voice.length && source?.audioAsVoice && !original?.toolVoiceMediaUrls?.length) {
        const authored = new Set(urlsFor(source));
        voice.push(...urls.filter((url) => authored.has(url)));
        if (text) {
          voice.push(...assigned.filter((file) => file.batch === params).map((file) => file.url));
        }
      }
    }
    const receipts: NonNullable<ReplyPayloadMetadata["carriedMediaSends"]>[number][] = [];
    const sourceOwned = (value: string) =>
      sourceEntries.some((entry) => entry.url === value || entry.sourceUrls?.includes(value));
    for (const [receipt, offered] of [
      ...(original?.carriedMediaSends ?? []).map(
        (sent) => [sent, independent ? sent.sources.filter(sourceOwned) : sent.sources] as const,
      ),
      ...assigned.flatMap((file) =>
        (file.batch.carriedMediaSends ?? []).map((sent) => [sent, sent.sources] as const),
      ),
    ]) {
      const sources = scoped(offered);
      if (!sources.length) {
        continue;
      }
      const next = { ...receipt, sources };
      if (
        !receipts.some((prior) =>
          isDeepStrictEqual(
            { ...prior, sources: prior.sources.toSorted() },
            { ...next, sources: next.sources.toSorted() },
          ),
        )
      ) {
        receipts.push(next);
      }
    }
    const oldExplicit = new Set(source ? urlsFor(source) : []);
    const inspected = assigned
      .filter(
        (file) => file.batch.inspectedImageUrls?.includes(file.raw) && !oldExplicit.has(file.url),
      )
      .map((file) => file.url);
    const explicitInOutput = [...oldExplicit].filter((url) => urls.includes(url));
    const previousComparison = original?.imageComparison;
    const comparison = previousComparison
      ? {
          explicit: new Set(projectedUrls([...previousComparison.explicit])),
          inspected: new Set(projectedUrls([...previousComparison.inspected])),
        }
      : undefined;
    const { replyMediaSourceUrls, sourceReplyTranscriptMirror, ...inherited } = original ?? {};
    const sourceUrls = replyMediaSourceUrls
      ? new Map(
          sourceEntries
            .filter((entry) => entry.sourceUrls?.length)
            .map(
              (entry) =>
                [normalizeMediaReferenceForComparison(entry.url), entry.sourceUrls!] as const,
            ),
        )
      : undefined;
    const metadata: ReplyPayloadMetadata = {
      ...(!independent ? inherited : {}),
      ...(!independent && text && sourceReplyTranscriptMirror
        ? { sourceReplyTranscriptMirror }
        : {}),
      ...(independent && target.replyToId
        ? { replyToIdExplicit: original?.replyToIdExplicit }
        : {}),
      ...(sourceUrls?.size ? { replyMediaSourceUrls: sourceUrls } : {}),
      ...(!text ? { tts: undefined } : {}),
      toolCreatedMediaUrls: created.length ? [...new Set(created)] : undefined,
      toolVoiceMediaUrls: voice.length ? [...new Set(voice)] : undefined,
      carriedMediaSends: receipts.length ? receipts : undefined,
      assistantTranscriptMediaUrls: original?.assistantTranscriptMediaUrls
        ? projectedUrls(original.assistantTranscriptMediaUrls)
        : undefined,
      imageComparison:
        explicitInOutput.length && inspected.length
          ? {
              explicit: new Set(explicitInOutput),
              inspected: new Set(inspected),
            }
          : comparison?.explicit.size && comparison.inspected.size
            ? comparison
            : undefined,
    };
    if (original || Object.values(metadata).some((value) => value !== undefined)) {
      setReplyPayloadMetadata(target, metadata);
    }
  };
  for (const group of groups) {
    const { index, batch, kind } = group;
    const source = payloads[index];
    const remaining = base[index];
    const voice =
      kind !== "host" &&
      Boolean(
        batch.toolAudioAsVoice &&
        (!batch.toolVoiceMediaUrls?.length ||
          group.files.some((file) => batch.toolVoiceMediaUrls?.includes(file.raw))),
      );
    const candidateUrls = normalizeUniqueTrimmedStringList([
      ...(remaining ? urlsFor(remaining) : []),
      ...group.files.map((file) => file.url),
    ]);
    const merge =
      source &&
      !source.isCommentary &&
      !claimed.has(index) &&
      kind === "normal" &&
      (!carried || strict || !entries[index]?.length) &&
      (!voice || !urlsFor(remaining!).length || sourceVoiceFor(index, candidateUrls));
    const target: ReplyPayload = merge
      ? { ...remaining }
      : {
          replyToId: source?.replyToId,
          replyToTag: source?.replyToTag,
          replyToCurrent: source?.replyToCurrent,
        };
    const kept = merge ? urlsFor(remaining!) : [];
    const urls = normalizeUniqueTrimmedStringList([
      ...(merge
        ? entries[index]!.map(({ url }) => url).filter(
            (url) => kept.includes(url) || group.files.some((file) => matches(index, url, file)),
          )
        : []),
      ...kept,
      ...group.files.map((file) => file.url),
    ]);
    target.mediaUrls = urls.length ? urls : undefined;
    target.mediaUrl =
      source?.mediaUrl && urls.includes(source.mediaUrl) ? source.mediaUrl : urls[0];
    const authoredUrls = urls.filter((url) => references(index, url));
    target.audioAsVoice =
      kind === "host"
        ? undefined
        : (authoredUrls.length > 0 && sourceVoiceFor(index, authoredUrls)) ||
          (merge && batch === params && sourceVoiceFor(index, urls)) ||
          voice ||
          undefined;
    target.trustedLocalMedia =
      kind === "auto"
        ? true
        : urls.length
          ? urls.every((url) => {
              const entry = entries[index]?.find((candidate) => candidate.url === url);
              return (
                (entry && (source?.trustedLocalMedia || entry.attachment?.trustedLocalMedia)) ||
                group.files.some((file) => file.url === url && file.batch.toolTrustedLocalMedia)
              );
            }) || undefined
          : (!merge && batch.toolTrustedLocalMedia) || undefined;
    if (source?.attachments) {
      target.attachments = collectReplyMediaEntries(source, urls).map(
        ({ attachment }) => attachment ?? {},
      );
    }
    project(source, target, group.files, Boolean(merge), kind !== "normal");
    if (kind !== "normal") {
      markReplyPayloadForSourceSuppressionDelivery(target);
    }
    if (merge) {
      base[index] = target;
      claimed.add(index);
    } else {
      appended.push({ index, payload: target });
    }
  }
  for (const [index, target] of base.entries()) {
    if (target !== payloads[index] && !claimed.has(index)) {
      project(payloads[index], target, [], true);
    }
  }
  const retained = (payload: ReplyPayload, index: number) =>
    !eligible.includes(index) || isRenderablePayload(payload);
  const mirrored = new Set<number>();
  const carriesAuthoredFile = (index: number, payload: ReplyPayload) => {
    const authored = new Set(
      (payloads[index] ? urlsFor(payloads[index]) : []).map((url) =>
        normalizeMediaReferenceForComparison(url),
      ),
    );
    return urlsFor(payload).some((url) => authored.has(normalizeMediaReferenceForComparison(url)));
  };
  for (const { index, payload } of appended) {
    const owner = base[index];
    const carriesAuthored = carriesAuthoredFile(index, payload);
    const ownerMirror = payloads[index]
      ? getReplyPayloadMetadata(payloads[index])?.sourceReplyTranscriptMirror
      : undefined;
    if (
      ownerMirror &&
      carriesAuthored &&
      !mirrored.has(index) &&
      !(owner && retained(owner, index))
    ) {
      mirrored.add(index);
      setReplyPayloadMetadata(payload, { sourceReplyTranscriptMirror: ownerMirror });
    }
    const authoredElsewhere =
      (owner && retained(owner, index) && urlsFor(owner).length > 0) ||
      appended.some((other) => other.index === index && carriesAuthoredFile(index, other.payload));
    if (!carriesAuthored && authoredElsewhere && getReplyPayloadMetadata(payload)) {
      setReplyPayloadMetadata(payload, {
        assistantMessageIndex: undefined,
        assistantTranscriptOwned: undefined,
        assistantTranscriptIdempotencyKey: undefined,
        assistantTranscriptSource: undefined,
      });
    }
  }
  return strict
    ? [
        ...base.flatMap((payload, index) => [
          ...(retained(payload, index) ? [payload] : []),
          ...appended.filter((item) => item.index === index).map((item) => item.payload),
        ]),
        ...appended.filter((item) => item.index < 0).map((item) => item.payload),
      ]
    : [...base.filter(retained), ...appended.map((item) => item.payload)];
}

export function mergeAttemptToolMediaPayloads(
  params: ToolMediaMergeParams,
): ReplyPayload[] | undefined {
  // A clean yield sends only the files its waiting reply selects. Every
  // other reply keeps the completed-reply merge.
  if (params.allowImplicitToolMedia === false) {
    return mergeToolMediaBatches(params, [params], false);
  }
  const selected = selectToolMedia(params);
  return params.finalAnswerOnly && selected.mediaUrls.length === 0
    ? params.payloads
    : mergeSelectedToolMedia(params, selected);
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
    ): ReplyPayload[] | undefined {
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
      if (params.allowImplicitToolMedia === false) {
        return mergeToolMediaBatches(params, [...pending, params], true);
      }
      const allBatches = [...pending, params];
      const selected = selectToolMedia({
        ...params,
        toolMediaUrls: allBatches.flatMap((batch) => batch.toolMediaUrls ?? []),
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
      let payloads: ReplyPayload[] | undefined;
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
