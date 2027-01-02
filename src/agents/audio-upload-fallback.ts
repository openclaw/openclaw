import type { RuntimeMsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  asOrdinaryAudioUpload,
  attachRuntimePromptMediaFacts,
  ORIGINAL_AUDIO_FACT,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
  resolveMediaFactKind,
  type MediaFact,
} from "../media/media-facts.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { audioUploadText } from "./embedded-agent-runner/run/images.media-refs.js";
import type { AgentMessage } from "./runtime/index.js";

const transcribedTurns = new WeakMap<
  UserTurnTranscriptRecorder,
  { urls: (string | undefined)[]; transcripts: ReadonlyMap<string, string> }
>();

type UploadContext = {
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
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

export async function transcribeAudioUploads(
  requested: readonly MediaFact[],
  scope: UploadContext,
) {
  const uploads = requested.filter(
    (file) => !file.transcribed && !file.audioTurnOnly && !file.audioSelectionComplete,
  );
  if (uploads.length === 0) {
    return undefined;
  }
  const { config: cfg, signal, assertCurrent } = scope;
  const audio = cfg?.tools?.media?.audio;
  if (!cfg || audio?.enabled === false || (scope.modelSelectionLocked && !audio)) {
    return undefined;
  }
  const turn = scope.userTurnTranscriptRecorder;
  const prepared = turn && transcribedTurns.get(turn);
  if (
    prepared &&
    prepared.urls.length === uploads.length &&
    uploads.every((file, index) => file.url === prepared.urls[index])
  ) {
    signal?.throwIfAborted();
    assertCurrent();
    return prepared.transcripts;
  }
  const ctx: RuntimeMsgContext = {
    SessionKey: scope.sessionKey,
    Provider: scope.messageProvider,
    ChatType: scope.chatType,
    media: uploads.map(asOrdinaryAudioUpload),
  };
  const { applyMediaUnderstandingIfNeeded } =
    await import("../auto-reply/reply/get-reply-preprocessing.js");
  signal?.throwIfAborted();
  assertCurrent();
  const result = await applyMediaUnderstandingIfNeeded({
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
  if (!result) {
    return undefined;
  }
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
  if (turn && transcripts.size) {
    transcribedTurns.set(turn, { urls: uploads.map((file) => file.url), transcripts });
  }
  return transcripts;
}

function textUpload(fact: MediaFact): MediaFact {
  return asOrdinaryAudioUpload(fact[ORIGINAL_AUDIO_FACT] ?? fact);
}

export function projectAudioUploads(
  messages: AgentMessage[],
  transcripts?: ReadonlyMap<string, string>,
): AgentMessage[] {
  let projected: AgentMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") {
      continue;
    }
    const media = readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message);
    if (!media?.some((fact) => fact.nativeAudio && fact.audioUpload)) {
      continue;
    }
    const content = Array.isArray(message.content)
      ? [...message.content]
      : [{ type: "text" as const, text: message.content }];
    for (const fact of media) {
      const text = audioUploadText(fact, transcripts);
      if (text) {
        content.push({ type: "text", text });
      }
    }
    projected ??= messages.slice();
    projected[index] = attachRuntimePromptMediaFacts(
      { ...message, content },
      media.map(textUpload),
    );
  }
  return projected ?? messages;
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
    media: turn.media?.map(textUpload),
  };
}

/** Gives the current message its converted recordings for this run; the saved message keeps the upload. */
export function overlayTurnRecordings(
  messages: AgentMessage[],
  turn: { idempotencyKey?: string; media?: readonly MediaFact[] },
): AgentMessage[] {
  const isAudio = (fact: MediaFact) => resolveMediaFactKind(fact) === "audio";
  const recordings = turn.media?.filter(isAudio) ?? [];
  if (!turn.idempotencyKey) {
    return messages;
  }
  const index = messages.findLastIndex(
    (message) =>
      message.role === "user" && Reflect.get(message, "idempotencyKey") === turn.idempotencyKey,
  );
  const message = messages[index];
  const saved =
    message && (readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message));
  if (
    !message ||
    !saved ||
    (!saved.some((fact) => fact.audioTurnOnly) && !recordings.some((fact) => fact.audioTurnOnly))
  ) {
    return messages;
  }
  const bySource = new Map<string, MediaFact[]>();
  for (const clip of recordings) {
    const source = clip[ORIGINAL_AUDIO_FACT];
    const key = source?.url ?? source?.path;
    if (key && clip.audioTurnOnly && clip.nativeAudio) {
      const queue = bySource.get(key) ?? [];
      queue.push(clip);
      bySource.set(key, queue);
    }
  }
  const legacyOrder =
    !recordings.some((fact) => fact[ORIGINAL_AUDIO_FACT]) &&
    saved.filter(isAudio).length === recordings.length;
  let next = 0;
  const media = saved.map((fact) => {
    if (!isAudio(fact)) {
      return fact;
    }
    const source = fact[ORIGINAL_AUDIO_FACT] ?? fact;
    const key = source.url ?? source.path;
    const recording = legacyOrder
      ? recordings[next++]
      : key
        ? bySource.get(key)?.shift()
        : undefined;
    if (
      recording?.audioTurnOnly &&
      recording.nativeAudio &&
      (!fact.nativeAudio || fact.audioTurnOnly)
    ) {
      return recording;
    }
    return fact.audioTurnOnly ? textUpload(fact) : fact;
  });
  if (media.every((fact, i) => fact === saved[i])) {
    return messages;
  }
  const result = messages.slice();
  result[index] = attachRuntimePromptMediaFacts({ ...message }, media);
  return result;
}
