import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { detectMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import pMap from "p-map";
import type { ActiveMediaModel } from "../../packages/media-understanding-common/src/active-model.js";
import {
  applyAttachmentMarkerBudget,
  type AttachmentContextBlock,
  formatAudioTranscriptForDisplay,
  formatAudioTranscripts,
  formatMediaUnderstandingBody,
  renderMediaAttachmentDisposition,
} from "../../packages/media-understanding-common/src/format.js";
import type {
  MediaUnderstandingCapability,
  MediaUnderstandingDecision,
  MediaUnderstandingOutput,
} from "../../packages/media-understanding-common/src/types.js";
import { configuredOggMode } from "../agents/model-input.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { isTranscriptCommand, markTranscriptCommand } from "../auto-reply/transcript-command.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { buildInboundMediaUriFromPath } from "../media/inbound-media-path.js";
import { parseInboundMediaUri } from "../media/inbound-media-uri.js";
import { normalizeMediaFacts } from "../media/media-facts.js";
import { readMediaBuffer } from "../media/store.js";
import { resolveAttachmentKind } from "./attachments.normalize.js";
import { selectAttachments } from "./attachments.select.js";
import { DEFAULT_ECHO_TRANSCRIPT_FORMAT, sendTranscriptEcho } from "./echo-transcript.js";
import type { ExtractedFileImage } from "./extracted-file-images.js";
import { extractFileContext } from "./file-context.js";
import { resolveFileExtractionLimits } from "./file-extraction-limits.js";
import { assertMediaExecutionCurrent, type MediaExecutionContext } from "./provider-execution.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { resolveConcurrency, resolveScopeDecision } from "./resolve.js";
import { createScopedMediaAttachmentCache } from "./runner.attachments.js";
import { buildProviderRegistry, normalizeMediaAttachments, runCapability } from "./runner.js";

export type ApplyMediaUnderstandingResult = {
  extractedFileImages: ExtractedFileImage[];
  enableLocalPathSelfServe?: (
    contexts: MsgContext[],
    stagedPaths?: ReadonlyMap<number, string>,
  ) => void;
};

const CAPABILITY_ORDER: MediaUnderstandingCapability[] = ["image", "audio", "video"];
const AUDIO_ONLY_CAPABILITY_ORDER: MediaUnderstandingCapability[] = ["audio"];
const EMPTY_VOICE_NOTE_PLACEHOLDER =
  "[Voice note could not be transcribed because the audio attachment was too small]";

const SELF_SERVE_CONTEXT_FIELDS = ["Body", "BodyForAgent", "agentText"] as const;

async function withOriginalOgg(media: MsgContext["media"]) {
  return await Promise.all(
    normalizeMediaFacts(media).map(async (fact) => {
      const url = fact.url?.startsWith("media://inbound/")
        ? fact.url
        : buildInboundMediaUriFromPath(fact.path ?? "");
      const id = url && parseInboundMediaUri(url)?.id;
      if (
        !id ||
        fact.nativeAudio ||
        fact.source ||
        fact.hydrationSuppressed ||
        normalizeMimeType(fact.contentType) !== "audio/ogg"
      ) {
        return fact;
      }
      const saved = await readMediaBuffer(id, "inbound", MAX_AUDIO_BYTES).catch(() => undefined);
      return normalizeMimeType(await detectMime({ buffer: saved?.buffer })) === "audio/ogg"
        ? Object.assign({}, fact, { url, nativeAudio: true as const, audioUpload: true as const })
        : fact;
    }),
  );
}

export async function applyMediaUnderstanding(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  providers?: Record<string, MediaUnderstandingProvider>;
  activeModel?: ActiveMediaModel;
  execution?: MediaExecutionContext;
  processingMode?: "audio-only" | "files-only" | "audio-and-files";
  selfServeLocalPaths?: boolean;
  deliveredImageIndexes?: ReadonlySet<number>;
}): Promise<ApplyMediaUnderstandingResult> {
  const { ctx, cfg } = params;
  // Body can carry channel history. Use it only when the channel supplied no separate user text;
  // an empty RawBody or CommandBody means the sender typed nothing.
  const senderText =
    normalizeOptionalString(ctx.CommandBody) ?? normalizeOptionalString(ctx.RawBody);
  const originalUserText =
    senderText ??
    ((ctx.CommandBody ?? ctx.RawBody) === undefined
      ? normalizeOptionalString(ctx.Body)
      : undefined);

  let builtProviderRegistry: ReturnType<typeof buildProviderRegistry> | undefined;
  let providerRegistryError: { error: unknown } | undefined;
  const providerRegistry = (): ReturnType<typeof buildProviderRegistry> => {
    if (providerRegistryError) {
      throw providerRegistryError.error;
    }
    try {
      return (builtProviderRegistry ??= buildProviderRegistry(params.providers, cfg));
    } catch (error) {
      providerRegistryError = { error };
      throw error;
    }
  };
  const active = params.activeModel;
  const oggMode =
    active?.model &&
    params.processingMode !== "files-only" &&
    params.processingMode !== "audio-only" &&
    resolveScopeDecision({ scope: cfg.tools?.media?.audio?.scope, ctx }) === "allow"
      ? configuredOggMode({
          cfg,
          provider: active.provider,
          modelId: active.model,
          api: active.api,
        })
      : undefined;
  if (oggMode === "original") {
    ctx.media = await withOriginalOgg(ctx.media);
  }
  const media = normalizeMediaFacts(ctx.media);
  const attachments = normalizeMediaAttachments(ctx);
  const cache = createScopedMediaAttachmentCache(attachments, params);

  try {
    const results = await pMap(
      params.processingMode === "files-only"
        ? []
        : params.processingMode === "audio-only" || params.processingMode === "audio-and-files"
          ? AUDIO_ONLY_CAPABILITY_ORDER
          : CAPABILITY_ORDER,
      async (capability) => {
        const request = {
          capability,
          cfg,
          ctx,
          attachments: cache,
          media: attachments,
          agentId: params.agentId,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          providerRegistry,
          config: cfg.tools?.media?.[capability],
          activeModel: params.activeModel,
          execution: params.execution,
        };
        try {
          return await runCapability(request);
        } catch (err) {
          if (shouldLogVerbose()) {
            logVerbose(`Media understanding task failed: ${String(err)}`);
          }
          const selection = selectAttachments({
            capability,
            attachments,
            policy: request.config?.attachments,
          });
          return {
            outputs: [],
            decision: {
              capability,
              outcome: "failed" as const,
              attachments: [],
              attachmentDispositions: Object.fromEntries([
                ...selection.selected.map(
                  ({ index }) => [index, { kind: "failed" as const }] as const,
                ),
                ...selection.droppedAttachmentIndexes.map(
                  (index) => [index, { kind: "not-selected" as const }] as const,
                ),
              ]),
              ...(capability === "image" ? { nativeVisionActive: false } : {}),
            },
          };
        }
      },
      { concurrency: resolveConcurrency(cfg), stopOnError: false },
    );
    if (providerRegistryError) {
      throw providerRegistryError.error;
    }
    const outputs: MediaUnderstandingOutput[] = [];
    const decisions: MediaUnderstandingDecision[] = [];
    const audioAttachmentIndexes = new Set<number>();
    for (const entry of results) {
      decisions.push(entry.decision);
      if (entry.decision.capability !== "audio") {
        for (const output of entry.outputs) {
          outputs.push(output);
        }
        continue;
      }
      const audioOutputsByAttachmentIndex = new Map<number, MediaUnderstandingOutput>();
      for (const output of entry.outputs) {
        audioOutputsByAttachmentIndex.set(output.attachmentIndex, output);
        audioAttachmentIndexes.add(output.attachmentIndex);
      }
      for (const attachment of entry.decision.attachments) {
        const output = audioOutputsByAttachmentIndex.get(attachment.attachmentIndex);
        if (output) {
          outputs.push(output);
        } else if (
          attachment.attempts.some((attempt) => attempt.reason?.trim().startsWith("tooSmall"))
        ) {
          outputs.push({
            kind: "audio.transcription",
            attachmentIndex: attachment.attachmentIndex,
            text: EMPTY_VOICE_NOTE_PLACEHOLDER,
            provider: "openclaw",
            model: "synthetic-empty-audio",
          });
        }
      }
    }

    if (decisions.length > 0) {
      ctx.MediaUnderstandingDecisions = [...(ctx.MediaUnderstandingDecisions ?? []), ...decisions];
    }

    const audioOutputs = outputs.filter((output) => output.kind === "audio.transcription");
    const prepared = ctx.MediaUnderstandingTranscriptText;
    const preflight = prepared === undefined ? ctx.Transcript?.trim() : undefined;
    if (audioOutputs.length > 0 || preflight) {
      if (senderText) {
        // Preflight can project normalized speech into CommandBody while the raw caption stays empty.
        markTranscriptCommand(
          ctx,
          preflight && ctx.RawBody !== undefined
            ? !ctx.RawBody.trim()
            : isTranscriptCommand(ctx, senderText),
        );
      }
      const quoted =
        preflight &&
        attachments.some(
          (attachment) =>
            attachment.alreadyTranscribed &&
            resolveAttachmentKind(attachment) === "audio" &&
            media[attachment.index]?.source === "quote",
        );
      const current = formatAudioTranscripts(
        audioOutputs.filter(
          (output) =>
            audioAttachmentIndexes.has(output.attachmentIndex) &&
            media[output.attachmentIndex]?.source !== "quote",
        ),
      );
      ctx.MediaUnderstandingTranscriptText = [
        prepared,
        formatAudioTranscriptForDisplay({
          caption: prepared ? undefined : (ctx.rawText ?? ctx.RawBody ?? ctx.CommandBody),
          transcript: [quoted ? undefined : preflight, current].filter(Boolean).join("\n\n"),
        }),
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    if (outputs.length > 0) {
      if (audioOutputs.length > 0) {
        const transcript = formatAudioTranscripts(audioOutputs);
        ctx.Transcript = transcript;
        // Real STT outputs only; the synthetic too-small placeholder is not a transcription.
        if (audioAttachmentIndexes.size > 0) {
          const facts = normalizeMediaFacts(ctx.media);
          for (const index of audioAttachmentIndexes) {
            const fact = facts[index];
            if (fact) {
              fact.transcribed = true;
            }
          }
          ctx.media = facts;
        }
        const senderOutputs = audioOutputs.filter(
          (output) => media[output.attachmentIndex]?.source !== "quote",
        );
        const senderTranscript =
          senderOutputs.length > 0 ? formatAudioTranscripts(senderOutputs) : "";
        if (originalUserText == null && senderTranscript) {
          markTranscriptCommand(ctx, true);
        }
        ctx.CommandBody = originalUserText ?? senderTranscript;
        ctx.RawBody = originalUserText ?? senderTranscript;
        const audioCfg = cfg.tools?.media?.audio;
        if (audioCfg?.echoTranscript && senderTranscript) {
          await sendTranscriptEcho({
            ctx,
            cfg,
            transcript: senderTranscript,
            format: audioCfg.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT,
          });
        }
      } else if (originalUserText) {
        ctx.CommandBody = originalUserText;
        ctx.RawBody = originalUserText;
      }
      ctx.MediaUnderstanding = [...(ctx.MediaUnderstanding ?? []), ...outputs];
    }
    const fileContext =
      params.processingMode === "audio-only"
        ? { blocks: [], images: [], localPathSelfServeUpgrades: [] }
        : await extractFileContext({
            attachments,
            cache,
            cfg,
            limits: resolveFileExtractionLimits(cfg),
            skipAttachmentIndexes:
              audioAttachmentIndexes.size > 0 ? audioAttachmentIndexes : undefined,
            selfServePathsEnabled: params.selfServeLocalPaths === true,
            signal: params.execution?.signal,
            assertCurrent: params.execution
              ? () => assertMediaExecutionCurrent(params.execution)
              : undefined,
          });
    const processedCapabilities = new Set(decisions.map((decision) => decision.capability));
    const markerDecisions = ctx.MediaUnderstandingDecisions ?? [];
    const deliveredImageIndexes = params.deliveredImageIndexes;
    const handledIndexes = new Set(outputs.map((output) => output.attachmentIndex));
    const mediaMarkers: AttachmentContextBlock[] = attachments.flatMap((attachment) => {
      const capability = resolveAttachmentKind(attachment);
      if (
        (capability !== "image" && capability !== "audio" && capability !== "video") ||
        !processedCapabilities.has(capability)
      ) {
        return [];
      }
      if (capability === "image" && deliveredImageIndexes?.has(attachment.index)) {
        return [];
      }
      const decision = markerDecisions.findLast(
        (candidate) =>
          candidate.capability === capability &&
          candidate.attachmentDispositions?.[attachment.index] !== undefined,
      );
      if (!decision || handledIndexes.has(attachment.index)) {
        return [];
      }
      const disposition = decision.attachmentDispositions?.[attachment.index];
      if (
        capability === "image" &&
        decision.nativeVisionActive !== false &&
        disposition?.kind !== "failed"
      ) {
        return [];
      }
      const text = disposition ? renderMediaAttachmentDisposition(capability, disposition) : null;
      return text ? [{ text, consumesMarkerBudget: true }] : [];
    });
    const contextBlocks = applyAttachmentMarkerBudget([...fileContext.blocks, ...mediaMarkers]);
    if (outputs.length > 0 || contextBlocks.length > 0) {
      const fileSuffix = contextBlocks.length > 0 ? contextBlocks.join("\n\n").trim() : undefined;
      const enrich = (body?: string, suffix = fileSuffix) => {
        const formatted = formatMediaUnderstandingBody({ body, outputs });
        if (!suffix) {
          return formatted;
        }
        const base = typeof formatted === "string" ? formatted.trim() : "";
        return base ? `${base}\n\n${suffix}`.trim() : suffix;
      };
      const agentBody = ctx.agentText ?? ctx.BodyForAgent ?? ctx.Body;
      if (mediaMarkers.length > 0 && ctx.MediaUnderstandingTranscriptText === undefined) {
        ctx.MediaUnderstandingTranscriptText = enrich(
          agentBody,
          applyAttachmentMarkerBudget(fileContext.blocks).join("\n\n"),
        );
      }
      ctx.agentText = enrich(agentBody);
      ctx.Body = enrich(ctx.Body);
      finalizeInboundContext(ctx, { forceBodyForCommands: true });
    }

    if (oggMode === "with-transcript") {
      ctx.media = await withOriginalOgg(ctx.media);
    }

    return {
      extractedFileImages: fileContext.images,
      ...(fileContext.localPathSelfServeUpgrades.length > 0
        ? {
            enableLocalPathSelfServe: (
              contexts: MsgContext[],
              stagedPaths?: ReadonlyMap<number, string>,
            ) => {
              const upgrades = fileContext.localPathSelfServeUpgrades;
              for (const context of contexts) {
                for (const upgrade of upgrades) {
                  const stagedPath = stagedPaths?.get(upgrade.attachmentIndex);
                  if (stagedPaths && !stagedPath) {
                    continue;
                  }
                  const selfServe = upgrade.render(stagedPath);
                  if (!selfServe) {
                    continue;
                  }
                  for (const field of SELF_SERVE_CONTEXT_FIELDS) {
                    const value = context[field];
                    if (typeof value === "string") {
                      context[field] = value.replace(upgrade.fallback, selfServe);
                    }
                  }
                }
              }
            },
          }
        : {}),
    };
  } finally {
    await cache.cleanup();
  }
}
