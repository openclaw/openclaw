import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import type { ProviderPlugin, ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import {
  mapAssistantMessageStream,
  transformProviderStreamMessages,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import {
  asOptionalObjectRecord,
  safeParseJsonRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { applyNvidiaConnectionConfig, NVIDIA_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import {
  buildLiveNvidiaProvider,
  buildNvidiaProvider,
  NVIDIA_DEFAULT_MODEL_ID,
  NVIDIA_ULTRA_DEFAULT_PARAMS,
} from "./provider-catalog.js";

const PROVIDER_ID = "nvidia";
const DEGRADED_FUNCTION_ERROR_CODE = "OPENCLAW_NVIDIA_DEGRADED_FUNCTION";

function normalizeNvidiaFailure(message: AssistantMessage): void {
  if (message.stopReason !== "error" || message.provider !== PROVIDER_ID) {
    return;
  }
  const eligible =
    (message.errorCode === undefined ||
      message.errorCode === "400" ||
      message.errorCode === DEGRADED_FUNCTION_ERROR_CODE) &&
    message.errorType?.trim().toLowerCase() !== "invalid_request_error";
  const body = eligible
    ? message.errorMessage?.match(
        /^400(?::\s*|\s+)(\{[\s\S]*\})(?:; Retry-After: \S+ seconds)?$/,
      )?.[1]
    : undefined;
  const detail = body ? safeParseJsonRecord(body)?.detail : undefined;
  if (
    typeof detail === "string" &&
    /^Function id '[^']+': DEGRADED function cannot be invoked$/i.test(detail)
  ) {
    message.errorCode = DEGRADED_FUNCTION_ERROR_CODE;
  } else if (message.errorCode === DEGRADED_FUNCTION_ERROR_CODE) {
    message.errorCode = "provider_error";
  }
}

function wrapNvidiaUltra(ctx: ProviderWrapStreamFnContext): StreamFn | undefined {
  const underlying = ctx.streamFn;
  if (!underlying || ctx.provider !== PROVIDER_ID || ctx.modelId !== NVIDIA_DEFAULT_MODEL_ID) {
    return underlying;
  }
  const wrapped: StreamFn = (model, context, options) => {
    if (
      model.provider !== PROVIDER_ID ||
      model.id !== ctx.modelId ||
      (ctx.sourceApi ?? model.api) !== "openai-completions" ||
      model.baseUrl.replace(/\/+$/u, "") !== manifest.modelCatalog.providers.nvidia.baseUrl
    ) {
      return underlying(model, context, options);
    }
    // Managed completions can supply an effort even when the operator chose no level.
    // Apply the native template defaults before configured template fields and extra_body.
    const level = options?.reasoning ?? ctx.thinkingLevel;
    const implicit =
      options !== undefined &&
      "openclawThinkingExplicit" in options &&
      options.openclawThinkingExplicit === false;
    const row = asOptionalObjectRecord(model.params?.chat_template_kwargs);
    const defaults = NVIDIA_ULTRA_DEFAULT_PARAMS.chat_template_kwargs;
    const enabledByDefault =
      typeof row?.enable_thinking === "boolean" ? row.enable_thinking : defaults.enable_thinking;
    const enabled = implicit || level === undefined ? enabledByDefault : level !== "off";
    return underlying(model, context, {
      ...options,
      onPayload: wrapProviderPayloadHook(
        options?.onPayload,
        (_body, result) => result,
        (raw) => {
          const payload = asOptionalObjectRecord(raw);
          if (!payload) {
            return;
          }
          if (implicit || level === undefined) {
            delete payload.reasoning_effort;
          }
          payload.chat_template_kwargs = {
            enable_thinking: enabled,
            force_nonempty_content:
              typeof row?.force_nonempty_content === "boolean"
                ? row.force_nonempty_content
                : defaults.force_nonempty_content,
            ...asOptionalObjectRecord(payload.chat_template_kwargs),
          };
        },
        true,
      ),
    });
  };
  return Object.assign(wrapped, { preservesGenericCompatibility: true });
}

function wrapNvidiaStream(ctx: ProviderWrapStreamFnContext): StreamFn | undefined {
  const underlying = wrapNvidiaUltra(ctx);
  if (!underlying || ctx.provider !== PROVIDER_ID) {
    return underlying;
  }
  const wrapped: StreamFn = (model, context, options) =>
    mapAssistantMessageStream(underlying(model, context, options), (stream) =>
      transformProviderStreamMessages(stream, normalizeNvidiaFailure, { includeError: true }),
    );
  const resolveRequestOutputTokens: ProviderPlugin["resolveRequestOutputTokens"] =
    underlying === ctx.streamFn ? (_model, _options, limit) => limit : undefined;
  return Object.assign(wrapped, {
    preservesGenericCompatibility: true,
    resolveRequestOutputTokens,
  });
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "NVIDIA Provider",
  description: "Bundled NVIDIA provider plugin",
  manifest,
  provider: {
    label: "NVIDIA",
    docsPath: "/providers/nvidia",
    preserveLiteralProviderPrefix: true,
    classifyFailoverReason: ({ provider, status, code, errorType }) =>
      provider === PROVIDER_ID &&
      status === 400 &&
      code === DEGRADED_FUNCTION_ERROR_CODE &&
      errorType?.trim().toLowerCase() !== "invalid_request_error"
        ? "server_error"
        : undefined,
    wrapStreamFn: wrapNvidiaStream,
    wrapSimpleCompletionStreamFn: wrapNvidiaStream,
    manifestAuth: {
      defaultModel: NVIDIA_DEFAULT_MODEL_REF,
      applyConfig: applyNvidiaConnectionConfig,
    },
    catalog: {
      discoveryMode: "strict",
      buildProvider: buildLiveNvidiaProvider,
      buildStaticProvider: buildNvidiaProvider,
    },
    wizard: {
      setup: {
        choiceId: "nvidia-api-key",
        choiceLabel: "NVIDIA API key",
        groupId: "nvidia",
        groupLabel: "NVIDIA",
        groupHint: "Direct API key",
        methodId: "api-key",
        modelSelection: {
          promptWhenAuthChoiceProvided: true,
          allowKeepCurrent: false,
        },
      },
      modelPicker: {
        label: "NVIDIA (custom)",
        hint: "Use NVIDIA-hosted open models",
        methodId: "api-key",
      },
    },
  },
});
