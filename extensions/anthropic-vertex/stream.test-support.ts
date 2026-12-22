import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { vi } from "vitest";
import type { AnthropicVertexStreamDeps } from "./stream-runtime.js";

export function createStreamDeps() {
  const streamAnthropicMock = vi.fn(
    (..._args: Parameters<AnthropicVertexStreamDeps["streamAnthropic"]>) =>
      createAssistantMessageEventStream(),
  );
  const anthropicVertexCtorMock = vi.fn();
  const MockAnthropicVertex = function MockAnthropicVertex(options: unknown) {
    anthropicVertexCtorMock(options);
  } as unknown as AnthropicVertexStreamDeps["AnthropicVertex"];
  const googleAuthCtorMock = vi.fn();
  const googleAuthClient = {} as InstanceType<AnthropicVertexStreamDeps["GoogleAuth"]>;
  const MockGoogleAuth = function MockGoogleAuth(options: unknown) {
    googleAuthCtorMock(options);
    return googleAuthClient;
  } as unknown as AnthropicVertexStreamDeps["GoogleAuth"];

  // Core calls createClient per request; tests build it the same way to inspect SDK options.
  const buildLastClient = (clientOptions: Record<string, unknown> = { maxRetries: 0 }) => {
    const options = streamAnthropicMock.mock.calls.at(-1)?.[2] as
      | { createClient?: (options: Record<string, unknown>) => unknown }
      | undefined;
    if (!options?.createClient) {
      throw new Error("Expected the Vertex stream to pass createClient");
    }
    return options.createClient(clientOptions);
  };

  return {
    buildLastClient,
    deps: {
      AnthropicVertex: MockAnthropicVertex,
      GoogleAuth: MockGoogleAuth,
      streamAnthropic: streamAnthropicMock,
    },
    streamAnthropicMock,
    anthropicVertexCtorMock,
    googleAuthCtorMock,
    googleAuthClient,
  };
}
