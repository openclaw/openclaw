import { z } from "zod";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import {
  fingerprintUsageProfile,
  getProviderUsageRuntimeSnapshot,
} from "./provider-usage-runtime.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler } from "./types.js";

function accountUsageFailure(error?: string, credentialType?: string): string {
  // Some hooks append private provider diagnostics after the HTTP status.
  switch (error?.split(":", 1)[0]) {
    case "HTTP 401":
    case "Token expired":
    case "sign-in expired":
    case "not signed in":
      return credentialType === "api_key"
        ? "Replace the API key for this account to see its usage."
        : "Sign in to this account again to see its usage.";
    case "No usage data":
      return "The provider has no usage data for this account.";
    case "Timeout":
      return "The usage request timed out. Refresh Models to try again.";
    default:
      return "Could not read usage for this account. Refresh Models and try again.";
  }
}

const paramsSchema = z.strictObject({ agentId: z.string().min(1), profileId: z.string().min(1) });

export const accountUsageHandler: GatewayRequestHandler = async (options) => {
  const { context, params, client, respond } = options;
  const parsed = paramsSchema.safeParse(params);
  if (!parsed.success) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "Expected agentId and profileId.");
    return;
  }
  const config = context.getRuntimeConfig();
  const agentId = resolveConfiguredAgentIdOrRespondError(
    parsed.data.agentId,
    config,
    respond,
    client,
  );
  if (!agentId) {
    return;
  }
  const { profileId } = parsed.data;
  const authority = readGatewayRequestMutationAuthority(options);
  try {
    const { agentDir, store, accountProviders } = await getProviderUsageRuntimeSnapshot({
      config,
      agentId,
    });
    const credential = store.profiles[profileId];
    const provider = accountProviders.get(profileId);
    if (!credential || !provider) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "Select an account with usage reporting.");
      return;
    }
    let identity = fingerprintUsageProfile(profileId, credential);
    if (!identity || context.getRuntimeConfig() !== config) {
      throw new Error("Account unavailable");
    }
    authority.assertCurrent();
    const { updatedAt, providers } = await loadProviderUsageSummary({
      config,
      agentDir,
      authStore: store,
      providers: [provider],
      requiredAuthProfileId: profileId,
      // A renewal can rotate an opaque token. Compare the current store to the credential actually used.
      onResolvedOAuthFingerprint: (fingerprint) => {
        identity = fingerprint;
      },
    });
    const snapshot = providers.find((entry) => entry.provider === provider);
    const current = await getProviderUsageRuntimeSnapshot({ config, agentId });
    const active = current.store.profiles[profileId];
    if (
      context.getRuntimeConfig() !== config ||
      (snapshot?.authProfileId && snapshot.authProfileId !== profileId) ||
      !active ||
      current.accountProviders.get(profileId) !== provider ||
      fingerprintUsageProfile(profileId, active) !== identity
    ) {
      throw new Error("Account usage unavailable");
    }
    authority.assertCurrent();
    if (!snapshot?.authProfileId || snapshot.error) {
      // Timeout and auth failures can precede selection. Never return upstream text or unbound data.
      const reason = providers.length ? snapshot?.error : "No usage data";
      respondError(respond, ErrorCodes.UNAVAILABLE, accountUsageFailure(reason, credential.type));
      return;
    }
    const { displayName, windows, summary, plan, billing, costHistory } = snapshot;
    respond(true, {
      updatedAt,
      providers: [{ provider, displayName, windows, summary, plan, billing, costHistory }],
    });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    respondError(respond, ErrorCodes.UNAVAILABLE, accountUsageFailure());
  }
};
