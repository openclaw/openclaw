import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  buildOauthProviderAuthResult,
  resolveOAuthApiKeyMarker,
} from "openclaw/plugin-sdk/provider-auth";
import { buildOpenAICompatibleLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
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
  buildStencilModelDiscoveryOptions,
} from "./models.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "stencil";
const USAGE_URL = `${STENCIL_BASE_URL}/usage`;
const USAGE_RESPONSE_MAX_BYTES = 64 * 1024;
const loadOAuth = createLazyRuntimeModule(() => import("./oauth.js"));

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
    extraAuth: [
      {
        id: "device-code",
        label: "omp pass sign-in",
        hint: "Approve OpenClaw in your browser",
        kind: "device_code",
        starterModel: STENCIL_DEFAULT_MODEL_REF,
        wizard: {
          choiceId: "stencil",
          choiceLabel: "omp pass (browser sign-in)",
          choiceHint: "Approve OpenClaw in your browser",
          groupId: PROVIDER_ID,
          groupLabel: "omp pass",
          groupHint: "Browser sign-in or API key",
        },
        run: async (ctx) => {
          const credentials = await (await loadOAuth()).loginStencilOAuth(ctx);
          if (ctx.credentialOnly) {
            return {
              profiles: [
                {
                  profileId: `${PROVIDER_ID}:default`,
                  credential: { type: "oauth", provider: PROVIDER_ID, ...credentials },
                },
              ],
            };
          }
          return buildOauthProviderAuthResult({
            providerId: PROVIDER_ID,
            defaultModel: STENCIL_DEFAULT_MODEL_REF,
            access: credentials.access,
            refresh: credentials.refresh,
            expires: credentials.expires,
            displayName: credentials.displayName,
            credentialExtra: { accountId: credentials.accountId },
          });
        },
      },
    ],
    refreshOAuth: async (credential) =>
      (await loadOAuth()).refreshStencilOAuthCredential(credential),
    catalog: {
      order: "profile",
      // The shared API-key catalog skips OAuth profiles, so resolve either here.
      run: async (ctx) => {
        const { apiKey, discoveryApiKey, profileId } = ctx.resolveProviderAuth(PROVIDER_ID, {
          oauthMarker: resolveOAuthApiKeyMarker(PROVIDER_ID),
        });
        if (!apiKey) {
          return null;
        }
        return await buildOpenAICompatibleLiveProviderCatalog({
          providerId: PROVIDER_ID,
          providerConfig: { ...buildStencilProvider(), apiKey },
          apiKey,
          discoveryApiKey,
          profileId,
          signal: ctx.signal,
          discoveryMode: "strict",
          modelDiscovery: buildStencilModelDiscoveryOptions(ctx.config),
        });
      },
      staticRun: async () => ({ provider: buildStencilProvider() }),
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
    resolveUsageAuth: async (ctx) =>
      (await ctx.resolveOAuthToken()) ??
      (await resolveProviderUsageApiKeyAuth(ctx, [ctx.env.STENCIL_API_KEY])),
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
