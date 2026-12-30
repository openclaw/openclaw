import { observeAsyncIterator } from "@openclaw/llm-core";
import { assertProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import { getModelTransportContext } from "./model-transport-context.js";
import { createProviderRateLimitRequest } from "./provider-rate-limit.js";
import type {
  AssistantMessage,
  AssistantMessageEventStreamLike,
  Model,
  SimpleStreamOptions,
} from "./types.js";

export async function admitProviderRateLimitStream(
  model: Model,
  options: SimpleStreamOptions | undefined,
  start: (
    options: SimpleStreamOptions,
  ) => AssistantMessageEventStreamLike | Promise<AssistantMessageEventStreamLike>,
  assertCurrent?: () => void,
): Promise<AssistantMessageEventStreamLike> {
  const request = createProviderRateLimitRequest(model, options ?? {});
  const context = getModelTransportContext();
  await request.wait(context?.onRateLimitWait, context?.priority);
  assertCurrent?.();
  assertProviderAuthAuthority(model);
  options?.signal?.throwIfAborted();
  const stream = await request.runWithSendLimit(start);
  if (!request.observe) {
    return stream;
  }
  let observer: typeof request.observe | undefined = request.observe;
  const observe = (message: AssistantMessage) => {
    const pending = observer;
    observer = undefined;
    pending?.(message);
  };
  const iterate = stream[Symbol.asyncIterator].bind(stream);
  const result = stream.result.bind(stream);
  stream[Symbol.asyncIterator] = () =>
    observeAsyncIterator({
      iterator: iterate,
      onEvent(event) {
        if (event.type === "error") {
          observe(event.error);
        } else if (event.type === "done") {
          observe(event.message);
        }
      },
    });
  stream.result = async () => {
    try {
      const message = await result();
      observe(message);
      return message;
    } finally {
      observer = undefined;
    }
  };
  return stream;
}
