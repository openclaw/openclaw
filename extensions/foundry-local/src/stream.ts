import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import { FOUNDRY_LOCAL_PROVIDER_ID } from "./defaults.js";
import type { FoundryWorkerClient } from "./worker-client.js";

type Ensure = Pick<FoundryWorkerClient, "ensure">;

/**
 * Loads the selected cached model in the plugin worker, then uses the shared OpenAI transport
 * against that worker's loopback endpoint. Requests never leave the Gateway host.
 */
export function createFoundryLocalStream(
  client: Ensure,
  underlying: StreamFn = streamSimple,
): StreamFn {
  return async (model, context, options) => {
    if (model.provider !== FOUNDRY_LOCAL_PROVIDER_ID) {
      throw new Error(`Foundry Local cannot serve provider ${model.provider}.`);
    }
    if (context.tools?.length) {
      throw new Error(
        "Foundry Local models are text-only in OpenClaw: tool calling is not supported. Select a different model for tool-using work.",
      );
    }
    const { baseUrl, release } = await client.ensure(model.id, options?.signal);
    try {
      const stream = await underlying({ ...model, baseUrl: `${baseUrl}/v1` }, context, options);
      // Keep the model loaded until generation settles. Foundry Local cannot confirm that an
      // aborted or failed HTTP generation stopped server-side, so those recycle the worker.
      stream.result().then(
        (message) =>
          release(
            message.stopReason === "stop" || message.stopReason === "length"
              ? "complete"
              : "abandoned",
          ),
        () => release("abandoned"),
      );
      return stream;
    } catch (error) {
      // No request reached the worker's endpoint.
      release("complete");
      throw error;
    }
  };
}
