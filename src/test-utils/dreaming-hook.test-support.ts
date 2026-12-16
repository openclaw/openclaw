import fs from "node:fs/promises";
import path from "node:path";
import { onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { admitScheduledOccurrence } from "../cron/execution-context-admission.js";
import { prepareCronRunAdmission } from "../cron/run-admission.js";
import type { CronStoredJob } from "../cron/types.js";
import { createPluginStateKeyedStoreForTests } from "../plugin-sdk/plugin-state-test-runtime.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import {
  createPluginRuntimeMock,
  createPluginRegistry,
  createPluginRecord,
  disposePluginRegistryInstances,
} from "../plugin-sdk/plugin-test-runtime.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import type { OpenClawPluginApi } from "../plugins/types.js";
import { loadBundledPluginFacade } from "./bundled-plugin-public-surface.js";

export const DREAMING_TEST_PROMPT = "__openclaw_memory_core_short_term_promotion_dream__";
export const DREAMING_TEST_DECLARATION = "memory-core:memory-dreaming-promotion";

export async function createDreamingHookFixture(
  workspaceDir: string,
  complete: PluginRuntime["subagent"]["complete"],
) {
  const day = new Date().toISOString().slice(0, 10);
  await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
  await fs.writeFile(
    path.join(workspaceDir, "memory", `${day}.md`),
    "# Memory\n\n- Keep archive backups in encrypted cold storage.\n",
  );
  const config: OpenClawConfig = {
    agents: {
      defaults: { workspace: workspaceDir, model: "test-provider/model", timeoutSeconds: 900 },
      entries: { main: { workspace: workspaceDir } },
    },
    plugins: {
      entries: {
        "memory-core": {
          config: {
            dreaming: {
              enabled: true,
              timezone: "UTC",
              phases: {
                light: { enabled: true, lookbackDays: 2 },
                rem: { enabled: false },
                deep: { minScore: 1, minRecallCount: 100 },
              },
            },
          },
        },
      },
    },
  };
  const runtime = createPluginRuntimeMock();
  runtime.config.current = () => config;
  runtime.agent.resolveAgentTimeoutMs = () => 900_000;
  const on = vi.fn();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const owner = createPluginRegistry({
    runtime,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    activateGlobalSideEffects: false,
  });
  const record = createPluginRecord({ id: "memory-core" });
  owner.registry.plugins.push(record);
  onTestFinished(async () => {
    await disposePluginRegistryInstances(owner.registry);
  });
  const plugin = await loadBundledPluginFacade<{
    default: { register(api: OpenClawPluginApi): void };
  }>({ pluginId: "memory-core", artifactBasename: "index.js" });
  const lifecycle = owner.createApi(record, { config }).lifecycle;
  const openKeyedStore: PluginRuntime["state"]["openKeyedStore"] = (options) =>
    createPluginStateKeyedStoreForTests("memory-core", options);
  plugin.default.register(
    createTestPluginApi({
      id: "memory-core",
      config,
      on,
      logger,
      lifecycle,
      runtime: {
        ...runtime,
        state: {
          ...runtime.state,
          openKeyedStore,
        },
        subagent: {
          ...runtime.subagent,
          complete: async (request) =>
            request.extraSystemPrompt?.includes("You are keeping a dream diary")
              ? complete(request)
              : { text: "" },
        },
      },
    }),
  );
  const memory = await loadBundledPluginFacade<{
    configureMemoryCoreDreamingState(open: PluginRuntime["state"]["openKeyedStore"]): void;
  }>({ pluginId: "memory-core", artifactBasename: "api.js" });
  await lifecycle.runInBackgroundContext!(async () => {
    memory.configureMemoryCoreDreamingState(openKeyedStore);
  });
  const handler = on.mock.calls.find(([name]) => name === "before_agent_reply")?.[1];
  if (typeof handler !== "function") {
    throw new Error("Dreaming reply hook not registered");
  }
  return {
    config,
    handler,
    logger,
    readDreams: () =>
      fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf8").catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return "";
        }
        throw error;
      }),
  };
}

export async function prepareDreamingCronRun(params: {
  config: OpenClawConfig;
  runId: string;
  sessionKey?: string;
  assertCurrent?: () => void;
  job?: Partial<CronStoredJob>;
}) {
  const job = makeCronJob({
    id: "dreaming",
    declarationKey: DREAMING_TEST_DECLARATION,
    payload: { kind: "agentTurn", message: DREAMING_TEST_PROMPT },
    ...params.job,
  });
  const sessionKey = params.sessionKey ?? `agent:main:cron:${job.id}`;
  const occurrence = await admitScheduledOccurrence({
    cfg: params.config,
    job,
    agentId: "main",
    trigger: "cron",
  });
  try {
    const scheduledExecution = await occurrence.mint({
      cfg: params.config,
      agentId: "main",
      runId: params.runId,
      runSessionKey: sessionKey,
    });
    const onAdmitted = vi.fn();
    const admission = prepareCronRunAdmission({
      cfg: params.config,
      agentId: "main",
      runId: params.runId,
      sessionKey,
      jobId: job.id,
      deliveryAttemptFence: null,
      scheduledExecution,
      onAdmitted,
      assertSourceCurrent: params.assertCurrent,
    });
    return {
      ...admission,
      onAdmitted,
      release: () => {
        admission.close();
        occurrence.release();
      },
    };
  } catch (error) {
    occurrence.release();
    throw error;
  }
}
