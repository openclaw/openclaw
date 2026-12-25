import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import type { RunEntryCandidateOptions } from "./embedded-agent-runner/run-entry.types.js";
import type { EmbeddedRunAttemptResult } from "./embedded-agent-runner/run/types.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import type { ModelFallbackStepFields } from "./model-fallback-observation.js";
import type { ModelFallbackAvailability } from "./model-fallback.types.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

type Workspace = { agentDir: string; workspaceDir: string };

function embeddedParams(
  { agentDir, workspaceDir, runId, sessionKey }: Workspace & { runId: string; sessionKey: string },
  config: OpenClawConfig,
  sessionId = `session:${runId}`,
) {
  return {
    agentDir,
    workspaceDir,
    runId,
    sessionKey,
    sessionId,
    config,
    prompt: "hello",
    authProfileIdSource: "auto" as const,
    timeoutMs: 5_000,
  };
}

export async function createEmbeddedFallbackEntryRunner() {
  const { runEmbeddedAgent } = await import("./embedded-agent-runner/run.js");
  const { runEmbeddedAgentEntry } = await import("./embedded-agent-runner/run-entry.js");
  const { createModelRoutingTestAdmission } =
    await import("./test-helpers/model-routing-decision-e2e-fixtures.js");
  return async function runEmbeddedEntryFallback(
    workspace: Workspace,
    name: string,
    options: {
      trigger?: "cron";
      onCandidate?: (options: RunEntryCandidateOptions) => void;
      primaryProvider?: string;
      runPrimary?: (options: RunEntryCandidateOptions) => Promise<EmbeddedAgentRunResult>;
      runId?: string;
      sessionId?: string;
      timeoutMs?: number;
      config?: OpenClawConfig;
      fallbacksOverride?: string[];
      modelFallbackAvailability?: ModelFallbackAvailability;
      onFallbackStep?: (step: ModelFallbackStepFields) => void;
      behavior?: Parameters<typeof runEmbeddedAgentEntry>[0]["behavior"];
    } = {},
  ) {
    const { agentDir, workspaceDir } = workspace;
    const { fallbacksOverride, modelFallbackAvailability, onFallbackStep } = options;
    const primaryProvider = options.primaryProvider ?? "openai";
    const runId = options.runId ?? `run:${name}`;
    const sessionKey = `agent:test:${name}`;
    const cfg = options.config ?? makeModelFallbackConfig();
    setRuntimeConfigSnapshot(cfg, cfg);
    const sessionId = options.sessionId ?? `session:${runId}`;
    const preparedRunAdmission = createModelRoutingTestAdmission({
      cfg: { ...cfg, logging: { audit: { executionIdentity: true } } },
      runId,
      boundary: "model-fallback-e2e",
    });
    try {
      return await runEmbeddedAgentEntry({
        selection: {
          cfg,
          provider: primaryProvider,
          model: "mock-1",
          agentDir,
          manifestPlugins: [],
          fallbacksOverride,
        },
        identity: { runId, agentId: "test", sessionId, sessionKey },
        harness: {
          workspaceDir,
          sessionKey,
          preparation: { kind: "direct" },
          resolveRuntimeOverride: () => undefined,
        },
        behavior: options.behavior ?? { kind: "maintenance" },
        sessionOverride: { kind: "preserve" },
        onFallbackStep,
        runCandidate: (provider, model, attemptOptions) => {
          options.onCandidate?.(attemptOptions);
          if (provider === primaryProvider && options.runPrimary) {
            return options.runPrimary(attemptOptions);
          }
          return runEmbeddedAgent({
            ...embeddedParams({ ...workspace, runId, sessionKey }, cfg, sessionId),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            preparedRunAdmission,
            trigger: options.trigger,
            ...(modelFallbackAvailability ? { modelFallbackAvailability } : {}),
            provider,
            model,
            modelRoutingProvenance: attemptOptions.modelRoutingProvenance,
            isFinalFallbackAttempt: attemptOptions.isFinalFallbackAttempt,
            modelWorkState: attemptOptions.modelWorkState,
            contextEngineLogicalTurnLease: attemptOptions.contextEngineLogicalTurnLease,
            onContextEngineTurnCandidate: attemptOptions.onContextEngineTurnCandidate,
          });
        },
      });
    } finally {
      preparedRunAdmission.close();
    }
  };
}

export function makeModelFallbackConfig(primaryProvider = "openai"): OpenClawConfig {
  const apiKeyField = ["api", "Key"].join("");
  const provider = (id: string, model: string, name: string) => ({
    api: "openai-responses" as const,
    [apiKeyField]: `${id}-test-key`, // pragma: allowlist secret
    baseUrl: `https://example.com/${id}`,
    models: [
      modelDefinition(model, { name, reasoning: false, contextWindow: 16_000, maxTokens: 2048 }),
    ],
  });
  return {
    agents: {
      defaults: {
        model: {
          primary: `${primaryProvider}/mock-1`,
          fallbacks: ["groq/mock-2"],
        },
      },
      entries: { test: {} },
    },
    models: {
      providers: {
        [primaryProvider]: provider(primaryProvider, "mock-1", "Mock 1"),
        groq: provider("groq", "mock-2", "Mock 2"),
      },
    },
  } satisfies OpenClawConfig;
}

export async function withModelFallbackWorkspace<T>(
  fn: (ctx: { agentDir: string; workspaceDir: string }) => Promise<T>,
): Promise<T> {
  const root = await fs.realpath(
    // openclaw-temp-dir: allow callback-owned roots must match canonical agent database paths
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-model-fallback-")),
  );
  const agentDir = path.join(root, "agents", "test", "agent");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  try {
    return await fn({ agentDir, workspaceDir });
  } finally {
    clearRuntimeConfigSnapshot();
    await closeOpenClawAgentDatabasesAsync(root);
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function readFallbackUsageStats(agentDir: string) {
  return ensureAuthProfileStore(agentDir, { syncExternalCli: false }).usageStats ?? {};
}

export async function writeFallbackMultiProfileAuthStore(
  agentDir: string,
  options?: { openAiProfileCount?: 2 | 3 },
) {
  const includeThirdOpenAiProfile = options?.openAiProfileCount !== 2;
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "openai:p1": { type: "api_key", provider: "openai", key: "sk-openai-1" },
        "openai:p2": { type: "api_key", provider: "openai", key: "sk-openai-2" },
        ...(includeThirdOpenAiProfile
          ? { "openai:p3": { type: "api_key" as const, provider: "openai", key: "placeholder" } }
          : {}),
        "groq:p1": { type: "api_key", provider: "groq", key: "sk-groq" },
      },
      usageStats: {
        "openai:p1": { lastUsed: 1 },
        "openai:p2": { lastUsed: 2 },
        ...(includeThirdOpenAiProfile ? { "openai:p3": { lastUsed: 3 } } : {}),
        "groq:p1": { lastUsed: 4 },
      },
    },
    agentDir,
  );
}

export const RATE_LIMIT_ERROR_MESSAGE = "rate limit exceeded";

export type EmbeddedAttemptParams = {
  provider: string;
  modelId?: string;
  authProfileId?: string;
};

export function makeFallbackSuccessAttempt(): EmbeddedRunAttemptResult {
  return makeEmbeddedRunnerAttempt({
    assistantTexts: ["fallback ok"],
    lastAssistant: buildEmbeddedRunnerAssistant({
      provider: "groq",
      model: "mock-2",
      stopReason: "stop",
      content: [{ type: "text", text: "fallback ok" }],
    }),
  });
}
