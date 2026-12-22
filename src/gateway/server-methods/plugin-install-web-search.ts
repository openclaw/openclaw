import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { withGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import { commitInstalledWebSearchProvider } from "./config-write-flow.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";
import { planInstalledWebSearch, prepareWebSearchStatus } from "./web-search.js";

export async function setupInstalledWebSearch(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  pluginId: string,
  loaded: boolean,
): Promise<string | undefined> {
  const { context, client } = invocation;
  const cfg = context.getRuntimeConfig();
  const model = await withGatewaySessionEntryReadOnly(
    { cfg, key: target.sessionKey, agentId: target.agentId },
    async ({ entry }) => resolveSessionModelRef(cfg, entry, target.agentId),
  );
  const prepared = await prepareWebSearchStatus(
    context,
    { agentId: target.agentId, modelProvider: model?.provider, modelId: model?.model },
    client?.authenticatedUserProfile?.profileId,
  );
  if (!prepared.status) {
    return "Web search status is unavailable. Do not claim a default was selected.";
  }
  const plan = planInstalledWebSearch(prepared.status, pluginId);
  const provider = plan?.select;
  if (!provider) {
    return plan?.guidance;
  }
  if (!loaded) {
    return `Web search has no provider. Offer to select ${provider} without claiming it is active.`;
  }
  const authority = readGatewayRequestMutationAuthority(invocation);
  const applied = await commitInstalledWebSearchProvider({
    context,
    expectedConfig: prepared.config,
    provider,
    assertCurrent: authority.assertCurrent,
  });
  if (!applied) {
    return `The web search setting for ${provider} was saved but activation is unconfirmed. Check Settings → Search before claiming it is active.`;
  }
  return plan.guidance;
}
