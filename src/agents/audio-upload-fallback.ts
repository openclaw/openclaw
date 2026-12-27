import type { RuntimeMsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
  resolveMediaFactLocalRef,
} from "./embedded-agent-runner/run/images.media-refs.js";
import type { AgentMessage } from "./runtime/index.js";

const transcribedTurns = new WeakMap<
  UserTurnTranscriptRecorder,
  { identities: (string | undefined)[]; transcripts: ReadonlyMap<string, string> }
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
  const identities = uploads.map((file) => resolveMediaFactLocalRef(file)?.raw);
  if (
    prepared &&
    prepared.identities.length === identities.length &&
    identities.every((identity, index) => identity === prepared.identities[index])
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
    const identity = identities[output.attachmentIndex];
    if (
      output.kind === "audio.transcription" &&
      ctx.media?.[output.attachmentIndex]?.transcribed &&
      identity &&
      output.text.trim()
    ) {
      transcripts.set(identity, output.text);
    }
  }
  if (turn && transcripts.size) {
    transcribedTurns.set(turn, { identities, transcripts });
  }
  return transcripts;
}

export function projectAudioUploads(
  messages: AgentMessage[],
  transcripts?: ReadonlyMap<string, string>,
  select: (fact: MediaFact) => boolean = () => true,
): AgentMessage[] {
  let projected: AgentMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") {
      continue;
    }
    const media = readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message);
    if (!media?.some((fact) => fact.nativeAudio && fact.audioUpload && select(fact))) {
      continue;
    }
    const content = Array.isArray(message.content)
      ? [...message.content]
      : [{ type: "text" as const, text: message.content }];
    for (const fact of media) {
      const text = select(fact) ? audioUploadText(fact, transcripts) : undefined;
      if (text) {
        content.push({ type: "text", text });
      }
    }
    projected ??= messages.slice();
    projected[index] = attachRuntimePromptMediaFacts(
      { ...message, content },
      media.map((fact) => (select(fact) ? asOrdinaryAudioUpload(fact) : fact)),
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
