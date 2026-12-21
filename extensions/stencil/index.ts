import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import { createProviderConnectionPresetAppliers } from "openclaw/plugin-sdk/provider-onboard";
import {
  buildUsageErrorSnapshot,
  buildUsageHttpErrorSnapshot,
  resolveProviderUsageApiKeyAuth,
  type ProviderUsageSnapshot,
} from "openclaw/plugin-sdk/provider-usage";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  buildStencilProvider,
  STENCIL_BASE_URL,
  STENCIL_DEFAULT_MODEL_REF,
  STENCIL_MODEL_DISCOVERY_OPTIONS,
} from "./models.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "stencil";
const USAGE_URL = `${STENCIL_BASE_URL}/usage`;
const USAGE_RESPONSE_MAX_BYTES = 64 * 1024;

function readWindow(label: string, value: unknown) {
  if (!isRecord(value) || typeof value.usedFraction !== "number") {
    return [];
  }
  const usedPercent = Math.min(100, Math.max(0, value.usedFraction * 100));
  // Stencil reports seconds; usage windows use milliseconds.
  const resetAt = typeof value.resetsAt === "number" ? value.resetsAt * 1000 : undefined;
  return [{ label, usedPercent, ...(resetAt ? { resetAt } : {}) }];
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "omp pass Provider",
  description: "omp pass models through Stencil Cloud",
  manifest,
  provider: {
    label: "omp pass",
    docsPath: "/providers/stencil",
    envVars: ["STENCIL_API_KEY"],
    manifestAuth: {
      defaultModel: STENCIL_DEFAULT_MODEL_REF,
      applyConfig: createProviderConnectionPresetAppliers<[]>({
        primaryModelRef: STENCIL_DEFAULT_MODEL_REF,
        resolveParams: () => ({
          providerId: PROVIDER_ID,
          api: "openai-completions",
          baseUrl: STENCIL_BASE_URL,
          catalogModels: () => buildStencilProvider().models,
          aliases: [{ modelRef: STENCIL_DEFAULT_MODEL_REF, alias: "DeepSeek Flash" }],
        }),
      }).applyConfig,
      noteTitle: "omp pass",
      noteMessage: [
        "Use a personal sk-omp-... key from your Stencil Cloud account (https://cloud.stencil.so).",
        "Stencil may limit some models on a new pass to the omp CLI; OpenClaw shows those as unavailable.",
      ].join("\n"),
    },
    catalog: {
      discoveryMode: "strict",
      buildProvider: buildStencilProvider,
      liveModelDiscovery: STENCIL_MODEL_DISCOVERY_OPTIONS,
    },
    // A model the pass lists but does not let API keys use yet (for example
    // Claude in the first month of a pass) is unavailable, not an auth failure:
    // never trigger sign-in or key cooldown for it.
    // The Anthropic Messages route reports the vendor type only inside the
    // serialized error, so match it there as well.
    classifyFailoverReason: ({ status, errorType, code, errorMessage }) =>
      status === 403 &&
      (errorType === "grant_client_restricted" ||
        code === "grant_client_restricted" ||
        /\bgrant_client_restricted\b/u.test(errorMessage))
        ? "model_not_found"
        : undefined,
    resolveUsageAuth: (ctx) => resolveProviderUsageApiKeyAuth(ctx, [ctx.env.STENCIL_API_KEY]),
    fetchUsageSnapshot: async (ctx): Promise<ProviderUsageSnapshot> => {
      let response: Response;
      try {
        response = await ctx.fetchFn(USAGE_URL, {
          headers: { Accept: "application/json", Authorization: `Bearer ${ctx.token}` },
          signal: AbortSignal.timeout(ctx.timeoutMs),
        });
      } catch {
        return buildUsageErrorSnapshot(PROVIDER_ID, "Usage unavailable");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return buildUsageHttpErrorSnapshot({ provider: PROVIDER_ID, status: response.status });
      }
      let data: { plan?: unknown; windows?: unknown };
      try {
        data = await readProviderJsonObjectResponse(response, "omp pass usage", {
          maxBytes: USAGE_RESPONSE_MAX_BYTES,
          chunkTimeoutMs: ctx.timeoutMs,
          onIdleTimeout: ({ chunkTimeoutMs }) =>
            new Error(`omp pass usage response stalled for ${chunkTimeoutMs}ms`),
        });
      } catch {
        return buildUsageErrorSnapshot(PROVIDER_ID, "Malformed usage response");
      }
      const windows = isRecord(data.windows) ? data.windows : {};
      const plan = isRecord(data.plan) ? data.plan : {};
      const planName = typeof plan.name === "string" ? plan.name.trim() : "";
      return {
        provider: PROVIDER_ID,
        displayName: "omp pass",
        windows: [...readWindow("5h", windows.rolling5h), ...readWindow("Week", windows.weekly7d)],
        ...(planName ? { plan: planName } : {}),
        ...(typeof plan.status === "string" && plan.status !== "active"
          ? { summary: `Pass ${plan.status}` }
          : {}),
      };
    },
  },
});
