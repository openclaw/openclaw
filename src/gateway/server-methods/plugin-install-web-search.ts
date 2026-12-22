import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { mutateConfigFile } from "../../config/config.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import { withGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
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
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
  );
  const authority = readGatewayRequestMutationAuthority(invocation);
  await mutateConfigFile({
    afterWrite: { mode: "auto" },
    writeOptions: attachRuntimeConfigWriteApplication(
      { assertConfigPathForWrite: authority.assertCurrent },
      application,
    ),
    mutate(draft) {
      const search = (((draft.tools ??= {}).web ??= {}).search ??= {});
      if (
        context.getRuntimeConfig() !== prepared.config ||
        search.provider ||
        search.enabled === false
      ) {
        throw new Error("Search settings changed during installation.");
      }
      search.provider = provider;
    },
  });
  if (!application.claimed || (await application.result) !== "applied") {
    return `The web search setting for ${provider} was saved but activation is unconfirmed. Check Settings → Search before claiming it is active.`;
  }
  return plan.guidance;
}
