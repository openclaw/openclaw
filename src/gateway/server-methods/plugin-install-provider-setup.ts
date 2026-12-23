import type { WebSearchStatusResult } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope.js";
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
  target: SessionMutationAuthorization["admittedTarget"],
  pluginId: string,
  metadata: PluginMetadataSnapshot,
): Promise<{ hints: string[]; notices: string[] }> {
  const { context, client } = invocation;
  const config = context.getRuntimeConfig();
  const plans: ProviderSlotPlan[] = [];
  const scope = resolveModelAuthAgentScope(config, target?.agentId);
  if (metadata.byPluginId.get(pluginId)?.contracts?.webSearchProviders?.length) {
    const model =
      target &&
      (await withGatewaySessionEntryReadOnly(
        { cfg: config, key: target.sessionKey, agentId: target.agentId },
        async ({ entry }) => resolveSessionModelRef(config, entry, target.agentId),
      ));
    const agentIds = scope.ok ? [scope.agentId] : target ? [] : listAgentIds(config);
    let status: WebSearchStatusResult | undefined;
    let plan: ReturnType<typeof planInstalledWebSearch>;
    for (const agentId of agentIds) {
      const prepared = await prepareWebSearchStatus(
        context,
        { agentId, ...(model ? { modelProvider: model.provider, modelId: model.model } : {}) },
        client?.authenticatedUserProfile?.profileId,
      );
      const candidate = prepared.config === config ? prepared.status : undefined;
      const candidatePlan = candidate && planInstalledWebSearch(candidate, pluginId, !scope.ok);
      if (candidate && (!status || candidatePlan?.select)) {
        status = candidate;
        plan = candidatePlan;
      }
      if (plan?.select) {
        break;
      }
    }
    const select = plan?.select;
    if (!status) {
      plans.push({
        guidance: "Web search status is unavailable. Do not claim its provider changed.",
        notice:
          "Web search was not changed because its current setup could not be read. To use this plugin for search, choose it in Settings → Search.",
      });
    } else if (plan) {
      const current = status.provider;
      plans.push({
        guidance: plan.guidance,
        ...(select
          ? {
              apply(draft: OpenClawConfig) {
                const search = (((draft.tools ??= {}).web ??= {}).search ??= {});
                assertProviderSlotUnchanged(
                  (search.provider?.trim() || null) === current && search.enabled !== false,
                );
                search.provider = select;
              },
            }
          : {}),
      });
    }
  }
  plans.push(
    ...(await planInstalledProviderSlots({
      config,
      pluginId,
      metadata,
      agentDir: scope.ok ? scope.agentDir : undefined,
    })),
  );
  const hints = plans.map((plan) => plan.guidance);
  const notices = plans.flatMap((plan) => plan.notice ?? (plan.apply ? plan.guidance : []));
  if (!notices.length) {
    return { hints, notices };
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
    return {
      hints: [
        "New provider defaults for this plugin were saved but activation is unconfirmed. Tell the user to check Settings before claiming any of them is active.",
      ],
      notices: [
        "New provider defaults for this plugin were saved but activation is unconfirmed. Check Settings.",
      ],
    };
  }
  return { hints, notices };
}
