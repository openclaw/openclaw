import {
  sniffImageMimeType,
  type ImageGenerationRequest,
} from "openclaw/plugin-sdk/image-generation";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { postJsonRequest, readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchWithRuntimeDispatcher } from "openclaw/plugin-sdk/runtime-fetch";
import { mergeSsrFPolicies } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  fetchClawRouterCapabilityOffers,
  resolveClawRouterCapabilityHttpContext,
} from "./capability-offers.js";

type ClawRouterCapabilityHttpContext = ReturnType<typeof resolveClawRouterCapabilityHttpContext>;

export const CLAWROUTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const REJECTED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "cookie",
  "content-type",
  "content-length",
]);

export function assertClawRouterInputImages(
  images: ImageGenerationRequest["inputImages"],
  maxBytes: number,
  errorMessage: string,
  requireNonEmpty = true,
) {
  for (const image of images ?? []) {
    if (
      !CLAWROUTER_IMAGE_MIMES.has(image.mimeType) ||
      (requireNonEmpty && !image.buffer.byteLength) ||
      image.buffer.byteLength > maxBytes ||
      sniffImageMimeType(image.buffer, "").mimeType !== image.mimeType
    ) {
      throw new Error(errorMessage);
    }
  }
}

export function assertClawRouterProviderDefaultAuth(
  cfg: ImageGenerationRequest["cfg"],
  label: string,
  extraHeader?: string,
) {
  const configured = cfg.models?.providers?.clawrouter;
  if (configured?.request?.auth && configured.request.auth.mode !== "provider-default") {
    throw new Error(`${label} require provider-default authentication`);
  }
  const names = [
    ...Object.keys(configured?.headers ?? {}),
    ...Object.keys(configured?.request?.headers ?? {}),
  ];
  if (names.some((n) => REJECTED_HEADERS.has(n.toLowerCase()) || n.toLowerCase() === extraHeader)) {
    throw new Error(`${label} reject credential or payload header overrides`);
  }
}

export function assertJsonByteLimit(body: unknown, limitBytes: number, errorMessage: string) {
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > limitBytes) {
    throw new Error(errorMessage);
  }
}

export async function resolveClawRouterImageApiKey(
  req: ImageGenerationRequest,
  missingError: string,
  requireApiKeyMode = false,
): Promise<string> {
  const auth = await resolveApiKeyForProvider({
    provider: "clawrouter",
    cfg: req.cfg,
    agentDir: req.agentDir,
    store: req.authStore,
    modelId: req.model,
    capability: "image",
    signal: req.signal,
  });
  if (!auth.apiKey || (requireApiKeyMode && auth.mode !== "api-key")) {
    throw new Error(missingError);
  }
  return auth.apiKey;
}

export async function resolveClawRouterImageOffers(
  req: ImageGenerationRequest,
  remaining: () => number,
  missingKeyError: string,
) {
  const apiKey = await resolveClawRouterImageApiKey(req, missingKeyError, true);
  const context = resolveClawRouterCapabilityHttpContext(req.cfg, apiKey, "image");
  const offers = await fetchClawRouterCapabilityOffers({
    context,
    timeoutMs: remaining,
    signal: req.signal,
    ssrfPolicy: req.ssrfPolicy,
    requireFreshProxyCatalog: true,
  });
  return { context, offers };
}

export async function postClawRouterImageJson<T>(
  req: ImageGenerationRequest,
  context: Pick<
    ClawRouterCapabilityHttpContext,
    "headers" | "allowPrivateNetwork" | "ssrfPolicy" | "dispatcherPolicy"
  >,
  url: string,
  body: unknown,
  timeoutMs: () => number,
  handleResponse: (response: Response) => Promise<T>,
  fetchFn: typeof fetch = (input, init) =>
    fetchWithRuntimeDispatcher(input, { ...init, redirect: "error" }),
): Promise<T> {
  const headers = new Headers(context.headers);
  headers.set("content-type", "application/json");
  const { response, release } = await postJsonRequest({
    url,
    headers,
    body,
    timeoutMs: timeoutMs(),
    signal: req.signal,
    fetchFn,
    allowPrivateNetwork: context.allowPrivateNetwork,
    ssrfPolicy: mergeSsrFPolicies(req.ssrfPolicy, context.ssrfPolicy),
    dispatcherPolicy: context.dispatcherPolicy,
  });
  try {
    return await handleResponse(response);
  } finally {
    void response.body?.cancel().catch(() => undefined);
    await release();
  }
}

export async function readStrictJson(
  response: Response,
  errorLabel: string,
  scope: string,
  maxBytes: number,
  timeoutMs: () => number,
): Promise<unknown> {
  if (response.status !== 200) {
    throw new Error(`${errorLabel} (HTTP ${response.status})`);
  }
  return readProviderJsonResponse(response, scope, { maxBytes, timeoutMs });
}
