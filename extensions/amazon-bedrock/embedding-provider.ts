import type { AwsCredentialIdentityProvider } from "@smithy/types";
import {
  resolveBedrockEmbeddingSpec,
  stripInferenceProfilePrefix,
  buildBedrockEmbeddingBody,
  readBedrockSingleEmbedding,
  readCohereEmbeddingBatch,
  buildCohereEmbeddingBody,
  type BedrockEmbeddingFamily,
} from "openclaw/plugin-sdk/embedding-native-runtime";
import {
  debugEmbeddingsLog,
  normalizeEmbeddingModelWithPrefixes,
  sanitizeAndNormalizeEmbedding,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderCreateOptions,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { bedrockCredentialDefaultProvider } from "./aws-credential-refresh.js";

type BedrockEmbeddingClient = {
  region: string;
  model: string;
  dimensions?: number;
  endpoint?: string;
  useFipsEndpoint?: true;
  useDualstackEndpoint?: true;
};

export const DEFAULT_BEDROCK_EMBEDDING_MODEL = "amazon.titan-embed-text-v2:0";

function inferFamily(modelId: string): BedrockEmbeddingFamily {
  const id = normalizeLowercaseStringOrEmpty(stripInferenceProfilePrefix(modelId));
  if (id.startsWith("amazon.titan-embed-text-v2")) {
    return "titan-v2";
  }
  if (id.startsWith("amazon.titan-embed")) {
    return "titan-v1";
  }
  if (id.startsWith("amazon.nova")) {
    return "nova";
  }
  if (id.startsWith("cohere.embed-v4")) {
    return "cohere-v4";
  }
  if (id.startsWith("cohere.embed")) {
    return "cohere-v3";
  }
  if (id.startsWith("twelvelabs.")) {
    return "marengo-3";
  }
  return "titan-v1"; // safest default — simplest request format
}

type AwsSdk = typeof import("@aws-sdk/client-bedrock-runtime");
type AwsCredentialProvider = typeof import("@aws-sdk/credential-provider-node").defaultProvider;
type AwsCredentialProviderLoader = () => Promise<AwsCredentialProvider | null>;

let credentialProviderPromise: Promise<AwsCredentialProvider | null> | null = null;

function loadDefaultCredentialProvider(): Promise<AwsCredentialProvider | null> {
  return (credentialProviderPromise ??= import("@aws-sdk/credential-provider-node")
    .then(({ defaultProvider }) => defaultProvider)
    .catch(() => null));
}

const REGION_RE = /bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\./;

function regionFromUrl(url: string | undefined): string | undefined {
  return url?.trim() ? REGION_RE.exec(url)?.[1] : undefined;
}

export async function createBedrockEmbeddingProvider(
  options: MemoryEmbeddingProviderCreateOptions,
): Promise<{ provider: MemoryEmbeddingProvider; client: BedrockEmbeddingClient }> {
  const { BedrockRuntimeClient, InvokeModelCommand } =
    await import("@aws-sdk/client-bedrock-runtime").catch(() => {
      throw new Error(
        "No API key found for provider bedrock: @aws-sdk/client-bedrock-runtime is not installed. " +
          "Install it with: npm install @aws-sdk/client-bedrock-runtime",
      );
    });
  const client = resolveBedrockEmbeddingClient(options, BedrockRuntimeClient);
  const spec = resolveBedrockEmbeddingSpec(client.model);
  const family = spec?.family ?? inferFamily(client.model);

  debugEmbeddingsLog("memory embeddings: bedrock client", {
    region: client.region,
    model: client.model,
    dimensions: client.dimensions,
    family,
  });

  let credentialProvider: AwsCredentialIdentityProvider | undefined;
  const credentialDefaultProvider: typeof bedrockCredentialDefaultProvider = (init) => {
    const shared = (credentialProvider ??= bedrockCredentialDefaultProvider(init));
    // SDK force-refresh calls share an in-flight resolution, but reread rotated
    // profiles on the next request even when the previous role is not expired.
    return (credentialOptions) => shared({ ...credentialOptions, forceRefresh: true });
  };

  const invoke = async (body: string, signal?: AbortSignal): Promise<Uint8Array | undefined> => {
    const sdk = new BedrockRuntimeClient({
      credentialDefaultProvider,
      region: client.region,
      endpoint: client.endpoint,
      useFipsEndpoint: client.useFipsEndpoint,
      useDualstackEndpoint: client.useDualstackEndpoint,
    });
    try {
      const res = await sdk.send(
        new InvokeModelCommand({
          modelId: client.model,
          body,
          contentType: "application/json",
          accept: "application/json",
        }),
        signal ? { abortSignal: signal } : undefined,
      );
      return res.body;
    } finally {
      sdk.destroy();
    }
  };

  const isCohere = family === "cohere-v3" || family === "cohere-v4";

  const embedSingle = async (text: string, signal?: AbortSignal): Promise<number[]> => {
    const raw = await invoke(buildBedrockEmbeddingBody(family, text, client.dimensions), signal);
    return sanitizeAndNormalizeEmbedding(readBedrockSingleEmbedding(family, raw));
  };

  const embedCohere = async (
    texts: string[],
    inputType: "search_query" | "search_document",
    signal?: AbortSignal,
  ): Promise<number[][]> => {
    if (family !== "cohere-v3" && family !== "cohere-v4") {
      throw new Error("Expected a Cohere embedding family");
    }
    const body = buildCohereEmbeddingBody(family, texts, inputType, client.dimensions);
    const raw = await invoke(JSON.stringify(body), signal);
    return readCohereEmbeddingBatch(family, raw);
  };

  const embedQuery = async (text: string, signal?: AbortSignal): Promise<number[]> => {
    if (!text.trim()) {
      return [];
    }
    if (isCohere) {
      return (await embedCohere([text], "search_query", signal))[0] ?? [];
    }
    return embedSingle(text, signal);
  };

  const embedBatch = async (
    inputs: Array<string | { text: string }>,
    optionsLocal?: { signal?: AbortSignal; inputType?: string },
  ): Promise<number[][]> => {
    const texts = inputs.map((input) => (typeof input === "string" ? input : input.text));
    if (texts.length === 0) {
      return [];
    }
    if (optionsLocal?.inputType === "query") {
      return await Promise.all(texts.map((text) => embedQuery(text, optionsLocal.signal)));
    }
    if (isCohere) {
      return embedCohere(texts, "search_document", optionsLocal?.signal);
    }
    return Promise.all(
      texts.map((t) => (t.trim() ? embedSingle(t, optionsLocal?.signal) : Promise.resolve([]))),
    );
  };

  return {
    provider: {
      id: "bedrock",
      model: client.model,
      maxInputTokens: spec?.maxTokens,
      embed: async (input, optionsValue) => {
        const text = typeof input === "string" ? input : input.text;
        if (optionsValue?.inputType === "query") {
          return await embedQuery(text, optionsValue.signal);
        }
        return (await embedBatch([text], { ...optionsValue, inputType: "document" }))[0] ?? [];
      },
      embedBatch,
    },
    client,
  };
}

function resolveBedrockEmbeddingClient(
  options: MemoryEmbeddingProviderCreateOptions,
  BedrockRuntimeClient: AwsSdk["BedrockRuntimeClient"],
): BedrockEmbeddingClient {
  const model = normalizeEmbeddingModelWithPrefixes({
    model: options.model,
    defaultModel: DEFAULT_BEDROCK_EMBEDDING_MODEL,
    prefixes: ["bedrock/", "amazon-bedrock/", "aws/"],
  });
  const spec = resolveBedrockEmbeddingSpec(model);
  const providerConfig = options.config.models?.providers?.["amazon-bedrock"];
  let endpoint =
    normalizeOptionalString(options.remote?.baseUrl) ??
    normalizeOptionalString(providerConfig?.baseUrl);
  let useFipsEndpoint: true | undefined;
  let useDualstackEndpoint: true | undefined;

  const region =
    regionFromUrl(options.remote?.baseUrl) ??
    regionFromUrl(providerConfig?.baseUrl) ??
    normalizeOptionalString(process.env.AWS_REGION) ??
    normalizeOptionalString(process.env.AWS_DEFAULT_REGION) ??
    "us-east-1";

  if (endpoint) {
    const sdk = new BedrockRuntimeClient({ region });
    try {
      const normalizedEndpoint = new URL(endpoint).href;
      for (const fips of [false, true]) {
        for (const dualstack of [false, true]) {
          const endpointModes = { Region: region, UseFIPS: fips, UseDualStack: dualstack };
          try {
            if (sdk.config.endpointProvider(endpointModes).url.href !== normalizedEndpoint) {
              continue;
            }
          } catch {
            // Unsupported hypothetical modes must not reject a valid custom endpoint.
            continue;
          }
          // SDK-owned endpoints must retain their security modes and environment overrides.
          endpoint = undefined;
          useFipsEndpoint = fips || undefined;
          useDualstackEndpoint = dualstack || undefined;
          break;
        }
        if (!endpoint) {
          break;
        }
      }
    } finally {
      sdk.destroy();
    }
  }

  let dimensions: number | undefined;
  if (options.dimensions != null) {
    // Direct endpoints historically accept two extra Cohere v4 widths.
    const validDims =
      spec?.family === "cohere-v4" && spec.validDims
        ? [...spec.validDims, 384, 768].toSorted((a, b) => a - b)
        : spec?.validDims;
    if (validDims && !validDims.includes(options.dimensions)) {
      throw new Error(
        `Invalid dimensions ${options.dimensions} for ${model}. Valid values: ${validDims.join(", ")}`,
      );
    }
    dimensions = options.dimensions;
  } else {
    dimensions = spec?.dims;
  }

  return {
    region,
    model,
    dimensions,
    ...(endpoint ? { endpoint } : {}),
    ...(useFipsEndpoint ? { useFipsEndpoint } : {}),
    ...(useDualstackEndpoint ? { useDualstackEndpoint } : {}),
  };
}

export async function hasAwsCredentials(
  env: NodeJS.ProcessEnv = process.env,
  loadCredentialProvider: AwsCredentialProviderLoader = loadDefaultCredentialProvider,
): Promise<boolean> {
  if (env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim()) {
    return true;
  }
  if (env.AWS_BEARER_TOKEN_BEDROCK?.trim()) {
    return true;
  }
  if (loadCredentialProvider === loadDefaultCredentialProvider) {
    try {
      const init = {
        timeout: 1000,
        maxRetries: 0,
        ...(env.AWS_PROFILE?.trim() ? { profile: env.AWS_PROFILE.trim() } : {}),
        ...(env.AWS_SHARED_CREDENTIALS_FILE?.trim()
          ? { filepath: env.AWS_SHARED_CREDENTIALS_FILE.trim() }
          : {}),
        ...(env.AWS_CONFIG_FILE?.trim() ? { configFilepath: env.AWS_CONFIG_FILE.trim() } : {}),
      };
      const credentials = await bedrockCredentialDefaultProvider(init)();
      return (
        typeof credentials.accessKeyId === "string" && credentials.accessKeyId.trim().length > 0
      );
    } catch {
      return false;
    }
  }
  const defaultProvider = await loadCredentialProvider();
  if (!defaultProvider) {
    return false;
  }
  try {
    const credentials = await defaultProvider({
      ignoreCache: true,
      timeout: 1000,
      maxRetries: 0,
    })();
    return typeof credentials.accessKeyId === "string" && credentials.accessKeyId.trim().length > 0;
  } catch {
    return false;
  }
}
