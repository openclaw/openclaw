import type { AiTransportHost } from "./host.js";
import { acceptsAudioBlocks } from "./provider-types.js";
import type {
  Api,
  AudioContent,
  AssistantHistoryMessage,
  ModelInputContent,
  ProviderMessage,
  ProviderModel,
} from "./provider-types.js";
import { transformMessages } from "./transcript-transform.js";
import type { Message, Model as CanonicalModel } from "./types.js";

export const AUDIO_OMISSION = "(audio omitted: provider does not support audio input)";
const omissions = {
  image: "(image omitted: model does not support images)",
  video: "(video omitted: provider does not support video input)",
  audio: AUDIO_OMISSION,
};

export function transformProviderMessages<TApi extends Api>(
  messages: ProviderMessage[],
  model: ProviderModel<TApi>,
  normalizeToolCallId?: (
    id: string,
    model: CanonicalModel<TApi>,
    source: AssistantHistoryMessage,
  ) => string,
  toolResultOrder?: "adjacent" | "recorded",
  toolArgumentReplay?: "normalized" | "raw",
  immutable?: AiTransportHost["immutableData"],
): Message[] {
  const target: CanonicalModel<TApi> = {
    ...model,
    input: model.input.filter((type) => type === "text" || type === "image"),
  };
  return transformMessages(
    projectProviderMessages(messages, model),
    target,
    normalizeToolCallId,
    toolResultOrder,
    toolArgumentReplay,
    immutable,
  );
}

const RESPONSES_AUDIO_APIS: ReadonlySet<string> = new Set([
  "openai-responses",
  "openclaw-openai-responses-transport",
  "azure-openai-responses",
  "openclaw-azure-openai-responses-transport",
]);

export function supportsResponsesAudioInput(
  api: Api,
  input: ProviderModel["input"] | undefined,
): boolean {
  return RESPONSES_AUDIO_APIS.has(api) && input?.includes("audio") === true;
}

export function invalidAudioReason(block: AudioContent): string | undefined {
  return block.data.trim() &&
    (block.mimeType === "audio/wav" ||
      block.mimeType === "audio/mpeg" ||
      block.mimeType === "audio/mp3")
    ? undefined
    : "(audio omitted: expected WAV or MP3 audio)";
}

export function projectProviderMessages(
  messages: ProviderMessage[],
  model: ProviderModel,
): Message[] {
  const supportsAudio = acceptsAudioBlocks(model.api) && model.input.includes("audio");
  const supportsImages = model.input.includes("image");
  const supportsVideo =
    (model.api === "openai-completions" || model.api === "google-interactions") &&
    model.input.includes("video");
  return messages.map((message): Message => {
    if (message.role !== "user" || !Array.isArray(message.content)) {
      return message as Message;
    }
    const content = message.content;
    const result: ModelInputContent[] = [];
    for (const block of content) {
      if (supportsAudio && block.type === "audio") {
        const reason = invalidAudioReason(block);
        result.push(reason ? { type: "text", text: reason } : block);
        continue;
      }
      const supported =
        block.type === "text" ||
        (block.type === "image" && supportsImages) ||
        (block.type === "video" && supportsVideo);
      if (supported) {
        result.push(block);
        continue;
      }
      const text = omissions[block.type];
      const previous = result.at(-1);
      if (block.data.trim() && !(previous?.type === "text" && previous.text === text)) {
        result.push({ type: "text", text });
      }
    }
    return (
      Object.isFrozen(message) &&
      Object.isFrozen(content) &&
      result.length === content.length &&
      result.every((block, index) => block === content[index])
        ? message
        : Object.assign({}, message, { content: result })
    ) as Extract<Message, { role: "user" }>;
  });
}
