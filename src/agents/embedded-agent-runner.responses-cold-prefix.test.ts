import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createJwt } from "../../packages/ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import {
  assertStableProviderPrefix,
  omitResponsesReplayEnvelopes,
  snapshotProviderPrefix,
} from "../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { labelRuntimeContextText } from "../llm/types.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { upsertAuthProfileAsync } from "./auth-profiles/profiles.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { cacheRunnerConfig, providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "./embedded-agent-runner/session-prompt-update.js";
import {
  GPT5_BEHAVIOR_CONTRACT,
  GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
} from "./gpt5-prompt-overlay.js";
import { prepareInternalSessionEffectsSession } from "./internal-session-effects.js";
import { writeTempPlugin } from "./test-helpers/temp-plugin-extension-fixtures.js";

function responseMessage(id: string, text: string) {
  const content = [{ type: "output_text", text, annotations: [] }];
  return { type: "message", id, role: "assistant", status: "completed", content };
}

it.each([
  "healthy",
  "legacy",
  "recovered",
  "snapshot-recovered",
  "failed-repair",
  "deferred",
  "deferred-internal",
  "deferred-after-tool",
  "deferred-exhausted",
  "deferred-delivered",
] as const)(
  "preserves Responses replay across a cold runner reopen (%s)",
  async (mode) => {
    const conflictingReplay = mode !== "healthy" && mode !== "legacy";
    const deferred = mode.startsWith("deferred");
    const unsafe = mode === "deferred-after-tool";
    const exhausted = mode === "deferred-exhausted";
    const delivered = mode === "deferred-delivered";
    await withOpenClawTestState({ label: "responses-cold-prefix" }, async (state) => {
      const sessionId = "responses-cold-prefix";
      const sessionKey = "agent:main:" + sessionId;
      const model = "gpt-5-cold-prefix-fixture";
      const effectsFile = state.path("tool-effects.txt");
      const pluginDir = state.path("plugins", "cache-proof");
      writeTempPlugin({
        dir: state.path("plugins"),
        id: "cache-proof",
        filename: "index.cjs",
        manifest: {
          activation: { onStartup: true },
          contracts: { tools: ["cache_probe"] },
        },
        body: `module.exports = { id: "cache-proof", register(api) {
      api.registerTool({ name: "cache_probe", label: "Cache probe", description: "Return a synthetic record.", parameters: { type: "object", properties: {} }, execute: async () => { require("node:fs").appendFileSync(${JSON.stringify(effectsFile)}, "effect\\n"); return { content: [{ type: "text", text: "synthetic tool result" }] }; } });
    }};`,
      });
      const config = cacheRunnerConfig({
        api: "openai-responses",
        provider: "openai",
        model,
        workspaceDir: state.workspaceDir,
        pluginId: "cache-proof",
        pluginDir,
        apiKey: "synthetic-proof",
        input: ["text"],
        tools: ["cache_probe"],
        modelSettings: { params: { transport: "sse", cacheRetention: "short" } },
      });
      const configuredModel = config.models?.providers?.openai?.models[0];
      assert(configuredModel);
      configuredModel.reasoning = true;
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await loadAndActivateRootPluginRegistry({
        config,
        workspaceDir: state.workspaceDir,
        throwOnLoadError: true,
      });
      const sessionTarget = {
        agentId: "main",
        sessionId,
        sessionKey,
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      await upsertSessionEntryCore(sessionTarget, { sessionId, updatedAt: 1 });
      const host = getAiTransportHost();
      const logInfo = vi.fn();
      const requests: Array<Record<string, unknown>> = [];
      const prefixes: ReturnType<typeof snapshotProviderPrefix>[] = [];
      const history = new Map<string, unknown[]>();
      let turnRequests = 0;
      let conflicts = 0;
      configureAiTransportHost({
        ...host,
        logInfo,
        buildModelFetch: () => async (input, init) => {
          const body = await new Request(input, init).text();
          const payload: unknown = JSON.parse(body);
          assert(isRecord(payload) && Array.isArray(payload.input));
          // The normalized replay comparison sorts object keys. Check the actual
          // tool bytes at both full requests so a reordered schema cannot hide.
          if (mode === "healthy" && (requests.length === 0 || requests.length === 3)) {
            const first = requests[0] ?? payload;
            assert(Array.isArray(first.tools));
            expect(first.tools.filter(isRecord).map((tool) => tool.name)).toContain("cache_probe");
            expect(body).toContain(`"tools":${JSON.stringify(first.tools)}`);
          }
          const inherited =
            typeof payload.previous_response_id === "string"
              ? history.get(payload.previous_response_id)
              : [];
          assert(inherited);
          const effectiveInput = [...inherited, ...payload.input];
          requests.push(payload);
          if (
            conflictingReplay &&
            ((mode === "failed-repair" && requests.length === 5) ||
              (unsafe && requests.length === 5) ||
              (exhausted && requests.length === 5) ||
              payload.input.some((value) => {
                const item = value as Record<string, unknown>;
                return !unsafe && item.encrypted_content === "encrypted_response_1";
              }))
          ) {
            conflicts++;
            if (deferred || mode === "snapshot-recovered") {
              const item = responseMessage("msg_partial", "Already started.");
              const events = [
                ...(deferred
                  ? [
                      { type: "response.output_item.added", item, output_index: 0 },
                      {
                        type: "response.output_text.delta",
                        item_id: item.id,
                        output_index: 0,
                        content_index: 0,
                        delta: "Already started.",
                      },
                    ]
                  : []),
                {
                  type: "response.failed",
                  response: {
                    id: "resp_failed",
                    status: "failed",
                    output: [item],
                    error: { code: "item_conflict", message: "Stored item content differs." },
                  },
                },
              ];
              return new Response(
                events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return Response.json(
              { error: { code: "item_conflict", message: "Stored item content differs." } },
              { status: 400 },
            );
          }
          prefixes.push(
            snapshotProviderPrefix(
              "openai-responses",
              JSON.parse(
                stableStringify({
                  ...payload,
                  input: omitResponsesReplayEnvelopes(effectiveInput),
                }),
              ),
            ),
          );
          const id = "response_" + requests.length;
          const output: Array<Record<string, unknown>> = [
            {
              type: "reasoning",
              id: "rs_" + id,
              summary: [],
              encrypted_content: "encrypted_" + id,
            },
            ++turnRequests < 3
              ? {
                  type: "function_call",
                  id: "fc_" + id,
                  call_id: "call_" + id,
                  name: "cache_probe",
                  arguments: requests.length === 1 && mode !== "legacy" ? "{ }" : "{}",
                }
              : responseMessage("msg_" + id, "synthetic answer"),
          ];
          if (requests.length === 1) {
            output.unshift(responseMessage("msg_empty", ""));
          }
          history.set(id, [...effectiveInput, ...output]);
          const events = [
            ...output.flatMap((item, output_index) => [
              { type: "response.output_item.added", output_index, item },
              { type: "response.output_item.done", output_index, item },
            ]),
            {
              type: "response.completed",
              response: {
                id,
                status: "completed",
                output,
                usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 },
              },
            },
          ];
          return new Response(
            events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      try {
        for (let turn = 1; turn <= (conflictingReplay ? 3 : 2); turn++) {
          turnRequests = 0;
          const deliveredBlocks: string[] = [];
          if (turn > 1) {
            clearEmbeddedSessionPromptStates([sessionId]);
            await closeOpenClawAgentDatabasesAsync(state.stateDir);
            cleanupSessionResources(sessionId);
          }
          const runId = sessionId + "-" + turn;
          const admission = prepareSystemAgentRunAdmission(
            config,
            runId,
            "main",
            "cold-prefix-proof",
          );
          const target =
            mode === "deferred-internal" && turn === 3
              ? await prepareInternalSessionEffectsSession({
                  agentId: "main",
                  runId,
                  source: sessionTarget,
                  storePath: sessionTarget.storePath,
                  cwd: state.workspaceDir,
                })
              : sessionTarget;
          const recorder = createUserTurnTranscriptRecorder({
            target: { ...target, sessionEntry: undefined },
            input: {
              text: "visible turn " + turn,
              timestamp: turn,
              idempotencyKey: runId + ":user",
            },
          });
          try {
            const run = runEmbeddedAgent({
              userTurnTranscriptRecorder: recorder,
              preparedRunAdmission: admission,
              agentId: "main",
              sessionId: target.sessionId,
              sessionKey: target.sessionKey,
              sessionTarget: target,
              agentDir: state.agentDir(),
              workspaceDir: state.workspaceDir,
              config,
              provider: "openai",
              model,
              agentHarnessRuntimeOverride: "openclaw",
              modelSelectionLocked: true,
              codeModeOverride: false,
              thinkLevel: "off",
              toolsAllow: ["cache_probe"],
              runId,
              timeoutMs: 60000,
              prompt: "visible turn " + turn,
              ...(delivered
                ? {
                    blockReplyChunking: { minChars: 1, maxChars: 16 },
                    onBlockReply: async (payload: { text?: string }) => {
                      if (payload.text) {
                        deliveredBlocks.push(payload.text);
                      }
                    },
                    resolveReplyDelivery: async () =>
                      deliveredBlocks.length ? ("delivered" as const) : ("missing" as const),
                  }
                : {}),
            });
            if (mode === "failed-repair" && turn === 2) {
              await expect(run).rejects.toMatchObject({ code: "item_conflict" });
            } else if ((unsafe || exhausted || delivered) && turn === 2) {
              if (delivered) {
                await run;
                expect(deliveredBlocks.join(" ")).toContain("Already started.");
              }
              expect((await run).meta.error).toMatchObject({ code: "item_conflict" });
              if (delivered) {
                expect(deliveredBlocks.join(" ")).not.toContain("synthetic answer");
              } else {
                expect((await run).payloads).toContainEqual(
                  expect.objectContaining({ isError: true }),
                );
              }
            } else {
              expect((await run).meta.error).toBeUndefined();
              if (delivered) {
                expect(deliveredBlocks.join(" ")).toContain("synthetic answer");
              } else {
                expect((await run).payloads).toContainEqual(
                  expect.objectContaining({ text: "synthetic answer" }),
                );
              }
            }
            expect(requests).toHaveLength(
              delivered
                ? [3, 4, 7][turn - 1]!
                : unsafe || exhausted || mode === "failed-repair"
                  ? [3, 5, 8][turn - 1]!
                  : turn * 3 + (conflictingReplay && turn > 1 ? 1 : 0),
            );
            expect(readFileSync(effectsFile, "utf8").trim().split("\n")).toHaveLength(
              unsafe
                ? [2, 3, 5][turn - 1]!
                : exhausted || delivered || mode === "failed-repair"
                  ? [2, 2, 4][turn - 1]!
                  : turn * 2,
            );
          } finally {
            admission.close();
          }
        }
        expect(requests[1]?.previous_response_id).toBe("response_1");
        expect(requests[3]?.previous_response_id).toBeUndefined();
        if (!conflictingReplay) {
          expect(requests[3]?.input).toContainEqual(
            expect.objectContaining({
              type: "function_call",
              call_id: "call_response_1",
              arguments: mode === "legacy" ? "{}" : "{ }",
            }),
          );
        }
        expect(conflicts).toBe(
          mode === "failed-repair" || exhausted ? 2 : conflictingReplay ? 1 : 0,
        );
        if (deferred) {
          expect(logInfo).toHaveBeenCalledWith(
            "openai-transport",
            expect.stringMatching(/item_conflict_recovery .* outcome=deferred/),
            undefined,
          );
          expect(logInfo).toHaveBeenCalledWith(
            "openai-transport",
            expect.stringMatching(/item_conflict_recovery .* outcome=recovered/),
            undefined,
          );
        }
        for (let index = unsafe ? 5 : conflictingReplay ? 4 : 1; index < prefixes.length; index++) {
          if (mode === "deferred-internal" && index === 6) {
            continue;
          }
          assertStableProviderPrefix(prefixes[index - 1]!, prefixes[index]!, {
            label: "request " + (index + 1),
          });
        }
      } finally {
        configureAiTransportHost(host);
        cleanupSessionResources(sessionId);
        clearEmbeddedSessionPromptStates([sessionId]);
        await clearActivePluginRegistry();
      }
    });
  },
  120000,
);

it.each([
  {
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "synthetic-proof",
  },
  {
    varyStyle: true,
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "synthetic-proof",
  },
  {
    api: "openai-chatgpt-responses",
    provider: "openai",
    baseUrl: "https://chatgpt.com/backend-api",
    apiKey: undefined,
  },
  {
    api: "azure-openai-responses",
    provider: "azure-openai-responses",
    baseUrl: "https://synthetic.openai.azure.com/openai/v1",
    apiKey: "synthetic-azure-key", // pragma: allowlist secret
  },
] as const)(
  "preserves cache identity across $api turns (case %#)",
  async (scenario) => {
    const { api, provider, baseUrl, apiKey } = scenario;
    const varyStyle = "varyStyle" in scenario;
    await withOpenClawTestState({ label: `responses-family-${api}` }, async (state) => {
      await bindSessionMcpRuntimeTestScheduler();
      const sessionId = `responses-family-${api}`;
      const model = "gpt-5.5";
      const alternate = "gpt-5.4";
      const switched = api === "openai-responses" && !varyStyle;
      const styles = [
        { personality: "friendly" },
        { personality: "off", update: "## Interaction Style\n(removed)" },
        { personality: "off" },
        {
          personality: "on",
          update: `${GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY}\n(Placed after the opening text.)`,
        },
        { personality: undefined },
      ] as const;
      const models = varyStyle
        ? styles.map(() => model)
        : switched
          ? [model, alternate, alternate, model]
          : [model, model];
      if (!apiKey) {
        await upsertAuthProfileAsync({
          profileId: "openai:chatgpt",
          credential: {
            type: "oauth",
            provider: "openai",
            access: createJwt(),
            refresh: "synthetic-refresh",
            expires: Date.now() + 3_600_000,
            accountId: "acct-1",
          },
          agentDir: state.agentDir(),
        });
      }
      writeTempPlugin({
        dir: state.path("plugins"),
        id: "cache-proof",
        filename: "index.cjs",
        manifest: {
          activation: { onStartup: true },
          ...(varyStyle ? { contracts: { tools: ["cache_probe"] } } : {}),
        },
        body: varyStyle
          ? `module.exports = { id: "cache-proof", register(api) {
  api.registerTool({
    name: "cache_probe", label: "Cache probe", description: "Return a synthetic record.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] })
  });
} };`
          : 'module.exports = { id: "cache-proof", register() {} };',
      });
      const baseConfig = cacheRunnerConfig({
        api: api as never,
        provider,
        model,
        workspaceDir: state.workspaceDir,
        pluginId: "cache-proof",
        pluginDir: state.path("plugins", "cache-proof"),
        apiKey: apiKey ?? "",
        input: ["text"],
        tools: varyStyle ? ["cache_probe"] : [],
        modelSettings: { params: { transport: "sse", cacheRetention: "short" } },
        contextWindow: 131_072,
      });
      const providerConfig = baseConfig.models!.providers![provider]!;
      providerConfig.baseUrl = baseUrl;
      if (switched) {
        const original = providerConfig.models[0];
        assert(original);
        providerConfig.models.push({ ...original, id: alternate, name: alternate });
        const ref = `${provider}/${alternate}`;
        baseConfig.agents!.defaults!.models![ref] = {
          params: { transport: "sse", cacheRetention: "short" },
        };
        baseConfig.agents!.entries!.main!.models = {
          [ref]: { params: { cacheRetention: "long" } },
        };
      }
      if (!apiKey) {
        delete providerConfig.apiKey;
      }
      baseConfig.plugins!.allow = ["openai", "cache-proof"];
      await state.writeConfig(baseConfig);
      setRuntimeConfigSnapshot(baseConfig);
      await loadAndActivateRootPluginRegistry({
        config: baseConfig,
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
      const prefixes: ReturnType<typeof snapshotProviderPrefix>[] = [];
      const history = new Map<string, unknown[]>();
      const styleInputs: unknown[][] = [];
      configureAiTransportHost({
        ...host,
        requiresManagedTransport: () => true,
        buildModelFetch: () => async (input, init) => {
          const bytes = await new Request(input, init).text();
          const payload: unknown = JSON.parse(bytes);
          assert(isRecord(payload) && Array.isArray(payload.input));
          if (varyStyle) {
            const first = requests[0] ?? payload;
            assert(Array.isArray(first.tools));
            expect(first.tools.filter(isRecord).map((tool) => tool.name)).toContain("cache_probe");
            expect(bytes).toContain(`"tools":${JSON.stringify(first.tools)}`);
          }
          requests.push(payload);
          const inherited =
            typeof payload.previous_response_id === "string"
              ? history.get(payload.previous_response_id)
              : [];
          assert(inherited);
          const effectiveInput = [...inherited, ...payload.input];
          if (varyStyle) {
            expect(
              /## Interaction Style|<persona_latch>/.test(
                JSON.stringify(
                  effectiveInput.filter(
                    (item) => !JSON.stringify(item).includes("System prompt update."),
                  ),
                ),
              ),
              "style text appears only inside instruction updates",
            ).toBe(false);
            styleInputs.push(effectiveInput);
          }
          prefixes.push(
            snapshotProviderPrefix(
              "openai-responses",
              JSON.parse(
                stableStringify({
                  ...payload,
                  input: omitResponsesReplayEnvelopes(effectiveInput),
                }),
              ),
            ),
          );
          const id = `response_${requests.length}`;
          const { response, output } = providerResponse({
            api: "openai-responses",
            model: models[requests.length - 1]!,
            id,
            messageId: `msg_${requests.length}`,
            text: `answer ${requests.length}`,
            calls: [],
          });
          history.set(id, [...effectiveInput, ...output]);
          return response;
        },
      });
      try {
        for (const [index, selectedModel] of models.entries()) {
          const turn = index + 1;
          const config = varyStyle ? structuredClone(baseConfig) : baseConfig;
          if (varyStyle) {
            const personality = styles[index]?.personality;
            if (personality) {
              // The disabled style must persist across reopening and a change of key spelling.
              const key = index === 1 ? "OpenAI" : "openai";
              config.plugins!.entries![key] = { config: { personality } };
            }
            // Reopen from persisted state while style is disabled. The replay must keep both turns.
            if (index === 2) {
              clearEmbeddedSessionPromptStates([sessionId]);
              await closeOpenClawAgentDatabasesAsync(state.stateDir);
              cleanupSessionResources(sessionId);
            }
            await state.writeConfig(config);
            setRuntimeConfigSnapshot(config);
          }
          const runId = `${sessionId}-${turn}`;
          const admission = prepareSystemAgentRunAdmission(config, runId, "main", "cache-proof");
          try {
            const result = await runEmbeddedAgent({
              userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                target: { ...target, sessionEntry: undefined },
                input: { text: `turn ${turn}`, timestamp: turn, idempotencyKey: `${runId}:user` },
              }),
              preparedRunAdmission: admission,
              agentId: "main",
              sessionId,
              sessionKey: target.sessionKey,
              sessionTarget: target,
              agentDir: state.agentDir(),
              workspaceDir: state.workspaceDir,
              config,
              provider,
              model: selectedModel,
              agentHarnessRuntimeOverride: "openclaw",
              modelSelectionLocked: true,
              codeModeOverride: false,
              ...(varyStyle ? { toolsAllow: ["cache_probe"] } : {}),
              thinkLevel: "off",
              runId,
              timeoutMs: 60_000,
              prompt: `turn ${turn}`,
            });
            expect(result.meta.error).toBeUndefined();
            expect(requests).toHaveLength(turn);
          } finally {
            admission.close();
          }
        }
        const keys = requests.map((request) => request.prompt_cache_key);
        const [cacheKey, otherKey] = keys;
        if (varyStyle) {
          const friendly = requests[0]?.instructions;
          assert(typeof friendly === "string");
          const style = GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY;
          expect(friendly.split(style)).toHaveLength(2);
          expect(friendly.split(GPT5_BEHAVIOR_CONTRACT)).toHaveLength(2);
          expect(cacheKey).toMatch(/^openclaw-[0-9a-f]{32}$/);
          expect(keys).toEqual(styles.map(() => cacheKey));
          expect(requests[2]?.previous_response_id).toBeUndefined();
          const expectedStyleHistory: Array<{ role: string; text: unknown }> = [];
          for (const [index, step] of styles.entries()) {
            const turn = index + 1;
            const messages = styleInputs[index]!.filter(isRecord).map(({ role, content }) => ({
              role,
              text: Array.isArray(content)
                ? content
                    .filter(isRecord)
                    .map((part) => part.text)
                    .join("\n")
                : content,
            }));
            if (turn > 1) {
              expectedStyleHistory.push({ role: "assistant", text: `answer ${turn - 1}` });
            }
            expectedStyleHistory.push({
              role: "user",
              text: expect.stringContaining(`turn ${turn}`),
            });
            if ("update" in step) {
              expectedStyleHistory.push({
                role: "system",
                text: labelRuntimeContextText(`${SYSTEM_PROMPT_UPDATE_HEADER}\n\n${step.update}`),
              });
            }
            expect(
              messages.filter(
                ({ role, text }) =>
                  role === "user" ||
                  role === "assistant" ||
                  (typeof text === "string" && text.includes("System prompt update.")),
              ),
              `effective wire history at personality turn ${turn}`,
            ).toEqual(expectedStyleHistory);
            expect(
              requests[index]?.instructions === friendly,
              `pinned instructions at turn ${index + 1}`,
            ).toBe(true);
            if (index > 0) {
              assertStableProviderPrefix(prefixes[index - 1]!, prefixes[index]!, {
                label: `personality turn ${index + 1}`,
              });
            }
          }
          expect(JSON.stringify(requests[1]?.input)).not.toContain(
            JSON.stringify(style).slice(1, 80),
          );
          return;
        }
        if (switched) {
          expect(requests.map((request) => request.model)).toEqual(models);
          expect(cacheKey).toMatch(/^openclaw-[0-9a-f]{32}$/);
          expect(otherKey).toMatch(/^openclaw-[0-9a-f]{32}$/);
          expect(otherKey).not.toBe(cacheKey);
          expect(keys).toEqual([cacheKey, otherKey, otherKey, cacheKey]);
          expect(requests.map((request) => request.prompt_cache_retention)).toEqual([
            undefined,
            "24h",
            "24h",
            undefined,
          ]);
          for (const request of requests) {
            expect(request).not.toHaveProperty("prompt_cache_options");
          }
          assertStableProviderPrefix(prefixes[1]!, prefixes[2]!, {
            label: "same model after switch",
          });
          return;
        }
        if (api === "azure-openai-responses") {
          expect(cacheKey).toBeUndefined();
        } else {
          expect(cacheKey).toMatch(/^openclaw-[0-9a-f]{32}$/);
        }
        expect(keys).toEqual([cacheKey, cacheKey]);
        assertStableProviderPrefix(prefixes[0]!, prefixes[1]!, { label: `${api} turn 2` });
      } finally {
        configureAiTransportHost(host);
        cleanupSessionResources(sessionId);
        clearEmbeddedSessionPromptStates([sessionId]);
        await clearActivePluginRegistry();
      }
    });
  },
  120_000,
);

it("gives two new sessions with the same config one cache key and one prefix", async () => {
  await withOpenClawTestState({ label: "responses-shared-session-prefix" }, async (state) => {
    await bindSessionMcpRuntimeTestScheduler();
    const model = "gpt-5.5";
    writeTempPlugin({
      dir: state.path("plugins"),
      id: "cache-proof",
      filename: "index.cjs",
      manifest: { activation: { onStartup: true } },
      body: 'module.exports = { id: "cache-proof", register() {} };',
    });
    const config = cacheRunnerConfig({
      api: "openai-responses",
      provider: "openai",
      model,
      workspaceDir: state.workspaceDir,
      pluginId: "cache-proof",
      pluginDir: state.path("plugins", "cache-proof"),
      apiKey: "synthetic-proof",
      input: ["text"],
      tools: [],
      modelSettings: { params: { transport: "sse", cacheRetention: "short" } },
      contextWindow: 131_072,
    });
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: state.workspaceDir,
      throwOnLoadError: true,
    });
    const host = getAiTransportHost();
    const requests: Array<Record<string, unknown>> = [];
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (input, init) => {
        const payload: unknown = await new Request(input, init).json();
        assert(isRecord(payload) && Array.isArray(payload.input));
        requests.push(payload);
        return providerResponse({
          api: "openai-responses",
          model,
          id: `response_${requests.length}`,
          messageId: `msg_${requests.length}`,
          text: "answer",
          calls: [],
        }).response;
      },
    });
    const sessionIds = ["shared-prefix-a", "shared-prefix-b"];
    try {
      for (const sessionId of sessionIds) {
        const target = {
          agentId: "main",
          sessionId,
          sessionKey: `agent:main:${sessionId}`,
          storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        };
        await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
        const runId = `${sessionId}-1`;
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", "cache-proof");
        try {
          const result = await runEmbeddedAgent({
            userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
              target: { ...target, sessionEntry: undefined },
              input: { text: `hello from ${sessionId}`, timestamp: 1, idempotencyKey: runId },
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
            agentHarnessRuntimeOverride: "openclaw",
            modelSelectionLocked: true,
            codeModeOverride: false,
            thinkLevel: "off",
            runId,
            timeoutMs: 60_000,
            prompt: `hello from ${sessionId}`,
          });
          expect(result.meta.error).toBeUndefined();
        } finally {
          admission.close();
        }
      }
      const [first, second] = requests;
      assert(first && second && Array.isArray(first.input) && Array.isArray(second.input));
      expect(first.prompt_cache_key).toMatch(/^openclaw-[0-9a-f]{32}$/);
      expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
      const userIndex = first.input.findIndex((item) => isRecord(item) && item.role === "user");
      expect(userIndex).toBeGreaterThan(0);
      const prefix = (request: Record<string, unknown>) =>
        stableStringify({
          instructions: request.instructions,
          tools: request.tools,
          input: (request.input as unknown[]).slice(0, userIndex),
        });
      expect(prefix(second)).toBe(prefix(first));
      expect(prefix(first)).not.toContain(sessionIds[0]);
      expect(JSON.stringify(first.input[userIndex])).toContain("Runtime:");
    } finally {
      configureAiTransportHost(host);
      for (const sessionId of sessionIds) {
        cleanupSessionResources(sessionId);
      }
      clearEmbeddedSessionPromptStates(sessionIds);
      await clearActivePluginRegistry();
    }
  });
}, 120_000);
