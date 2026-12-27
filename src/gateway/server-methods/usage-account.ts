import { z } from "zod";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { fingerprintAuthProfileCredential } from "../../agents/execution-auth-binding.js";
import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { getProviderUsageRuntimeSnapshot } from "./provider-usage-runtime.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler } from "./types.js";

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
    const { agentDir, store, providerIds } = await getProviderUsageRuntimeSnapshot({
      config,
      agentId,
    });
    const credential = store.profiles[profileId];
    const provider =
      credential?.type === "oauth"
        ? resolveUsageProviderId(credential.provider, { credentialType: credential.type })
        : undefined;
    if (!credential || !provider || !providerIds.includes(provider)) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "Select a saved subscription account.");
      return;
    }
    const identity = fingerprintAuthProfileCredential({ profileId, credential });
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
    });
    const snapshot = providers.find(
      (entry) => entry.provider === provider && entry.authProfileId === profileId,
    );
    const current = await getProviderUsageRuntimeSnapshot({ config, agentId });
    const active = current.store.profiles[profileId];
    if (
      !snapshot ||
      snapshot.error ||
      context.getRuntimeConfig() !== config ||
      !active ||
      fingerprintAuthProfileCredential({ profileId, credential: active }) !== identity
    ) {
      throw new Error("Account usage unavailable");
    }
    authority.assertCurrent();
    const { displayName, windows, summary, plan } = snapshot;
    respond(true, { updatedAt, providers: [{ provider, displayName, windows, summary, plan }] });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    respondError(
      respond,
      ErrorCodes.UNAVAILABLE,
      "Could not read this account’s allowance. Refresh Models and try again.",
    );
  }
};
