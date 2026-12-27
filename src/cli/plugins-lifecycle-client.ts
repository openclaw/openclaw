import { readCapabilityConsentErrorDetails } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type {
  PluginsInspectResult,
  PluginsReloadResult,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import type { PluginCapabilityConsentHandler } from "../plugins/capability-consent.js";
import type { PluginInstallBatchReload } from "../plugins/install-runtime-batch.js";
import { createDeferredCore } from "../shared/deferred.js";
import { waitForPluginMutationAdmission } from "../shared/plugin-lifecycle-admission.js";
import { registerSignalExitGate } from "./signal-exit-barrier.js";

export async function resolvePluginBatchReload(): Promise<PluginInstallBatchReload | undefined> {
  const gateway = await resolvePluginLifecycleGateway();
  return gateway
    ? async (plugins, options) => {
        const result = await gateway<PluginsReloadResult>("plugins.reload", {
          plugins,
        });
        if (!result.runtime) {
          throw new Error(
            "Gateway did not confirm the plugin batch runtime generation. Inspect plugin status before retrying.",
          );
        }
        options?.commitGuard?.();
        return {
          ...result.runtime,
          ...(result.restartRequired ? { restartRequired: true } : {}),
          ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        };
      }
    : undefined;
}

export type PluginLifecycleGateway = <T>(
  method: string,
  params: Record<string, unknown>,
  onCapabilityConsent?: PluginCapabilityConsentHandler,
) => Promise<T>;

export async function resolvePluginLifecycleGateway(): Promise<PluginLifecycleGateway | null> {
  const owner = await readActiveGatewayLockIdentity({ requireInspection: true });
  if (!owner) {
    return null;
  }
  const { callGateway } = await import("../gateway/call.js");
  const request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const waitForDrain = method === "plugins.reload" && params.waitForDrain === true;
    const controller = new AbortController();
    const finished = createDeferredCore();
    const dispatchParams = { ...params };
    const releaseExitGate = registerSignalExitGate(finished.promise, () => controller.abort());
    try {
      return await waitForPluginMutationAdmission(
        resolveTimeoutMs(
          "cli.plugins-lifecycle-client.wait-for-plugin-mutation-admission",
          600_000,
        ),
        (remaining) =>
          callGateway<T>({
            method,
            params: dispatchParams,
            // Older Gateways reject unknown plugins.list params; ask only when advertised.
            onHelloOk: (hello) => {
              if (
                !hello.features?.capabilities?.includes(GATEWAY_SERVER_CAPS.PLUGIN_RUNTIME_VERSION)
              ) {
                delete dispatchParams.runtimeVersion;
              }
            },
            localPortOverride: owner.port,
            ignoreEnvUrlOverride: true,
            requiredMethods: [...new Set([method, "plugins.reload"])],
            timeoutMs: waitForDrain ? null : remaining,
            signal: controller.signal,
            scopes: ["operator.admin"],
            clientName: GATEWAY_CLIENT_NAMES.CLI,
            mode: GATEWAY_CLIENT_MODES.CLI,
          }),
        controller.signal,
      );
    } finally {
      finished.resolve();
      releaseExitGate();
    }
  };
  return async <T>(
    method: string,
    params: Record<string, unknown>,
    onCapabilityConsent?: PluginCapabilityConsentHandler,
  ) => {
    const reviewedPluginIds = new Set<string>();
    let requestParams = params;
    for (;;) {
      try {
        return await request<T>(method, requestParams);
      } catch (error) {
        const consent = readCapabilityConsentErrorDetails(
          error instanceof Error && "details" in error ? error.details : undefined,
        );
        if (!consent || !onCapabilityConsent || reviewedPluginIds.has(consent.pluginId)) {
          throw error;
        }
        const { plugin, ...inspection } = await request<PluginsInspectResult>("plugins.inspect", {
          pluginId: consent.pluginId,
        });
        if (!inspection.reviewToken) {
          throw new Error(`Gateway did not return a capability-consent token for "${plugin.id}".`, {
            cause: error,
          });
        }
        const acknowledgeCapabilities = await onCapabilityConsent({
          ...inspection,
          reviewToken: inspection.reviewToken,
          pluginId: plugin.id,
          name: plugin.name,
          ...(plugin.version ? { version: plugin.version } : {}),
          ...(consent.widened ? { widened: consent.widened } : {}),
          ...(consent.acceptedAt ? { acceptedAt: consent.acceptedAt } : {}),
        });
        if (!acknowledgeCapabilities) {
          throw error;
        }
        reviewedPluginIds.add(consent.pluginId);
        requestParams = { ...params, acknowledgeCapabilities };
      }
    }
  };
}
