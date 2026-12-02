import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { ModelRequestHeaders } from "openclaw/plugin-sdk/llm";
import type {
  ProviderResolveTransportTurnStateContext,
  ProviderRuntimeModel,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import {
  createPayloadPatchStreamWrapper,
  mapAssistantMessageStream,
  stripReasoningReplayPayload,
  transformProviderStreamMessages,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { containsAsciiControlCharacter } from "openclaw/plugin-sdk/string-normalization-runtime";
import { OPEN_CODE_TRANSPORTS } from "./opencode-offer.js";
import { CLAWROUTER_ROUTE_METADATA_KEY } from "./provider-policy-api.js";

export { selectOpenCodeProxyOffer } from "./opencode-offer.js";

const NATIVE_SESSION = "x-opencode-session";
const ROUTER_SESSION = "x-clawrouter-session-id";
const SESSION_HEADERS = new Set([
  NATIVE_SESSION,
  ROUTER_SESSION,
  "x-claude-code-session-id",
  "session-id",
]);

function selectedOpenCode(model: ProviderRuntimeModel, sourceApi = model.api) {
  if (model.provider !== "clawrouter") {
    return undefined;
  }
  const provider = model.id.startsWith("opencode/")
    ? "opencode"
    : model.id.startsWith("opencode-go/")
      ? "opencode-go"
      : undefined;
  if (!provider) {
    return undefined;
  }
  const route = asOptionalRecord(model.params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  const selected = asOptionalRecord(route?.openCode);
  const transport = OPEN_CODE_TRANSPORTS.find((entry) => entry.api === sourceApi);
  if (
    !transport ||
    model.id.length === provider.length + 1 ||
    !route ||
    route.api !== sourceApi ||
    route.baseUrl !== model.baseUrl ||
    !selected ||
    selected.api !== sourceApi ||
    selected.baseUrl !== model.baseUrl ||
    selected.providerId !== provider ||
    selected.modelId !== model.id ||
    typeof selected.upstream !== "string" ||
    !selected.upstream ||
    selected.url !== model.baseUrl + transport.suffix ||
    (selected.routeKind !== "native" && selected.routeKind !== "unified") ||
    (selected.routeKind === "native"
      ? route.upstreamModel !== selected.upstream
      : route.upstreamModel !== undefined ||
        selected.upstream !== model.id.slice(provider.length + 1))
  ) {
    throw new Error(
      "ClawRouter OpenCode session binding requires a qualified Chat, Responses or Messages route",
    );
  }
  return { providerId: provider, upstream: selected.upstream };
}

// Resolve from catalog authority before dispatch strips metadata or rewrites IDs.
function resolveOpenCodeProxyStreamFamily(
  selected: ReturnType<typeof selectedOpenCode>,
  sourceApi: ProviderRuntimeModel["api"],
) {
  if (selected?.providerId === "opencode" && sourceApi === "openai-responses") {
    return "opencode-responses";
  }
  if (
    selected?.providerId === "opencode-go" &&
    sourceApi === "openai-completions" &&
    selected.upstream === "deepseek-v4-pro"
  ) {
    return "deepseek-v4-pro-thinking";
  }
  if (
    selected?.providerId === "opencode-go" &&
    sourceApi === "openai-completions" &&
    (selected.upstream === "deepseek-v4-flash" || selected.upstream === "deepseek-v4.1-flash")
  ) {
    return "deepseek-v4-flash-thinking";
  }
  return undefined;
}

export function wrapOpenCodeProxyStream(
  ctx: ProviderWrapStreamFnContext,
  model: ProviderRuntimeModel,
  underlying: StreamFn,
): StreamFn {
  const selected = selectedOpenCode(model, ctx.sourceApi);
  const family = resolveOpenCodeProxyStreamFamily(selected, ctx.sourceApi ?? model.api);
  const familyStream = family
    ? (buildProviderStreamFamilyHooks(family).wrapStreamFn!({ ...ctx, streamFn: underlying }) ??
      underlying)
    : underlying;
  const decorated =
    selected?.providerId === "opencode-go" &&
    (ctx.sourceApi ?? model.api) === "openai-completions" &&
    (selected.upstream === "kimi-k2.5" ||
      selected.upstream === "kimi-k2.6" ||
      selected.upstream === "kimi-k2.7-code")
      ? createPayloadPatchStreamWrapper(familyStream, ({ payload }) =>
          stripReasoningReplayPayload(payload),
        )
      : familyStream;
  if (!selected) {
    return decorated;
  }
  return (dispatchModel, context, options) => {
    // Stored output uses the catalog identity. Only this exact admitted identity
    // projects to the wire model; foreign history stays subject to native sanitization.
    const requestContext =
      dispatchModel.id === model.id
        ? context
        : {
            ...context,
            messages: context.messages.map((message) =>
              message.role === "assistant" &&
              message.provider === model.provider &&
              message.api === dispatchModel.api &&
              message.model === model.id
                ? { ...message, model: dispatchModel.id }
                : message,
            ),
          };
    return decorated(dispatchModel, requestContext, options);
  };
}

export function restoreClawRouterResponseModel(
  response: ReturnType<StreamFn>,
  model: ProviderRuntimeModel,
): ReturnType<StreamFn> {
  // Upstream IDs belong on the wire; session state needs the resolvable catalog ID.
  // Keep responseModel intact so genuine upstream reroutes remain observable.
  return mapAssistantMessageStream(response, (output) =>
    transformProviderStreamMessages(
      output,
      (message) => {
        message.model = model.id;
      },
      { includeError: model.id.startsWith("opencode/") && model.api === "openai-responses" },
    ),
  );
}

function explicitSession(...carriers: Array<ModelRequestHeaders | undefined>) {
  const values = carriers.flatMap((headers) =>
    Object.entries(headers ?? {})
      .filter(([name]) => name.toLowerCase() === NATIVE_SESSION)
      .map(([, value]) => value),
  );
  if (values.length === 0) {
    return undefined;
  }
  if (values.some((value) => value !== values[0])) {
    throw new Error("Conflicting case-insensitive OpenCode session headers");
  }
  return { value: validateSession(values[0]) };
}

function validateSession(value: string | null | undefined): string {
  if (!value || value.length > 256 || !/^[A-Za-z0-9._~:/+@=-]+$/u.test(value)) {
    throw new Error(
      "OpenCode session identity must match the ClawRouter ASCII attribution format (1-256 characters)",
    );
  }
  return value;
}

function conversationSession(value: string): string {
  if (!value.trim() || containsAsciiControlCharacter(value)) {
    throw new Error("OpenCode conversation identity must not be empty or contain controls");
  }
  if (value.length <= 256 && /^[A-Za-z0-9._~:/+@=-]+$/u.test(value) && !value.startsWith("oc~")) {
    return value;
  }
  // Lossless UTF-16 hashing also keeps lone surrogates distinct. Reserve the
  // encoded namespace so an automatic literal cannot alias an encoded identity.
  return "oc~" + createHash("sha256").update(Buffer.from(value, "utf16le")).digest("hex");
}

function removeSessionHeaders(headers: ModelRequestHeaders) {
  for (const name of Object.keys(headers)) {
    if (SESSION_HEADERS.has(name.toLowerCase())) {
      delete headers[name];
    }
  }
}

/** Translate identity only; the Worker binds the original principal, provider and grant. */
export function bridgeOpenCodeProxySession(params: {
  model: ProviderRuntimeModel;
  sourceApi?: string;
  headers: ModelRequestHeaders;
  options: Parameters<StreamFn>[2];
}): Parameters<StreamFn>[2] {
  const { model, headers, options } = params;
  if (!selectedOpenCode(model, params.sourceApi)) {
    return options;
  }
  const explicit = explicitSession(options?.headers, model.headers);
  const session =
    explicit?.value ??
    (options?.sessionId === undefined ? undefined : conversationSession(options.sessionId));
  for (const carrier of [model.headers, options?.headers]) {
    for (const [name, value] of Object.entries(carrier ?? {})) {
      if (
        SESSION_HEADERS.has(name.toLowerCase()) &&
        name.toLowerCase() !== NATIVE_SESSION &&
        value !== session
      ) {
        throw new Error("Conflicting OpenCode and ClawRouter session headers");
      }
    }
  }
  const callerHeaders = { ...options?.headers };
  // Remove native/static/legacy overrides from both SDK carriers. Absence stays absent,
  // allowing the Worker to isolate standalone ingress requests with its own nonce.
  removeSessionHeaders(headers);
  removeSessionHeaders(callerHeaders);
  if (session !== undefined) {
    headers[ROUTER_SESSION] = session;
  }
  return { ...options, headers: callerHeaders };
}

export function resolveOpenCodeProxyTurnState(ctx: ProviderResolveTransportTurnStateContext) {
  if (!ctx.model || ctx.transport !== "stream") {
    return undefined;
  }
  const selected = selectedOpenCode(ctx.model);
  if (!selected || explicitSession(ctx.model.headers)) {
    return undefined;
  }
  const identity =
    ctx.sessionId ?? (selected.providerId === "opencode-go" ? ctx.turnId : undefined);
  if (identity === undefined) {
    return undefined;
  }
  // Reuse the native Go hook's host-provided turn fallback. The stream bridge consumes
  // this internal header and removes it before the actual SDK request.
  return { headers: { [NATIVE_SESSION]: conversationSession(identity) } };
}
