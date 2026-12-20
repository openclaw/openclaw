import { buildInboundMediaNoteProjection } from "../auto-reply/media-note.js";
import type { RuntimeMsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { asOrdinaryAudioUpload, type MediaFact } from "../media/media-facts.js";
import { formatAudioTranscriptForAgent } from "../shared/audio-transcript.js";
import { resolveMediaFactLocalRef } from "./embedded-agent-runner/run/images.media-refs.js";

type UploadContext = {
  config?: OpenClawConfig;
  modelSelectionLocked?: boolean;
  sessionKey?: string;
  messageProvider?: string;
  chatType?: RuntimeMsgContext["ChatType"];
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  provider: string;
  modelId: string;
  api?: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
};

export async function transcribeAudioUploads(uploads: readonly MediaFact[], scope: UploadContext) {
  const { config: cfg, signal, assertCurrent } = scope;
  const audio = cfg?.tools?.media?.audio;
  if (!cfg || audio?.enabled === false || (scope.modelSelectionLocked && !audio)) {
    return undefined;
  }
  const ctx: RuntimeMsgContext = {
    SessionKey: scope.sessionKey,
    Provider: scope.messageProvider,
    ChatType: scope.chatType,
    media: uploads.map(asOrdinaryAudioUpload),
  };
  const { applyMediaUnderstanding } = await import("../media-understanding/apply.runtime.js");
  signal?.throwIfAborted();
  assertCurrent();
  await applyMediaUnderstanding({
    ctx,
    cfg,
    agentId: scope.agentId,
    agentDir: scope.agentDir,
    workspaceDir: scope.workspaceDir,
    processingMode: "audio-only",
    activeModel: { provider: scope.provider, model: scope.modelId, api: scope.api },
    execution: { signal: signal ?? new AbortController().signal, assertCurrent },
  });
  signal?.throwIfAborted();
  assertCurrent();
  const transcripts = new Map<string, string>();
  for (const output of ctx.MediaUnderstanding ?? []) {
    const file = ctx.media?.[output.attachmentIndex];
    if (
      output.kind === "audio.transcription" &&
      file?.transcribed &&
      file.url &&
      output.text.trim()
    ) {
      transcripts.set(file.url, output.text);
    }
  }
  return transcripts;
}

export function audioUploadText(
  fact: MediaFact,
  transcripts?: ReadonlyMap<string, string>,
): string | undefined {
  const ref = fact.nativeAudio && fact.audioUpload && resolveMediaFactLocalRef(fact);
  if (!ref || ref.type !== "media-uri") {
    return undefined;
  }
  const transcript = transcripts?.get(ref.raw);
  return transcript
    ? formatAudioTranscriptForAgent(transcript)
    : buildInboundMediaNoteProjection({
        media: [{ ...asOrdinaryAudioUpload(fact), path: ref.raw, url: ref.raw }],
      }).text;
}

export async function withAudioUploadPrompt<T extends { prompt: string; media?: MediaFact[] }>(
  turn: T,
  uploads: readonly MediaFact[],
  scope: UploadContext,
): Promise<T> {
  const transcripts = await transcribeAudioUploads(uploads, scope);
  const files = uploads.map((file) => audioUploadText(file, transcripts));
  return {
    ...turn,
    prompt: [turn.prompt, ...files].filter(Boolean).join("\n"),
    media: turn.media?.map(asOrdinaryAudioUpload),
  };
}
