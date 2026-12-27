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
    const identity = fingerprintUsageProfile(profileId, credential);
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
      current.accountProviders.get(profileId) !== provider ||
      fingerprintUsageProfile(profileId, active) !== identity
    ) {
      throw new Error("Account usage unavailable");
    }
    authority.assertCurrent();
    const { displayName, windows, summary, plan, billing, costHistory } = snapshot;
    respond(true, {
      updatedAt,
      providers: [{ provider, displayName, windows, summary, plan, billing, costHistory }],
    });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    respondError(
      respond,
      ErrorCodes.UNAVAILABLE,
      "Could not read usage for this account. Refresh Models and try again.",
    );
  }
};
