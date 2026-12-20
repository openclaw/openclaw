import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { wrapProviderPayloadHook } from "openclaw/plugin-sdk/provider-stream-shared";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { applyNvidiaConnectionConfig, NVIDIA_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import {
  buildLiveNvidiaProvider,
  buildNvidiaProvider,
  NVIDIA_DEFAULT_MODEL_ID,
  NVIDIA_ULTRA_DEFAULT_PARAMS,
} from "./provider-catalog.js";

const PROVIDER_ID = "nvidia";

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

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "NVIDIA Provider",
  description: "Bundled NVIDIA provider plugin",
  manifest,
  provider: {
    label: "NVIDIA",
    docsPath: "/providers/nvidia",
    preserveLiteralProviderPrefix: true,
    classifyFailoverReason: ({
      provider,
      status,
      code,
      errorType,
      errorMessage,
      originalErrorMessage,
    }) => {
      if (
        provider !== PROVIDER_ID ||
        status !== 400 ||
        (code !== undefined && code !== "400") ||
        errorType?.trim().toLowerCase() === "invalid_request_error"
      ) {
        return undefined;
      }
      const body = (originalErrorMessage ?? errorMessage).match(
        /^400(?::\s*|\s+)(\{[\s\S]*\})$/,
      )?.[1];
      if (!body) {
        return undefined;
      }
      try {
        const detail = asOptionalObjectRecord(JSON.parse(body))?.detail;
        return typeof detail === "string" &&
          /^Function id '[^']+': DEGRADED function cannot be invoked$/i.test(detail)
          ? "server_error"
          : undefined;
      } catch {
        return undefined;
      }
    },
    wrapStreamFn: wrapNvidiaUltra,
    wrapSimpleCompletionStreamFn: wrapNvidiaUltra,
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
