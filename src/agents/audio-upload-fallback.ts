import type { RuntimeMsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readOwedTurnAudio } from "../media-understanding/turn-audio.js";
import {
  asOrdinaryAudioUpload,
  attachRuntimePromptMediaFacts,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
  type MediaFact,
} from "../media/media-facts.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import {
  audioUploadText,
  turnTranscriptText,
} from "./embedded-agent-runner/run/images.media-refs.js";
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

export async function transcribeAudioUploads(uploads: readonly MediaFact[], scope: UploadContext) {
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

export async function transcribeTurnClips(clips: readonly MediaFact[], scope: UploadContext) {
  const transcripts = await transcribeAudioUploads(
    clips.map((fact) => ({ ...fact, url: fact.url ?? fact.path })),
    scope,
  );
  return [...(transcripts?.values() ?? [])];
}

export async function withTurnAudioPrompt<T extends { prompt: string }>(
  turn: T,
  scope: UploadContext,
): Promise<T> {
  const clips = readOwedTurnAudio(scope.userTurnTranscriptRecorder);
  if (!clips.length) {
    return turn;
  }
  const words = await transcribeTurnClips(clips, scope);
  return { ...turn, prompt: [turn.prompt, ...words.map(turnTranscriptText)].join("\n") };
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
      media.map(asOrdinaryAudioUpload),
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
    media: turn.media?.map(asOrdinaryAudioUpload),
  };
}
