import { stopWorkStartedBy } from "../gateway/chat-abort-stop-work.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { bindWorkAccessStopOwner } from "../gateway/work-access-stop-owner.js";
import {
  captureExecRequestContext,
  captureExecRequestProcessOwnership,
  currentExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestInvocation,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import { createPluginRecord } from "./loader-records.js";
import { PluginInstance } from "./plugin-instance.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { OpenClawPluginApi } from "./types.js";
import { bindPluginWorkAccessPolicy } from "./work-access-policy-registration.js";

export function createTestPluginWorkAccess(pluginId = "test-plugin") {
  const record = createPluginRecord({
    id: pluginId,
    source: "work-access-test",
    origin: "workspace",
    enabled: true,
    configSchema: false,
  });
  const registry = { ...createEmptyPluginRegistry(), plugins: [record] };
  const instance = new PluginInstance(pluginId, { record, registry });
  const context = {
    getRuntimeConfig: () => ({}),
    logGateway: { warn() {}, info() {} },
  } as unknown as GatewayRequestContext;
  bindWorkAccessStopOwner(context, (selection) => stopWorkStartedBy(context, selection));
  const register: OpenClawPluginApi["registerWorkAccessPolicy"] = (policy) =>
    bindPluginWorkAccessPolicy(policy, instance, () => context);
  return {
    instance,
    register,
    run: <T>(operation: () => Promise<T>) => withExecRequestInvocation({}, undefined, operation),
    retainIndependentProcess: (settlement: Promise<void>) => {
      const owners = captureExecRequestProcessOwnership(
        withExecRequestOwners({}, currentExecRequestOwners()),
      )(true).accessLossOwners;
      if (!owners?.length) {
        throw new Error("Expected admitted work-access custody");
      }
      retainExecRequestProcess(owners, settlement);
      return AbortSignal.any(owners.map((owner) => owner.signal));
    },
    capture: captureExecRequestContext,
    close: () => instance.dispose(),
  };
}
