import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  PLUGIN_INSTALL_SETUP_EVENT,
  type PluginInstallSetupStatus,
} from "../../packages/gateway-protocol/src/schema/plugin-install-setup.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { GatewayPluginEventBroadcastFn } from "../gateway/server-broadcast-types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { createCorePluginStateKeyedStoreV2 } from "../plugin-state/plugin-state-store.js";
import type { PluginStateObservation } from "../plugin-state/plugin-state-store.types.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolvePluginInstallRecordIntegrity } from "./capability-summary.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import { loadInstalledPluginIndexInstallRecords } from "./installed-plugin-index-records.js";
import { getPluginInstanceCodeIdentity } from "./plugin-code-identity.js";
import {
  runOutsidePluginLifecycleLease,
  withPluginLifecycleLeaseAsync,
} from "./plugin-lifecycle-lease.js";
import type { PluginRecord } from "./registry-types.js";
import type { PluginServiceSchedulerV1 } from "./service-scheduler.types.js";

export type PluginInstallSetupContext = {
  readonly requestId: string;
  readonly signal: AbortSignal;
  assertActive(): void;
  report(message: string): void;
};

export type PluginServiceInstallSetup = {
  readonly version: 1;
  run(setup: (context: PluginInstallSetupContext) => Promise<void>): void;
};

type Request = NonNullable<PluginInstallRecord["installSetupRequests"]>[number];
type Outcome = Pick<PluginInstallSetupStatus, "requestId" | "status"> & { processToken: string };
type ActiveSetup = {
  controller: AbortController;
  publish: (value: Outcome) => void;
  message?: string;
};
const processToken = randomUUID();
const activeSetups = new Map<string, ActiveSetup>();
const setupKey = (env: NodeJS.ProcessEnv, requestId: string) =>
  `${resolveOpenClawStateSqlitePath(env)}\0${requestId}`;

function setupStore(env: NodeJS.ProcessEnv, assertCurrent = () => {}) {
  return createCorePluginStateKeyedStoreV2<Outcome>(
    {
      ownerId: "core:plugin-install-setup",
      namespace: "requests",
      retention: "retained",
      env,
    },
    { assertCurrent },
  );
}

function present(
  outcome: Outcome,
  env: NodeJS.ProcessEnv,
  includeProgress = false,
): PluginInstallSetupStatus {
  const message =
    includeProgress && outcome.status === "running"
      ? activeSetups.get(setupKey(env, outcome.requestId))?.message
      : undefined;
  return {
    requestId: outcome.requestId,
    status:
      outcome.status === "running" && outcome.processToken !== processToken
        ? "interrupted"
        : outcome.status,
    ...(message ? { message } : {}),
  };
}

export async function readPluginInstallSetupStatuses(
  records: Record<string, PluginInstallRecord>,
  env: NodeJS.ProcessEnv,
) {
  const requests = Object.values(records).flatMap((record) => record.installSetupRequests ?? []);
  const result = new Map<string, PluginInstallSetupStatus>();
  if (!requests.length) {
    return result;
  }
  const outcomes = await setupStore(env).lookupMany(requests.map((request) => request.requestId));
  for (const [index, request] of requests.entries()) {
    const outcome = outcomes[index]!;
    if (!outcome.ok) {
      throw outcome.error;
    }
    result.set(
      request.pluginId,
      outcome.value
        ? present(outcome.value, env)
        : { requestId: request.requestId, status: "pending" },
    );
  }
  return result;
}

export async function cancelPluginInstallSetup(
  records: Record<string, PluginInstallRecord>,
  pluginIds: readonly string[],
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
) {
  const selected = new Set(pluginIds);
  const requests = Object.values(records)
    .flatMap((record) => record.installSetupRequests ?? [])
    .filter((request) => selected.has(request.pluginId));
  if (!requests.length) {
    return;
  }
  const store = setupStore(env, assertCurrent);
  for (const request of requests) {
    let current = await store.observe(request.requestId);
    while (
      !current.value ||
      (current.value.status === "running" && current.value.processToken === processToken)
    ) {
      const value: Outcome = { requestId: request.requestId, status: "cancelled", processToken };
      const result = await store.compareAndApply(request.requestId, current.comparison, {
        operation: "update",
        action: "set",
        value,
      });
      if (result.status !== "conflict") {
        activeSetups.get(setupKey(env, request.requestId))?.publish(value);
        break;
      }
      current = result.current;
    }
    activeSetups.get(setupKey(env, request.requestId))?.controller.abort();
  }
}

/** Config publication also revokes pending setup when no service is running to observe it. */
export async function cancelDisabledPluginInstallSetup(
  records: Record<string, PluginInstallRecord>,
  config: OpenClawConfig,
  assertCurrent: () => void,
  env: NodeJS.ProcessEnv = process.env,
) {
  const normalized = normalizePluginsConfig(config.plugins);
  const disabled = Object.values(records).flatMap((record) =>
    (record.installSetupRequests ?? []).flatMap(({ pluginId }) =>
      resolveEffectiveEnableState({
        id: pluginId,
        origin: "global",
        config: normalized,
        rootConfig: config,
      }).enabled
        ? []
        : [pluginId],
    ),
  );
  await cancelPluginInstallSetup(records, disabled, env, assertCurrent);
}

export function createPluginServiceInstallSetup(params: {
  record: PluginRecord;
  serviceId: string;
  scheduler: PluginServiceSchedulerV1;
  assertActive: () => void;
  getConfig: () => OpenClawConfig;
  broadcast?: GatewayPluginEventBroadcastFn;
  warn: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}): PluginServiceInstallSetup | undefined {
  const declaration = params.record.installSetup;
  if (!declaration || declaration.serviceId !== params.serviceId) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const signal = params.scheduler.signal;
  const assertActive = () => {
    signal.throwIfAborted();
    params.assertActive();
  };
  const publish = (value: Outcome) => {
    try {
      params.broadcast?.(
        PLUGIN_INSTALL_SETUP_EVENT,
        { pluginId: params.record.id, setup: present(value, env, true) },
        "operator.admin",
      );
    } catch (error) {
      // Observation must never consume an accepted request without invoking its setup.
      params.warn(`Plugin setup progress could not be delivered: ${formatErrorMessage(error)}`);
    }
  };
  return {
    version: 1,
    run: (setup) => {
      assertActive();
      params.scheduler.schedule({
        id: "install-setup",
        delayMs: 0,
        run: async () => {
          let request: Request | undefined;
          const store = setupStore(env, assertActive);
          let closed = false;
          const lifetime = new AbortController();
          const active: ActiveSetup = { controller: lifetime, publish };
          const setupSignal = AbortSignal.any([signal, lifetime.signal]);
          const assertSetupActive = () => {
            assertActive();
            setupSignal.throwIfAborted();
            if (closed) {
              throw new Error("Plugin installation setup has finished.");
            }
          };
          try {
            request = await runOutsidePluginLifecycleLease(() =>
              withPluginLifecycleLeaseAsync({ env, signal }, async () => {
                const records = await loadInstalledPluginIndexInstallRecords({ env });
                for (const record of Object.values(records)) {
                  const accepted = record.installSetupRequests?.find(
                    (entry) => entry.pluginId === params.record.id,
                  );
                  if (!accepted) {
                    continue;
                  }
                  assertActive();
                  if (
                    !resolveEffectiveEnableState({
                      id: params.record.id,
                      origin: params.record.origin,
                      config: normalizePluginsConfig(params.getConfig().plugins),
                      rootConfig: params.getConfig(),
                    }).enabled ||
                    !record.installPath ||
                    !params.record.rootDir ||
                    !isPathInside(
                      path.resolve(record.installPath),
                      path.resolve(params.record.rootDir),
                    ) ||
                    accepted.integrity !== resolvePluginInstallRecordIntegrity(record)?.integrity ||
                    accepted.declarationHash !== hashStableJson(declaration) ||
                    !accepted.sourceDigest ||
                    accepted.sourceDigest !== getPluginInstanceCodeIdentity(params.record)
                  ) {
                    const cancelled: Outcome = {
                      requestId: accepted.requestId,
                      status: "cancelled",
                      processToken,
                    };
                    if (await store.registerIfAbsent(accepted.requestId, cancelled)) {
                      publish(cancelled);
                    }
                    return undefined;
                  }
                  const value: Outcome = {
                    requestId: accepted.requestId,
                    status: "running",
                    processToken,
                  };
                  if (!(await store.registerIfAbsent(accepted.requestId, value))) {
                    return undefined;
                  }
                  request = accepted;
                  activeSetups.set(setupKey(env, accepted.requestId), active);
                  publish(value);
                  return accepted;
                }
                return undefined;
              }),
            );
            if (!request) {
              return;
            }
            assertActive();
            await setup({
              requestId: request.requestId,
              signal: setupSignal,
              assertActive: assertSetupActive,
              report: (message) => {
                assertSetupActive();
                if (!message.trim() || message.length > 512) {
                  throw new Error(
                    "Setup progress must be a short, nonempty message from the active setup.",
                  );
                }
                active.message = message;
                publish({ requestId: request!.requestId, status: "running", processToken });
              },
            });
            closed = true;
            assertActive();
            await settle("completed");
          } catch (error) {
            closed = true;
            params.warn(
              `Plugin "${params.record.id}" installation setup did not finish: ${formatErrorMessage(error)}`,
            );
            if (request) {
              await settle(signal.aborted ? "cancelled" : "failed");
            }
          } finally {
            closed = true;
            lifetime.abort();
            if (request && activeSetups.get(setupKey(env, request.requestId)) === active) {
              activeSetups.delete(setupKey(env, request.requestId));
            }
          }
          async function settle(status: "completed" | "failed" | "cancelled") {
            const outcomes = setupStore(env);
            const current: PluginStateObservation<Outcome> = await outcomes.observe(
              request!.requestId,
            );
            if (
              current.value?.status !== "running" ||
              current.value.processToken !== processToken
            ) {
              return;
            }
            const value: Outcome = { requestId: request!.requestId, status, processToken };
            const result = await outcomes.compareAndApply(request!.requestId, current.comparison, {
              operation: "update",
              action: "set",
              value,
            });
            if (result.status !== "conflict") {
              publish(value);
            }
          }
        },
      });
    },
  };
}
