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

function planInstalledSearch(
  statuses: readonly (WebSearchStatusResult | undefined)[],
  pluginId: string,
): ProviderSlotPlan | undefined {
  const known = statuses.filter((status) => status !== undefined);
  const [status] = known;
  if (!status || known.length !== statuses.length) {
    return {
      slot: "search",
      guidance: "Web search status is unavailable. Do not claim its provider changed.",
      notice:
        "Web search was not changed because its current setup could not be read. To use this plugin for search, choose it in Settings → Search.",
    };
  }
  const [plan, ...rest] = known.map((entry) =>
    planInstalledWebSearch(entry, pluginId, known.length > 1),
  );
  const select = plan?.select;
  if (rest.some((other) => other?.select !== select)) {
    return {
      slot: "search",
      guidance:
        "This plugin's web search is not ready for every agent, so the shared provider is unchanged. Do not claim it changed.",
      notice:
        "Web search was not changed because this plugin's search is not ready for every agent. To use it, choose it in Settings → Search.",
    };
  }
  if (!plan) {
    return undefined;
  }
  const current = status.provider;
  return {
    slot: "search",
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
  };
}

export async function setupInstalledProviderSlots(
  invocation: GatewayRequestHandlerOptions,
  target: SessionMutationAuthorization["admittedTarget"],
  pluginIds: readonly string[],
  metadata: PluginMetadataSnapshot,
): Promise<{ hints: string[]; notices: string[] }> {
  const { context, client } = invocation;
  const config = context.getRuntimeConfig();
  const scope = resolveModelAuthAgentScope(config, target?.agentId);
  const searches = (pluginId: string) =>
    Boolean(metadata.byPluginId.get(pluginId)?.contracts?.webSearchProviders?.length);
  const statuses: (WebSearchStatusResult | undefined)[] = [];
  if (pluginIds.some(searches)) {
    const model =
      target &&
      (await withGatewaySessionEntryReadOnly(
        { cfg: config, key: target.sessionKey, agentId: target.agentId },
        async ({ entry }) => resolveSessionModelRef(config, entry, target.agentId),
      ));
    const all = listAgentIds(config);
    const agentIds = target
      ? [target.agentId]
      : all.length > 1 || !scope.ok
        ? all
        : [scope.agentId];
    for (const agentId of agentIds) {
      const prepared = await prepareWebSearchStatus(
        context,
        { agentId, ...(model ? { modelProvider: model.provider, modelId: model.model } : {}) },
        client?.authenticatedUserProfile?.profileId,
      );
      statuses.push(prepared.config === config ? prepared.status : undefined);
    }
  }
  const taken = new Set<string>();
  const plans: ProviderSlotPlan[] = [];
  for (const pluginId of pluginIds) {
    const planned = [
      ...(searches(pluginId) ? [planInstalledSearch(statuses, pluginId)] : []),
      ...(await planInstalledProviderSlots({
        config,
        pluginId,
        metadata,
        agentDir: scope.ok ? scope.agentDir : undefined,
      })),
    ];
    for (const plan of planned) {
      if (!plan || (plan.apply && taken.has(plan.slot))) {
        continue;
      }
      if (plan.apply) {
        taken.add(plan.slot);
      }
      plans.push(plan);
    }
  }
  const hints = plans.map((plan) => plan.guidance);
  const notices = plans.flatMap((plan) => plan.notice ?? (plan.apply ? plan.guidance : []));
  if (!plans.some((plan) => plan.apply)) {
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
