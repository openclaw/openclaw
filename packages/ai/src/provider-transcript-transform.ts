import type {
  Api,
  AssistantHistoryMessage,
  ModelInputContent,
  ProviderMessage,
  ProviderModel,
} from "./provider-types.js";
import { transformMessages } from "./transcript-transform.js";
import type { Message, Model as CanonicalModel } from "./types.js";

const IMAGE_OMISSION = "(image omitted: model does not support images)";
const VIDEO_OMISSION = "(video omitted: provider does not support video input)";
const AUDIO_OMISSION = "(audio omitted: provider does not support native voice clips)";

export function transformProviderMessages<TApi extends Api>(
  messages: ProviderMessage[],
  model: ProviderModel<TApi>,
  normalizeToolCallId?: (
    id: string,
    model: CanonicalModel<TApi>,
    source: AssistantHistoryMessage,
  ) => string,
): Message[] {
  const target: CanonicalModel<TApi> = {
    ...model,
    input: model.input.filter((type) => type === "text" || type === "image"),
  };
  return transformMessages(
    messages.map((message): Message => {
      if (message.role !== "user" || !Array.isArray(message.content)) {
        return message as Message;
      }
      const content = message.content;
      const supportsImages = model.input.includes("image");
      const supportsVideo =
        (model.api === "openai-completions" || model.api === "google-interactions") &&
        model.input.includes("video");
      const result: ModelInputContent[] = [];
      for (const block of content) {
        const supported =
          block.type === "text" ||
          (block.type === "image" && supportsImages) ||
          (block.type === "video" && supportsVideo) ||
          (block.type === "audio" &&
            model.api === "google-interactions" &&
            model.input.includes("audio"));
        if (supported) {
          result.push(block);
          continue;
        }
        const text =
          block.type === "video"
            ? VIDEO_OMISSION
            : block.type === "audio"
              ? AUDIO_OMISSION
              : IMAGE_OMISSION;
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
    }),
    target,
    normalizeToolCallId,
  );
}
