import { normalizeCronJobCreate, normalizeCronJobPatch } from "../cron/normalize.js";
import { createScheduledGatewayRunner } from "../gateway/scheduled-run-gateway-context.js";
import type { GatewayCronServiceContract } from "../gateway/server-cron-contract.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginRuntimeCapabilityLease } from "./capability-lease.js";
import type { PluginHookGatewayCronService } from "./hook-gateway.types.js";
import type { OpenClawPluginServiceContext } from "./plugin-registration.types.js";
import type { PluginRegistry } from "./registry-types.js";

type PluginServiceCron = NonNullable<
  ReturnType<NonNullable<OpenClawPluginServiceContext["getCron"]>>
>;

export type PluginServiceCronHost = Pick<
  GatewayCronServiceContract,
  | Exclude<keyof PluginHookGatewayCronService, "isEnabled">
  | "status"
  | "enqueueRun"
  | "readEventSources"
  | "runEvent"
  | "getJob"
>;

export function resolvePluginCronEventSourceValidator(
  registry: PluginRegistry | undefined,
  source: string,
) {
  if (!registry?.plugins.some((plugin) => plugin.id === source && plugin.status === "loaded")) {
    return undefined;
  }
  const services = registry.services.filter((registration) => registration.pluginId === source);
  if (services.length === 0) {
    return undefined;
  }
  return (options: Record<string, unknown>) => {
    try {
      for (const { service } of services) {
        service.assertEventSourceOptions?.(structuredClone(options));
      }
    } catch (error) {
      throw new TypeError(`Invalid ${source} event options: ${formatErrorMessage(error)}`, {
        cause: error,
      });
    }
  };
}

export function createPluginServiceCronGetter(params: {
  getCron: () => PluginServiceCronHost | null | undefined;
  lease: PluginRuntimeCapabilityLease;
  isStopping: () => boolean;
  pluginId: string;
  resolveGatewayContext?: GatewayContextResolver;
}): () => PluginServiceCron | undefined {
  const runScheduled = createScheduledGatewayRunner(params.resolveGatewayContext);
  let current: { cron: PluginServiceCronHost; service: PluginServiceCron } | undefined;
  const assertServiceActive = () => {
    params.lease.assertActive("cron scheduler");
    if (params.isStopping()) {
      throw new Error("Plugin service cron scheduler is stopping");
    }
  };
  return () => {
    assertServiceActive();
    const cron = params.getCron();
    if (!cron) {
      return undefined;
    }
    if (current?.cron === cron) {
      return current.service;
    }
    const commitGuard = () => {
      assertServiceActive();
      if (params.getCron() !== cron) {
        throw new Error("Plugin service cron scheduler was replaced");
      }
    };
    // A retained handle owns one scheduler. Recheck at the store lock, not only
    // before awaiting it, so replacement cannot admit an old queued write.
    const service: PluginServiceCron = {
      readEventSources: async () => {
        commitGuard();
        const sources = await cron.readEventSources(params.pluginId);
        commitGuard();
        return sources;
      },
      runEvent: async (id, input) => {
        commitGuard();
        const initialJob = cron.getJob(id);
        if (
          !initialJob ||
          initialJob.schedule.kind !== "event" ||
          initialJob.schedule.source !== params.pluginId ||
          initialJob.state.sourceIdentity !== input.sourceIdentity
        ) {
          return { kind: "invalidated" };
        }
        const { assertCurrent, ...event } = input;
        const assertSource = () => {
          commitGuard();
          const job = cron.getJob(id);
          if (
            !job ||
            job.schedule.kind !== "event" ||
            job.schedule.source !== params.pluginId ||
            job.state.sourceIdentity !== input.sourceIdentity
          ) {
            throw new Error("Plugin automation event source is no longer current");
          }
          assertCurrent();
        };
        return await runScheduled(() => cron.runEvent(id, { ...event, commitGuard: assertSource }));
      },
      enqueueRun: async (id, mode) => {
        commitGuard();
        return await runScheduled(() => cron.enqueueRun(id, mode, { commitGuard }));
      },
      isEnabled: async () => {
        commitGuard();
        const { enabled } = await cron.status();
        commitGuard();
        return enabled;
      },
      list: async (opts) => {
        commitGuard();
        const jobs = await cron.list(opts);
        commitGuard();
        return jobs;
      },
      add: async (input) => {
        commitGuard();
        const normalized = normalizeCronJobCreate(input);
        if (!normalized) {
          throw new Error("Plugin service cron create input is invalid");
        }
        return await cron.add(normalized, { commitGuard });
      },
      update: async (id, patch) => {
        commitGuard();
        const normalized = normalizeCronJobPatch(patch);
        if (!normalized) {
          throw new Error("Plugin service cron update input is invalid");
        }
        return await cron.update(id, normalized, { commitGuard });
      },
      remove: async (id) => {
        commitGuard();
        return await cron.remove(id, { commitGuard });
      },
      removeStaleJobFamily: async (family) => {
        commitGuard();
        return await cron.removeStaleJobFamily(family, { commitGuard });
      },
    };
    current = { cron, service };
    return service;
  };
}
