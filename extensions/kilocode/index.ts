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
import { applyKilocodeConfig, KILOCODE_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildKilocodeProvider, buildKilocodeProviderWithDiscovery } from "./provider-catalog.js";

const PROVIDER_ID = "kilocode";
const loadOAuth = createLazyRuntimeModule(() => import("./oauth.js"));

const KILOCODE_OAUTH_CLIENT_ID = "https://uts.kiloapps.io/oauth/clients/openclaw";
const KILOCODE_OAUTH_ISSUER = "https://uts.kiloapps.io";
const KILOCODE_OAUTH_TOKEN_URL = "https://uts.kiloapps.io/token";
const KILOCODE_OAUTH_DEVICE_URL = "https://uts.kiloapps.io/device_authorization";
const KILOCODE_OAUTH_SCOPE = "kilo-gateway:inference kilo-gateway:profile.read";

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

function kilocodeOrganizationId(credential: object): string {
  if (!("organizationId" in credential)) {
    return "";
  }
  const value: unknown = credential.organizationId;
  return typeof value === "string" ? value : "";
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
        hint: "Browser sign-in or a one-time code",
        kind: "oauth",
        wizard: {
          choiceId: "kilocode-oauth",
          choiceLabel: "Sign in to Kilo Gateway",
          choiceHint: "Browser sign-in or a one-time code",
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
          credential.accountId === existing.accountId &&
          kilocodeOrganizationId(credential) === kilocodeOrganizationId(existing),
        run: async (ctx) => {
          const login = await (await loadOAuth()).loginKilocodeOAuth(ctx);
          ctx.assertCurrent?.();
          const notes = [
            "Kilo Gateway sign-in complete. Tokens refresh automatically. Disconnecting in OpenClaw removes the local sign-in; Gateway Disconnect also revokes the grant at Kilo.",
          ];
          const credentialExtra = {
            clientId: KILOCODE_OAUTH_CLIENT_ID,
            issuer: KILOCODE_OAUTH_ISSUER,
            tokenEndpoint: KILOCODE_OAUTH_TOKEN_URL,
            deviceAuthorizationEndpoint: KILOCODE_OAUTH_DEVICE_URL,
            authorizationScope: KILOCODE_OAUTH_SCOPE,
            grantedScope: login.grantedScope,
            organizationId: login.organizationId,
            ...(login.accountId ? { accountId: login.accountId } : {}),
            ...(login.refreshExpiresAt !== undefined
              ? { refreshExpiresAt: login.refreshExpiresAt }
              : {}),
          };
          if (ctx.credentialOnly) {
            return {
              profiles: [
                {
                  profileId: login.profileId,
                  credential: {
                    type: "oauth" as const,
                    provider: PROVIDER_ID,
                    access: login.access,
                    refresh: login.refresh,
                    expires: login.expires,
                    ...(login.email ? { email: login.email } : {}),
                    ...(login.displayName ? { displayName: login.displayName } : {}),
                    ...credentialExtra,
                  },
                },
              ],
              notes,
            };
          }
          return buildOauthProviderAuthResult({
            providerId: PROVIDER_ID,
            defaultModel: KILOCODE_DEFAULT_MODEL_REF,
            access: login.access,
            refresh: login.refresh,
            expires: login.expires,
            profileName: login.profileName,
            ...(login.email ? { email: login.email } : {}),
            ...(login.displayName ? { displayName: login.displayName } : {}),
            credentialExtra,
            notes,
          });
        },
        revoke: async (ctx) => (await loadOAuth()).revokeKilocodeOAuth(ctx),
        disconnectLabel: "Disconnect Kilo Gateway sign-in",
      },
    ],
    refreshOAuth: async (credential) =>
      (await loadOAuth()).refreshKilocodeOAuthCredential(credential),
    prepareRuntimeAuthV2: async (ctx) => (await loadOAuth()).prepareKilocodeRuntimeAuth(ctx),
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
