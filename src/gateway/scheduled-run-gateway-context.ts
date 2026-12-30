import { withAgentQuestionAnswerAuthority } from "../agents/harness/host-private-capabilities.js";
import { runOutsideAgentPluginRefresh } from "../agents/plugin-runtime-refresh.js";
import { withoutGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { captureSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

type ScheduledGatewayContextResolver = () => GatewayRequestContext | undefined;

export function fenceScheduledGatewayContextResolver(
  resolveGatewayContext: ScheduledGatewayContextResolver,
): ScheduledGatewayContextResolver;
export function fenceScheduledGatewayContextResolver(resolveGatewayContext: undefined): undefined;
export function fenceScheduledGatewayContextResolver(
  resolveGatewayContext: ScheduledGatewayContextResolver | undefined,
): ScheduledGatewayContextResolver | undefined;
export function fenceScheduledGatewayContextResolver(
  resolveGatewayContext: ScheduledGatewayContextResolver | undefined,
): ScheduledGatewayContextResolver | undefined {
  if (!resolveGatewayContext) {
    return undefined;
  }
  const resolveScheduledContext = () => {
    const context = resolveGatewayContext();
    return context?.resolveGatewayContext?.() ?? undefined;
  };
  bindGatewayContextResolver(resolveScheduledContext, resolveGatewayContext);
  return resolveScheduledContext;
}

export function createScheduledGatewayRunner(
  resolveGatewayContext?: ScheduledGatewayContextResolver,
  resolvePluginRegistry?: () => PluginRegistry | undefined,
) {
  const spawnBroker = getSpawnBroker();
  const installationContext = { installation: getGatewayServiceInstallation() };
  const runWithReadOnlyWorkers = captureSqliteReadOnlyWorkerScope();
  return async <T>(run: () => Promise<T>): Promise<T> =>
    await withoutGatewayToolCallerIdentity(() =>
      runWithoutOwnedSessionTranscriptWrites(() =>
        runWithSpawnBroker(spawnBroker, async () => {
          const runScheduled = () =>
            runOutsideAgentPluginRefresh(() => withAgentQuestionAnswerAuthority(undefined, run));
          const runWithRegistry = () =>
            withPluginRuntimeRegistryScope(resolvePluginRegistry?.(), () =>
              runWithReadOnlyWorkers(() =>
                withGatewayServiceInstallation(installationContext, runScheduled),
              ),
            );
          if (!resolveGatewayContext) {
            return await runWithRegistry();
          }
          return await withPluginRuntimeGatewayContextResolver(
            resolveGatewayContext,
            runWithRegistry,
            {
              inheritRequestScope: false,
            },
          );
        }),
      ),
    );
}
