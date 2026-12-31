import fs from "node:fs/promises";
import {
  isNativeAudioMime,
  MAX_AUDIO_BYTES,
  MAX_CONVERTED_AUDIO_BYTES,
} from "@openclaw/media-core/constants";
import { detectMime } from "@openclaw/media-core/mime";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logWarn } from "../logger.js";
import { transcodeAudioBufferForModel } from "../media/audio-transcode.js";
import {
  ORIGINAL_AUDIO_FACT,
  normalizeMediaFacts,
  resolveMediaFactKind,
  type MediaFact,
} from "../media/media-facts.js";
import { saveMediaBuffer } from "../media/store.js";
import { MEDIA_CAPABILITY_DEFAULTS } from "./defaults.constants.js";
import { resolveScopeDecision, resolveTimeoutMs } from "./resolve.js";
import {
  createScopedMediaAttachmentCache,
  normalizeMediaAttachments,
} from "./runner.attachments.js";

export async function attachNativeAudio(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  workspaceDir?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { ctx, cfg, signal } = params;
  const audio = cfg.tools?.media?.audio;
  const mode = audio?.native;
  if (!mode || mode === "off" || resolveScopeDecision({ scope: audio.scope, ctx }) === "deny") {
    return;
  }
  const facts = normalizeMediaFacts(ctx.media);
  const attachments = normalizeMediaAttachments(ctx).filter(({ index }) => {
    const fact = facts[index];
    return (
      fact !== undefined &&
      resolveMediaFactKind(fact) === "audio" &&
      fact.nativeAudio !== true &&
      (fact.replyTarget === true ||
        (mode === "all" && fact.replyTarget === undefined && fact.source !== "quote"))
    );
  });
  if (attachments.length === 0) {
    return;
  }
  const timeoutMs = resolveTimeoutMs(
    audio.timeoutSeconds,
    MEDIA_CAPABILITY_DEFAULTS.audio.timeoutSeconds,
  );
  const cache = createScopedMediaAttachmentCache(attachments, params);
  let remaining = MAX_CONVERTED_AUDIO_BYTES;
  for (const fact of facts) {
    if (fact.nativeAudio) {
      const size =
        fact.sizeBytes ??
        (fact.path ? (await fs.stat(fact.path).catch(() => undefined))?.size : undefined);
      remaining -= size ?? MAX_CONVERTED_AUDIO_BYTES;
    }
  }
  const maxMb = cfg.agents?.defaults?.mediaMaxMb;
  const clipLimit = maxMb === undefined ? MAX_AUDIO_BYTES : Math.floor(maxMb * 1024 * 1024);
  const clips = new Map<number, { buffer: Buffer; contentType: string }>();
  try {
    for (const { index } of attachments) {
      signal?.throwIfAborted();
      const source = await cache.getBuffer({
        attachmentIndex: index,
        maxBytes: MAX_AUDIO_BYTES,
        timeoutMs,
        // Local reads only observe the signal, so it carries the deadline as well.
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
      const limit = Math.max(0, Math.min(remaining, clipLimit));
      const mime = await detectMime({
        buffer: source.buffer,
        headerMime: source.mime ?? facts[index]?.contentType,
        filePath: source.fileName,
      });
      signal?.throwIfAborted();
      const clip = isNativeAudioMime(mime)
        ? { buffer: source.buffer, contentType: mime }
        : await transcodeAudioBufferForModel({
            audioBuffer: source.buffer,
            maxBytes: limit,
            timeoutMs,
            signal,
          });
      signal?.throwIfAborted();
      if (clip.buffer.length > limit) {
        throw new Error("the recordings exceed the audio input limit");
      }
      remaining -= clip.buffer.length;
      clips.set(index, clip);
    }
    const attached = new Map<number, MediaFact>();
    for (const [index, clip] of clips) {
      const fact = facts[index];
      if (!fact) {
        continue;
      }
      const saved = await saveMediaBuffer(
        clip.buffer,
        clip.contentType,
        "inbound",
        MAX_AUDIO_BYTES,
      );
      const { workspaceDir: _workspaceDir, staged: _staged, ...rest } = fact;
      attached.set(index, {
        ...rest,
        [ORIGINAL_AUDIO_FACT]: fact,
        path: saved.path,
        url: `media://inbound/${saved.id}`,
        contentType: clip.contentType,
        sizeBytes: clip.buffer.length,
        nativeAudio: true,
        audioUpload: true,
        audioTurnOnly: true,
      });
    }
    ctx.media = facts.map((fact, index) => attached.get(index) ?? fact);
  } catch (error) {
    signal?.throwIfAborted();
    logWarn(
      `media-understanding: could not attach original audio: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await cache.cleanup();
  }
}
