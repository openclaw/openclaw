import assert from "node:assert/strict";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { upsertAuthProfileAsync } from "./auth-profiles/profiles.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES } from "./embedded-agent-runner/run/superseded-runtime-recovery.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { refreshPreparedModelRuntimeSnapshots } from "./prepared-model-runtime.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";

const model = "gpt-5.5";
const profileId = "openai:default";

function configWithModelName(base: OpenClawConfig, name: string): OpenClawConfig {
  const next = structuredClone(base);
  const openai = next.models?.providers?.openai;
  assert(openai);
  for (const entry of openai.models) {
    entry.name = name;
  }
  return next;
}

/**
 * A settle wake prepares its parent turn, then a configuration publication retires the account
 * catalog it captured before any model request. The turn must reprepare, not fail.
 */
async function runWithPublicationDuringPreparation(params: {
  republishEveryPreparation: boolean;
  modelOnlyPrompt?: string;
}) {
  return await withOpenClawTestState({ label: "superseded-preparation" }, async (state) => {
    await bindSessionMcpRuntimeTestScheduler();
    const sessionId = "superseded-preparation";
    await upsertAuthProfileAsync({
      profileId,
      credential: { type: "api_key", provider: "openai", key: "synthetic-profile-key" }, // pragma: allowlist secret
      agentDir: state.agentDir(),
    });
    writeTempPlugin({
      dir: state.path("plugins"),
      id: "preparation-proof",
      filename: "index.cjs",
      manifest: { activation: { onStartup: true } },
      body: 'module.exports = { id: "preparation-proof", register() {} };',
    });
    const config = cacheRunnerConfig({
      api: "openai-responses",
      provider: "openai",
      model,
      workspaceDir: state.workspaceDir,
      pluginId: "preparation-proof",
      pluginDir: state.path("plugins", "preparation-proof"),
      apiKey: "",
      input: ["text"],
      tools: [],
      modelSettings: { params: { transport: "sse" } },
      contextWindow: 131_072,
    });
    delete config.models!.providers!.openai!.apiKey;
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: state.workspaceDir,
      throwOnLoadError: true,
    });
    const target = {
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
    const host = getAiTransportHost();
    const requests: Array<Record<string, unknown>> = [];
    configureAiTransportHost({
      ...host,
      requiresManagedTransport: () => true,
      buildModelFetch: () => async (input, init) => {
        const payload: unknown = await new Request(input, init).json();
        assert(isRecord(payload));
        requests.push(payload);
        return providerResponse({
          api: "openai-responses",
          model,
          id: `response_${requests.length}`,
          messageId: `msg_${requests.length}`,
          text: "Children reported.",
          calls: [],
        }).response;
      },
    });
    let preparations = 0;
    const runId = `${sessionId}-wake`;
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "preparation-proof");
    try {
      const outcome = await runEmbeddedAgent({
        ...(params.modelOnlyPrompt
          ? { suppressNextUserMessagePersistence: true }
          : {
              userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                target: { ...target, sessionEntry: undefined },
                input: {
                  text: "Children finished.",
                  timestamp: 1,
                  idempotencyKey: `${runId}:user`,
                },
              }),
            }),
        preparedRunAdmission: admission,
        agentId: "main",
        sessionId,
        sessionKey: target.sessionKey,
        sessionTarget: target,
        agentDir: state.agentDir(),
        workspaceDir: state.workspaceDir,
        config,
        provider: "openai",
        model,
        authProfileId: profileId,
        authProfileIdSource: "user",
        agentHarnessRuntimeOverride: "openclaw",
        modelSelectionLocked: true,
        codeModeOverride: false,
        thinkLevel: "off",
        trigger: "user",
        runId,
        timeoutMs: 60_000,
        prompt: params.modelOnlyPrompt ?? "Children finished.",
        // Runtime admission has completed; attempt setup has not read the account catalog yet.
        onExecutionStarted: async () => {
          preparations += 1;
          if (preparations === 1 || params.republishEveryPreparation) {
            const next = configWithModelName(config, `GPT publication ${preparations}`);
            setRuntimeConfigSnapshot(next);
            await refreshPreparedModelRuntimeSnapshots(next, {
              gatewayLifecycle: true,
              catalogMode: "static",
            });
          }
        },
      }).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      );
      return { ...outcome, requests, preparations };
    } finally {
      admission.close();
      configureAiTransportHost(host);
      cleanupSessionResources(sessionId);
      clearEmbeddedSessionPromptStates([sessionId]);
      await clearActivePluginRegistry();
    }
  });
}

function userTexts(request: Record<string, unknown> | undefined): string[] {
  const input = Array.isArray(request?.input) ? request.input : [];
  return input.flatMap((item) => {
    if (!isRecord(item) || item.role !== "user") {
      return [];
    }
    const content = Array.isArray(item.content) ? item.content : [item.content];
    return content.flatMap((part) =>
      typeof part === "string"
        ? [part]
        : isRecord(part) && typeof part.text === "string"
          ? [part.text]
          : [],
    );
  });
}

it("reprepares when a publication retires the account catalog before the first request", async () => {
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
  });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(result?.payloads).toContainEqual(expect.objectContaining({ text: "Children reported." }));
  expect(preparations).toBe(2);
  expect(requests).toHaveLength(1);
  expect(userTexts(requests[0]).filter((text) => text.includes("Children finished."))).toHaveLength(
    1,
  );
}, 120_000);

it("still fails visibly when every preparation is superseded", async () => {
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: true,
  });
  expect(requests).toHaveLength(0);
  expect(preparations).toBe(MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES + 1);
  expect(error ?? result?.meta.error).toBeDefined();
}, 120_000);

it("resends an unsent model-only prompt instead of continuing from the transcript", async () => {
  const prompt = "Check the saved plan before replying.";
  const { result, error, requests, preparations } = await runWithPublicationDuringPreparation({
    republishEveryPreparation: false,
    modelOnlyPrompt: prompt,
  });
  expect(error).toBeUndefined();
  expect(result?.meta.error).toBeUndefined();
  expect(preparations).toBe(2);
  expect(requests).toHaveLength(1);
  expect(userTexts(requests[0]).filter((text) => text.includes(prompt))).toHaveLength(1);
}, 120_000);
