import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { mutateConfigFile } from "../../config/config.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import { withGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import {
  assertProviderSlotUnchanged,
  planInstalledProviderSlots,
  type ProviderSlotPlan,
} from "./plugin-install-provider-slots.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";
import { planInstalledWebSearch, prepareWebSearchStatus } from "./web-search.js";

export async function setupInstalledProviderSlots(
  invocation: GatewayRequestHandlerOptions,
  target: NonNullable<SessionMutationAuthorization["admittedTarget"]>,
  pluginId: string,
  metadata: PluginMetadataSnapshot,
): Promise<string[]> {
  const { context, client } = invocation;
  const config = context.getRuntimeConfig();
  const plans: ProviderSlotPlan[] = [];
  if (metadata.byPluginId.get(pluginId)?.contracts?.webSearchProviders?.length) {
    const model = await withGatewaySessionEntryReadOnly(
      { cfg: config, key: target.sessionKey, agentId: target.agentId },
      async ({ entry }) => resolveSessionModelRef(config, entry, target.agentId),
    );
    const prepared = await prepareWebSearchStatus(
      context,
      { agentId: target.agentId, modelProvider: model?.provider, modelId: model?.model },
      client?.authenticatedUserProfile?.profileId,
    );
    const status = prepared.config === config ? prepared.status : undefined;
    const plan = status && planInstalledWebSearch(status, pluginId);
    const select = plan?.select;
    if (!status) {
      plans.push({
        guidance: "Web search status is unavailable. Do not claim its provider changed.",
      });
    } else if (plan) {
      plans.push({
        guidance: plan.guidance,
        ...(select
          ? {
              apply(draft: OpenClawConfig) {
                const search = (((draft.tools ??= {}).web ??= {}).search ??= {});
                assertProviderSlotUnchanged(
                  (search.provider?.trim() || null) === status.provider && search.enabled !== false,
                );
                search.provider = select;
              },
            }
          : {}),
      });
    }
  }
  const scope = resolveModelAuthAgentScope(config, target.agentId);
  plans.push(
    ...(await planInstalledProviderSlots({
      config,
      pluginId,
      metadata,
      agentDir: scope.ok ? scope.agentDir : undefined,
    })),
  );
  if (!plans.some((plan) => plan.apply)) {
    return plans.map((plan) => plan.guidance);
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
      assertProviderSlotUnchanged(context.getRuntimeConfig() === config);
      for (const plan of plans) {
        plan.apply?.(draft);
      }
    },
  });
  if (!application.claimed || (await application.result) !== "applied") {
    return [
      "New provider defaults for this plugin were saved but activation is unconfirmed. Tell the user to check Settings before claiming any of them is active.",
    ];
  }
  return plans.map((plan) => plan.guidance);
}
