import {
  PROVIDER_CONTEXT_HANDOFF,
  type ProviderContext,
  type ProviderStreamOptions,
} from "@openclaw/ai/provider-types";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../../media/media-facts.js";
import { isReadAudioBlock } from "../../read-audio.js";
import type { AgentMessage } from "../../runtime/index.js";

type MessageTransform = (
  messages: AgentMessage[],
  model: Parameters<StreamFn>[0],
) => AgentMessage[];
type ProviderContextMaterializer = (input: {
  context: Parameters<StreamFn>[1];
  signal?: AbortSignal;
}) => Promise<ProviderContext>;

export function wrapStreamFnWithMessageTransform(
  streamFn: StreamFn,
  transform: MessageTransform,
  materializeProviderContext?: ProviderContextMaterializer,
): StreamFn {
  return (model, context, options) => {
    const messages = context.messages;
    const nextMessages = transform(messages, model);
    const nextContext =
      nextMessages !== messages
        ? {
            ...context,
            messages: nextMessages as typeof context.messages,
          }
        : context;
    if (!materializeProviderContext) {
      return streamFn(model, nextContext, options);
    }
    let providerContext: Promise<ProviderContext> | undefined;
    const handoff = async (): Promise<ProviderContext> => {
      options?.signal?.throwIfAborted();
      return (providerContext ??= materializeProviderContext({
        context: nextContext,
        signal: options?.signal,
      }));
    };
    handoff.hasAudio = () =>
      nextContext.messages.some((message) =>
        message.role === "toolResult"
          ? Array.isArray(message.content) &&
            message.content.some((block) => block?.type === "text" && isReadAudioBlock(block))
          : message.role === "user" &&
            (readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message))?.some(
              (fact) => fact.nativeAudio === true,
            ),
      );
    // Previously returned frames must still be filtered after the tool is removed.
    handoff.required =
      nextContext.tools?.some((tool) => tool.name === "video_view") ||
      nextContext.messages.some(
        (message) => message.role === "toolResult" && message.toolName === "video_view",
      );
    return streamFn(model, nextContext, {
      ...options,
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
    } as ProviderStreamOptions & NonNullable<Parameters<StreamFn>[2]>);
  };
}
