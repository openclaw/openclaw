import type { ActiveMediaModel } from "../../packages/media-understanding-common/src/active-model.js";
import {
  formatAudioTranscriptForDisplay,
  formatAudioTranscripts,
} from "../../packages/media-understanding-common/src/format.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { resolveLegacyInheritedAuthDir } from "../agents/legacy-inherited-auth-dir.js";
import type { RuntimeMsgContext as MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { normalizeMediaFacts } from "../media/media-facts.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isAudioAttachment } from "./attachments.normalize.js";
import { DEFAULT_ECHO_TRANSCRIPT_FORMAT, sendTranscriptEcho } from "./echo-transcript.js";
import { preferredMediaModelRank } from "./entry-capabilities.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { resolveModelEntries } from "./resolve.js";
import {
  buildProviderRegistry,
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  resolveMediaAttachmentLocalRoots,
  runCapability,
  runNativeAudioCaptions,
} from "./runner.js";

type AudioPreflightParams = {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  assertCurrent?: () => void;
  agentDir?: string;
  workspaceDir?: string;
  providers?: Record<string, MediaUnderstandingProvider>;
  activeModel?: ActiveMediaModel;
};

export async function transcribeFirstAudio(
  params: AudioPreflightParams,
): Promise<string | undefined> {
  return transcribeAudio(params, "first");
}

export async function transcribeAudioAttachments(
  params: AudioPreflightParams,
): Promise<string | undefined> {
  return transcribeAudio(params, "all");
}

type CaptionTargets = {
  captionIndexes: ReadonlySet<number>;
  includeOrdinaryAudio: boolean;
  captions: Map<number, string>;
};

export async function transcribeAudioWithCaptions(
  params: AudioPreflightParams & Omit<CaptionTargets, "captions">,
) {
  const captions = new Map<number, string>();
  const transcript = await transcribeAudio(params, { ...params, captions });
  return { transcript, captions };
}

async function transcribeAudio(
  params: AudioPreflightParams,
  mode: "first" | "all" | CaptionTargets,
): Promise<string | undefined> {
  const { ctx, cfg } = params;
  const firstOnly = mode === "first";
  const targets = typeof mode === "object" ? mode : undefined;

  const audioConfig = cfg.tools?.media?.audio;
  if (audioConfig?.enabled === false) {
    return undefined;
  }

  try {
    const { providers, activeModel } = params;
    const sessionAgentId = parseAgentSessionKey(ctx.SessionKey)?.agentId;
    const agentDir =
      params.agentDir ?? (sessionAgentId ? resolveAgentDir(cfg, sessionAgentId) : undefined);
    const preferred = audioConfig?.preferredModel?.trim();
    let registry: ReturnType<typeof buildProviderRegistry> | undefined;
    const providerRegistry = () => (registry ??= buildProviderRegistry(providers, cfg));
    let source = ctx;
    if (targets && preferred) {
      const [first] = resolveModelEntries({
        cfg,
        capability: "audio",
        config: audioConfig,
        providerRegistry: providerRegistry(),
      });
      if (first && preferredMediaModelRank(first.entry, preferred) > 0) {
        source = {
          ...ctx,
          media: ctx.media?.map((fact, index) =>
            fact.nativeAudio && targets.captionIndexes.has(index)
              ? { ...fact, nativeAudio: undefined }
              : fact,
          ),
        };
      }
    }
    const attachments = normalizeMediaAttachments(source);
    const firstAudio = attachments.find((att) => isAudioAttachment(att) && !att.alreadyTranscribed);
    if (!firstAudio) {
      return undefined;
    }
    const media = firstOnly ? [firstAudio] : attachments;
    const localPathRoots = resolveMediaAttachmentLocalRoots({ cfg, ctx });
    const cache = createMediaAttachmentCache(media, {
      localPathRoots,
      ssrfPolicy: cfg.tools?.web?.fetch?.ssrfPolicy,
    });
    let result: Awaited<ReturnType<typeof runCapability>>;
    try {
      const run = targets && !targets.includeOrdinaryAudio ? runNativeAudioCaptions : runCapability;
      result = await run({
        capability: "audio",
        cfg,
        ctx,
        attachments: cache,
        media,
        agentDir,
        inheritedAuthDir:
          !params.agentDir && agentDir ? resolveLegacyInheritedAuthDir(cfg) : undefined,
        workspaceDir: params.workspaceDir,
        assertCurrent: params.assertCurrent,
        providerRegistry,
        config: cfg.tools?.media?.audio,
        activeModel,
      });
    } finally {
      await cache.cleanup();
    }
    if (!firstOnly) {
      ctx.MediaUnderstandingDecisions = [
        ...(ctx.MediaUnderstandingDecisions ?? []),
        result.decision,
      ];
    }
    const audioOutputs = [];
    for (const output of result.outputs) {
      if (output.kind !== "audio.transcription" || !output.text.trim()) {
        continue;
      }
      if (targets && ctx.media?.[output.attachmentIndex]?.nativeAudio) {
        targets.captions.set(output.attachmentIndex, output.text.trim());
      } else {
        audioOutputs.push(output);
      }
    }
    const transcript = formatAudioTranscripts(audioOutputs).trim();
    if (!transcript) {
      return undefined;
    }

    const facts = normalizeMediaFacts(ctx.media);
    const echoTranscript = formatAudioTranscripts(
      audioOutputs.filter((output) => {
        const index = firstOnly ? firstAudio.index : output.attachmentIndex;
        return facts[index]?.source !== "quote";
      }),
    ).trim();
    if (audioConfig?.echoTranscript && echoTranscript) {
      await sendTranscriptEcho({
        ctx,
        cfg,
        transcript: echoTranscript,
        format: audioConfig.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT,
      });
    }

    for (const output of audioOutputs) {
      const index = firstOnly ? firstAudio.index : output.attachmentIndex;
      const fact = facts[index];
      if (fact) {
        facts[index] = { ...fact, transcribed: true };
      }
    }
    ctx.media = facts;
    if (firstOnly) {
      ctx.Transcript = transcript;
    } else {
      ctx.MediaUnderstandingTranscriptText = formatAudioTranscriptForDisplay({
        caption: ctx.rawText ?? ctx.RawBody ?? ctx.CommandBody,
        transcript: echoTranscript,
      });
    }

    return transcript;
  } catch (err) {
    if (shouldLogVerbose()) {
      logVerbose(`audio-preflight: transcription failed: ${String(err)}`);
    }
    return undefined;
  }
}
