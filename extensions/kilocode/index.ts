import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { buildOauthProviderAuthResult } from "openclaw/plugin-sdk/provider-auth";
import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { resolveProviderRequestHeaders } from "openclaw/plugin-sdk/provider-http";
import {
  buildProviderReplayFamilyHooks,
  isProxyReasoningUnsupportedModelHint,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  normalizeOpenAICompatibleReasoningPayload,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import {
  asOptionalRecord,
  normalizeOptionalLowercaseString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  KILOCODE_OAUTH_CLIENT_ID,
  KILOCODE_OAUTH_DEVICE_URL,
  KILOCODE_OAUTH_ISSUER,
  KILOCODE_OAUTH_SCOPE,
  KILOCODE_OAUTH_TOKEN_URL,
} from "./oauth-registration.js";
import { applyKilocodeConfig, KILOCODE_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildKilocodeProvider, buildKilocodeProviderWithDiscovery } from "./provider-catalog.js";

const PROVIDER_ID = "kilocode";
const loadOAuth = createLazyRuntimeModule(() => import("./oauth.js"));

function normalizeKilocodeStopAfterCaller(
  value: unknown,
  fallbackPayload: Record<string, unknown> | undefined,
): unknown {
  const payload = asOptionalRecord(value) ?? fallbackPayload;
  if (typeof payload?.stop === "string") {
    payload.stop = [payload.stop];
  }
  return value;
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Kilo Gateway Provider",
  description: "Bundled Kilo Gateway provider plugin",
  manifest,
  provider: {
    label: "Kilo Gateway",
    docsPath: "/providers/kilocode",
    manifestAuth: {
      defaultModel: KILOCODE_DEFAULT_MODEL_REF,
      applyConfig: applyKilocodeConfig,
    },
    extraAuth: [
      {
        id: "oauth",
        label: "Sign in to Kilo Gateway",
        hint: "One-time code in your browser",
        kind: "oauth",
        wizard: {
          choiceId: "kilocode-oauth",
          choiceLabel: "Sign in to Kilo Gateway",
          choiceHint: "One-time code in your browser",
          groupId: "kilocode",
          groupLabel: "Kilo Gateway",
          groupHint: "Sign in or use an API key",
        },
        accountManagementUrl: "https://uts.kiloapps.io/signin/apps",
        matchesPersonalAccount: (credential, existing) =>
          credential.type === "oauth" &&
          existing.type === "oauth" &&
          credential.provider === PROVIDER_ID &&
          existing.provider === PROVIDER_ID &&
          credential.clientId === KILOCODE_OAUTH_CLIENT_ID &&
          existing.clientId === KILOCODE_OAUTH_CLIENT_ID &&
          credential.issuer === KILOCODE_OAUTH_ISSUER &&
          existing.issuer === KILOCODE_OAUTH_ISSUER &&
          credential.accountId !== undefined &&
          credential.accountId === existing.accountId,
        run: async (ctx) => {
          const oauth = await loadOAuth();
          oauth.assertCompatibleKilocodeOAuthConfig(ctx.config, {
            setDefault: ctx.opts?.setDefault === true,
            credentialOnly: ctx.credentialOnly,
            existingProfiles: ctx.existingProfiles,
          });
          const login = await oauth.loginKilocodeOAuth(ctx);
          ctx.assertCurrent?.();
          const notes = [
            "Kilo Gateway OAuth tokens refresh automatically. When the Kilo provider is loaded in the Gateway, Gateway Disconnect revokes the grant at Kilo; otherwise local sign-out removes the profile and consent can be withdrawn at https://uts.kiloapps.io/signin/apps.",
          ];
          const existingProvider = oauth.findConfiguredKilocodeProvider(ctx.config);
          const starterModelId = oauth.resolveKilocodeOAuthDefaultModelId(
            ctx.config,
            existingProvider,
          );
          const configPatch = ctx.credentialOnly ? undefined : applyKilocodeConfig(ctx.config);
          if (configPatch) {
            const patchedProvider = configPatch.models?.providers?.kilocode;
            if (patchedProvider) {
              patchedProvider.models = existingProvider?.models ?? [];
              if (existingProvider) {
                if (existingProvider.baseUrl) {
                  patchedProvider.baseUrl = existingProvider.baseUrl;
                }
                if (existingProvider.api) {
                  patchedProvider.api = existingProvider.api;
                }
              }
            }
            if (ctx.config.models?.mode === "replace") {
              const aliasModels = configPatch.agents?.defaults?.models;
              const starterRef = `kilocode/${starterModelId}`;
              if (aliasModels && starterRef !== KILOCODE_DEFAULT_MODEL_REF) {
                const authoredAliasModels = ctx.config.agents?.defaults?.models ?? {};
                if (!(KILOCODE_DEFAULT_MODEL_REF in authoredAliasModels)) {
                  delete aliasModels[KILOCODE_DEFAULT_MODEL_REF];
                }
                const authoredStarter = authoredAliasModels[starterRef];
                if (authoredStarter) {
                  aliasModels[starterRef] ??= authoredStarter;
                } else if (!aliasModels[starterRef]?.alias) {
                  aliasModels[starterRef] = { alias: "Kilo Gateway" };
                }
              }
            }
          }
          const credentialExtra = {
            clientId: KILOCODE_OAUTH_CLIENT_ID,
            issuer: KILOCODE_OAUTH_ISSUER,
            tokenEndpoint: KILOCODE_OAUTH_TOKEN_URL,
            deviceAuthorizationEndpoint: KILOCODE_OAUTH_DEVICE_URL,
            authorizationScope: KILOCODE_OAUTH_SCOPE,
            grantedScope: login.grantedScope,
            ...(login.accountId ? { accountId: login.accountId } : {}),
            ...(login.refreshExpiresAt !== undefined
              ? { refreshExpiresAt: login.refreshExpiresAt }
              : {}),
          };
          const result = buildOauthProviderAuthResult({
            providerId: PROVIDER_ID,
            defaultModel: `kilocode/${starterModelId}`,
            access: login.access,
            refresh: login.refresh,
            expires: login.expires,
            profileName: login.profileName,
            ...(login.email ? { email: login.email } : {}),
            ...(login.displayName ? { displayName: login.displayName } : {}),
            credentialExtra,
            ...(configPatch ? { configPatch } : {}),
            notes,
          });
          if (ctx.credentialOnly) {
            return { profiles: result.profiles, notes: result.notes };
          }
          return result;
        },
        revoke: async (ctx) => (await loadOAuth()).revokeKilocodeOAuth(ctx),
        disconnectLabel: "Disconnect Kilo Gateway sign-in",
      },
    ],
    refreshOAuth: async (credential) =>
      (await loadOAuth()).refreshKilocodeOAuthCredential(credential),
    prepareRuntimeAuthV2: async (ctx) => {
      if (ctx.authMode !== "oauth") {
        return undefined;
      }
      return (await loadOAuth()).prepareKilocodeRuntimeAuth(ctx);
    },
    catalog: {
      discoveryMode: "strict",
      buildProvider: () => buildKilocodeProviderWithDiscovery({ discoveryMode: "strict" }),
      buildStaticProvider: buildKilocodeProvider,
    },
    augmentModelCatalog: ({ config }) =>
      readConfiguredProviderCatalogEntries({
        config,
        providerId: PROVIDER_ID,
      }),
    ...buildProviderReplayFamilyHooks({ family: "passthrough-gemini" }),
    wrapStreamFn(ctx) {
      if (normalizeOptionalLowercaseString(ctx.provider) !== "kilocode" || !ctx.streamFn) {
        return undefined;
      }
      const underlying = ctx.streamFn;
      const thinkingLevel =
        ctx.modelId === "kilo-auto/balanced" || isProxyReasoningUnsupportedModelHint(ctx.modelId)
          ? undefined
          : ctx.thinkingLevel;
      return (model, context, options) => {
        const headers = resolveProviderRequestHeaders({
          provider: model.provider,
          api: model.api,
          baseUrl: model.baseUrl,
          capability: "llm",
          transport: "stream",
          callerHeaders: options?.headers,
          defaultHeaders: {
            "X-KILOCODE-FEATURE": process.env.KILOCODE_FEATURE?.trim() || "openclaw",
          },
          precedence: "defaults-win",
        });
        return underlying(model, context, {
          ...options,
          headers,
          onPayload: wrapProviderPayloadHook(
            options?.onPayload,
            (payload, result) =>
              normalizeKilocodeStopAfterCaller(result, asOptionalRecord(payload)),
            (payload) => {
              const payloadObj = asOptionalRecord(payload);
              if (payloadObj) {
                // Caller hooks can override thinking defaults; stop normalization runs afterward.
                normalizeOpenAICompatibleReasoningPayload(payloadObj, thinkingLevel);
              }
            },
          ),
        });
      };
    },
    isCacheTtlEligible: (ctx) => ctx.modelId.startsWith("anthropic/"),
  },
});
