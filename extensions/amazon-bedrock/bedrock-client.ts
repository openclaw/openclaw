import { Readable } from "node:stream";
import {
  BedrockRuntimeClient,
  type BedrockRuntimeClientConfig,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { HttpRequest } from "@smithy/types";
import { createHttpProxyAgentsForTarget, type Model } from "openclaw/plugin-sdk/llm";
import type { ConverseProxyTransportFactory } from "openclaw/plugin-sdk/provider-stream-family";
import { providerRequestObservation } from "openclaw/plugin-sdk/provider-stream-shared";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveBedrockRuntimeAuth } from "./aws-credential-refresh.js";
import type { BedrockOptions } from "./bedrock-options.js";

export async function createBedrockStreamClient(
  model: Model<"bedrock-converse-stream">,
  options: BedrockOptions,
  transport?: ConverseProxyTransportFactory,
): Promise<BedrockRuntimeClient> {
  let config: BedrockRuntimeClientConfig;
  if (transport) {
    const proxy = await transport(model, options);
    options.signal?.throwIfAborted();
    if (!proxy.apiKey.trim()) {
      throw new Error("Converse proxy requires its selected credential");
    }
    config = {
      endpoint: proxy.endpoint,
      region: "us-east-1",
      token: { token: proxy.apiKey },
      authSchemePreference: ["httpBearerAuth"],
      credentialDefaultProvider: () => async () => {
        throw new Error("AWS credentials are unavailable to a Converse proxy transport");
      },
      requestHandler: {
        async handle(request: HttpRequest) {
          const result = await proxy.send(
            {
              method: request.method,
              path: request.path,
              query: request.query ?? {},
              headers: request.headers,
              body: request.body,
            },
            options.signal,
          );
          const observation = providerRequestObservation.get(options);
          if (observation) {
            observation.snapshot = { kind: "buffered", timestamp: Date.now() };
          }
          return { response: { ...result, body: Readable.from([result.body]) } };
        },
      },
    };
  } else {
    config = {
      profile: options.profile,
      ...resolveBedrockRuntimeAuth(options.bearerToken, options.signal),
    };
    const configuredRegion = getConfiguredBedrockRegion(options);
    const requestRegion = options.region || getBedrockModelArnRegion(model.id) || configuredRegion;
    const hasConfiguredProfile = hasConfiguredBedrockProfile(options);
    const endpointRegion = getStandardBedrockEndpointRegion(model.baseUrl);
    const useExplicitEndpoint = !endpointRegion || (!requestRegion && !hasConfiguredProfile);

    if (useExplicitEndpoint) {
      config.endpoint = model.baseUrl;
      providerRequestObservation.get(options)?.onEndpoint?.(model.baseUrl);
    }

    if (requestRegion) {
      config.region = requestRegion;
    } else if (endpointRegion && useExplicitEndpoint) {
      config.region = endpointRegion;
    } else if (!hasConfiguredProfile) {
      config.region = "us-east-1";
    }

    const proxyAgents = createHttpProxyAgentsForTarget(model.baseUrl);
    if (proxyAgents) {
      config.requestHandler = new NodeHttpHandler(proxyAgents);
    } else if (process.env.AWS_BEDROCK_FORCE_HTTP1 === "1") {
      config.requestHandler = new NodeHttpHandler();
    }
  }
  const client = new BedrockRuntimeClient({ ...config, maxAttempts: 1 });
  const observation = transport ? undefined : providerRequestObservation.get(options);
  if (observation?.onDispatch) {
    const handler = client.config.requestHandler;
    const handle = handler.handle.bind(handler);
    handler.handle = (request: HttpRequest, settings) => {
      try {
        return handle(request, settings);
      } finally {
        const port = request.port === undefined ? "" : ":" + request.port;
        const origin = URL.parse(request.protocol + "//" + request.hostname + port)?.origin;
        if (origin) {
          try {
            void Promise.resolve(observation.onDispatch?.(origin)).catch(() => undefined);
          } catch {}
        }
      }
    };
  }
  return client;
}

function getBedrockModelArnRegion(modelId: string): string | undefined {
  return /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/.exec(modelId)?.[1];
}

export function getConfiguredBedrockRegion(options: BedrockOptions): string | undefined {
  if (typeof process === "undefined") {
    return options.region;
  }

  return (
    options.region ||
    normalizeOptionalString(process.env.AWS_REGION) ||
    normalizeOptionalString(process.env.AWS_DEFAULT_REGION)
  );
}

function hasConfiguredBedrockProfile(options: BedrockOptions): boolean {
  if (options.profile) {
    return true;
  }
  if (typeof process === "undefined") {
    return false;
  }

  return Boolean(process.env.AWS_PROFILE);
}

function getStandardBedrockEndpointRegion(baseUrl: string | undefined): string | undefined {
  const hostname = baseUrl ? URL.parse(baseUrl)?.hostname : undefined;
  return hostname
    ?.toLowerCase()
    .match(/^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/)?.[1];
}
