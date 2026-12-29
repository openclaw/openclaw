import type { StreamFn } from "@openclaw/llm-core";

export function mapAssistantMessageStream(
  stream: ReturnType<StreamFn>,
  wrap: (resolved: Awaited<ReturnType<StreamFn>>) => Awaited<ReturnType<StreamFn>>,
): ReturnType<StreamFn> {
  return stream && typeof stream === "object" && "then" in stream
    ? Promise.resolve(stream).then(wrap)
    : wrap(stream);
}
