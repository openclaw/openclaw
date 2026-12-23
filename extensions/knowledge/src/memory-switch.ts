import { resolveEffectiveEnableState } from "openclaw/plugin-sdk/plugin-config-runtime";
import type {
  OpenClawPluginApi,
  OpenClawPluginServiceContextV2,
} from "openclaw/plugin-sdk/plugin-entry";
import { createNonExitingRuntime } from "openclaw/plugin-sdk/runtime-env";
import { defaultOptions, scribeSetup, setupPrompt, type MemorySource } from "./scribes-catalog.js";
import type { Stores } from "./stores.js";

export type ImportAgent = {
  id: string;
  status: "pending" | "importing" | "imported" | "failed";
  refusal?: string;
};
type Batch = { id: string; agents: (ImportAgent & { sources?: MemorySource[] })[] };
const unfinished = (agent: ImportAgent) =>
  agent.status === "pending" || agent.status === "importing";

export function registerMemorySwitch(api: OpenClawPluginApi, stores: Stores) {
  const id = api.pluginConfig?.memoryImportId;
  const key = "switch";
  const state = () =>
    api.runtime.state.openKeyedStoreV2<Batch>({
      namespace: "memory-import-progress",
      retention: "retained",
    });
  let batch: Batch | undefined;
  let service: OpenClawPluginServiceContextV2 | undefined;
  const status = () => ({
    agents:
      batch?.agents.map((agent) => ({
        id: agent.id,
        status: agent.status,
        refusal: agent.refusal,
      })) ?? [],
    unavailable: Boolean(service && !batch),
  });
  api.registerGatewayMethod?.(
    "knowledge.memoryImport.status",
    ({ respond }) => {
      respond(true, status());
    },
    { scope: "operator.admin" },
  );
  if (typeof id !== "string") {
    return undefined;
  }

  async function save(current: Batch) {
    try {
      await state().register(key, current);
      return true;
    } catch (error) {
      if (!service?.scheduler.signal.aborted) {
        for (const agent of current.agents) {
          if (unfinished(agent)) {
            agent.status = "failed";
          }
        }
        api.logger.warn(
          `Couldn’t save memory import progress: ${error instanceof Error ? error.name : "Error"}`,
        );
      }
      return false;
    } finally {
      if (service && !service.scheduler.signal.aborted) {
        service.gatewayEvents?.emit("memory_import", {}, { scope: "operator.admin" });
      }
    }
  }

  async function run() {
    const current = batch;
    const signal = service?.scheduler.signal;
    if (!current || !signal) {
      return;
    }
    for (const agent of current.agents) {
      if (signal.aborted || current !== batch) {
        return;
      }
      if (!unfinished(agent)) {
        continue;
      }
      const options = { sources: [...(agent.sources ?? defaultOptions("memory").sources)] };
      const message = setupPrompt(scribeSetup("memory", "once", options));
      agent.status = "importing";
      if (!(await save(current))) {
        return;
      }
      let complete = false;
      let refusal: string | undefined;
      try {
        await api.runtime.agent.runCommandFromIngress(
          {
            agentId: agent.id,
            message,
            deliver: false,
            allowModelOverride: false,
            abortSignal: signal,
            toolBindings: {
              knowledge_memory_import_progress: {
                requestId: id,
                selection: { kind: "memory", sources: options.sources },
                onResult: (success: boolean, reason?: string) => {
                  complete = success;
                  refusal ??= reason;
                },
              },
            },
          },
          createNonExitingRuntime(),
        );
      } catch (error) {
        if (!signal.aborted) {
          api.logger.warn(
            `Memory import failed for ${agent.id}: ${error instanceof Error ? error.name : "Error"}`,
          );
        }
      }
      if (signal.aborted || current !== batch) {
        return;
      }
      agent.status = complete ? "imported" : "failed";
      if (!complete && refusal) {
        agent.refusal = refusal;
      }
      await save(current);
    }
  }

  const load = async (owner: OpenClawPluginServiceContextV2, retry = false) => {
    if (batch?.agents.some(unfinished)) {
      return;
    }
    let saved = batch;
    if (!saved) {
      try {
        saved = await state().lookup(key);
      } catch (error) {
        api.logger.warn(
          `Couldn’t load memory import progress: ${error instanceof Error ? error.name : "Error"}`,
        );
        return;
      }
      if (owner.scheduler.signal.aborted || batch) {
        return;
      }
    }
    const roster = new Set(stores.agents());
    const previous = saved?.id === id ? saved.agents : undefined;
    let agents: Batch["agents"];
    if (previous) {
      agents = previous.filter((agent) => roster.has(agent.id));
    } else {
      const { resolveMemorySearchSourceConfig } =
        await import("openclaw/plugin-sdk/memory-core-host-runtime-core");
      const config = api.runtime.config.current({ clone: true });
      agents = Array.from(roster, (agentId) => {
        const options = defaultOptions("memory");
        const search = resolveMemorySearchSourceConfig(config, agentId);
        if (search.enabled && search.sources.includes("sessions")) {
          options.sources.push("sessions");
        }
        return { id: agentId, status: "pending", sources: options.sources };
      });
    }
    if (retry) {
      const agentIds = agents
        .filter((agent) => agent.status === "failed" && agent.sources?.includes("sessions"))
        .map((agent) => agent.id);
      if (agentIds.length) {
        const { admitMemoryHistoryImport } = await import("openclaw/plugin-sdk/memory-host-search");
        await admitMemoryHistoryImport({ requestId: id, agentIds });
      }
    }
    batch = { id, agents };
    if (retry) {
      for (const agent of agents) {
        if (agent.status === "failed") {
          agent.status = "pending";
          delete agent.refusal;
        }
      }
    }
    if (retry || previous?.length !== agents.length) {
      await save(batch);
    }
    if (retry) {
      resume();
    }
  };

  function resume() {
    if (batch?.agents.some(unfinished)) {
      service?.scheduler.schedule({ id: "knowledge-memory-import", delayMs: 0, run });
    }
  }

  api.on("gateway_start", resume);

  api.registerGatewayMethod(
    "knowledge.memoryImport.retry",
    async ({ respond }) => {
      if (service) {
        await load(service, true);
      }
      respond(true, status());
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "knowledge.memoryImport.switchBack",
    async ({ respond }) => {
      await api.runtime.config.mutateConfigFile({
        afterWrite: { mode: "auto" },
        mutate(config) {
          const plugins = config.plugins;
          const settings = plugins?.entries?.knowledge?.config;
          if (
            plugins?.slots?.memory !== "knowledge" ||
            !settings ||
            settings.memoryImportId !== id
          ) {
            throw new Error("The memory settings changed.");
          }
          plugins.slots.memory = "memory-core";
          const core = resolveEffectiveEnableState({
            id: "memory-core",
            origin: "bundled",
            rootConfig: config,
            channelIds: [],
          });
          if (!core.enabled) {
            throw new Error("Enable Memory Core before switching back.");
          }
          delete settings.memoryImportId;
        },
      });
      respond(true, {});
    },
    { scope: "operator.admin" },
  );

  return {
    async start(owner: OpenClawPluginServiceContextV2) {
      service = owner;
      await load(owner);
    },
    async stop() {
      service = undefined;
      batch = undefined;
      if (api.runtime.config.current().plugins?.slots?.memory !== "knowledge") {
        await state().register(key, { id, agents: [] });
      }
    },
  };
}
