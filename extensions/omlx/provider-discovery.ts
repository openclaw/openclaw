import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import { buildOmlxDecisionCapabilities } from "./decision-metadata.js";
import { OMLX_API_KEY_ENV_VAR, OMLX_LOCAL_API_KEY, OMLX_PROVIDER_ID } from "./defaults.js";

export default {
  id: OMLX_PROVIDER_ID,
  label: "oMLX",
  docsPath: "/providers/omlx",
  envVars: [OMLX_API_KEY_ENV_VAR],
  auth: [],
  catalog: {
    order: "late",
    run: async (ctx) => {
      const { discoverOmlxProvider } = await import("./setup.js");
      return discoverOmlxProvider(ctx);
    },
  },
  augmentModelCatalog: ({ entries }) =>
    entries.flatMap((entry) => {
      if (
        entry.provider !== OMLX_PROVIDER_ID ||
        entry.inference?.decision ||
        entry.inference?.chat === false
      ) {
        return [];
      }
      const supportsImage = entry.input ? entry.input.includes("image") : true;
      return [
        {
          ...entry,
          inference: {
            ...entry.inference,
            chat: entry.inference?.chat ?? false,
            decision: buildOmlxDecisionCapabilities({ supportsImage }),
          },
        },
      ];
    }),
  resolveSyntheticAuth: ({ providerConfig }) => {
    if (providerConfig?.apiKey && providerConfig.apiKey !== OMLX_LOCAL_API_KEY) {
      return undefined;
    }
    return {
      apiKey: OMLX_LOCAL_API_KEY,
      source: "oMLX local server",
      mode: "api-key",
    };
  },
  prepareRuntimeAuthV2: async ({ config, provider, model, apiKey }) => {
    const [
      { CUSTOM_LOCAL_AUTH_MARKER, findNormalizedProviderValue },
      { getModelProviderRequestTransport },
    ] = await Promise.all([
      import("openclaw/plugin-sdk/provider-auth"),
      import("openclaw/plugin-sdk/agent-harness-runtime"),
    ]);
    const providerConfig = findNormalizedProviderValue(config?.models?.providers, provider);
    const request = getModelProviderRequestTransport(model) ?? providerConfig?.request;
    if (
      providerConfig?.apiKey &&
      providerConfig.apiKey !== OMLX_LOCAL_API_KEY &&
      request?.auth?.mode !== "header"
    ) {
      return undefined;
    }
    const auth = request?.auth;
    const hasAuthorization =
      auth?.mode === "authorization-bearer" ||
      (auth?.mode === "header"
        ? auth.headerName.trim().toLowerCase() === "authorization"
        : [providerConfig?.headers, request?.headers, model.headers].some((headers) =>
            Object.entries(headers ?? {}).some(
              ([name, value]) =>
                name.trim().toLowerCase() === "authorization" &&
                Boolean(typeof value === "string" ? value.trim() : value),
            ),
          ));
    if (hasAuthorization) {
      return { apiKey: OMLX_LOCAL_API_KEY };
    }
    if (
      providerConfig?.apiKey === OMLX_LOCAL_API_KEY ||
      apiKey === OMLX_LOCAL_API_KEY ||
      apiKey === CUSTOM_LOCAL_AUTH_MARKER ||
      request?.auth?.mode === "header"
    ) {
      return { apiKey: CUSTOM_LOCAL_AUTH_MARKER };
    }
    return undefined;
  },
} satisfies ProviderPlugin;
