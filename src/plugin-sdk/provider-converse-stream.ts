import type { StreamFn } from "./agent-core.js";
import type { Model, SimpleStreamOptions } from "./llm.js";

export type SerializedConverseRequest = {
  method: string;
  path: string;
  query: Record<string, string | string[] | null>;
  headers: Record<string, string>;
  body: unknown;
};

export type ConverseProxyTransport = {
  endpoint: string;
  apiKey: string;
  send(
    request: SerializedConverseRequest,
    signal?: AbortSignal,
  ): Promise<{
    statusCode: number;
    headers: Record<string, string>;
    body: Uint8Array;
  }>;
};

export type ConverseProxyTransportFactory = (
  model: Model<"bedrock-converse-stream">,
  options: SimpleStreamOptions,
) => Promise<ConverseProxyTransport>;

export function createConverseStreamFn(transport: ConverseProxyTransportFactory): StreamFn {
  return async (model, context, options) => {
    const { loadBundledPluginPublicSurfaceModuleSync } = await import("./facade-runtime.js");
    const runtime = loadBundledPluginPublicSurfaceModuleSync<{
      createConverseStreamFn(transport: ConverseProxyTransportFactory): StreamFn;
    }>({ dirName: "amazon-bedrock", artifactBasename: "runtime-api" });
    return runtime.createConverseStreamFn(transport)(model, context, options);
  };
}
