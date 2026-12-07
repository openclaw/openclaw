// A tool turn kept by a mid-turn compaction replays the same way in every later request.
import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

type Block = Record<string, unknown>;
type Payload = { messages: Array<{ role: string; content: unknown }> };

// Fable is a prefix-binding Claude model with signed thinking.
const PROVIDER = "cliproxy";
const MODEL = "claude-fable-5-2";
const CONTEXT_WINDOW = 200_000;
// A cold first runner turn took over 120s on a loaded host.
const TEST_TIMEOUT_MS = 240_000;

function reply(id: string, blocks: Block[], inputTokens: number): Response {
  const toolUse = blocks.some((block) => block.type === "tool_use");
  const events: Block[] = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    },
    ...blocks.flatMap((block, index) => [
      {
        type: "content_block_start",
        index,
        content_block: block.type === "tool_use" ? { ...block, input: {} } : block,
      },
      ...(block.type === "tool_use"
        ? [
            {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: "{}" },
            },
          ]
        : []),
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: toolUse ? "tool_use" : "end_turn" },
      usage: { output_tokens: 2 },
    },
    { type: "message_stop" },
  ];
  const body = events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it(
  "replays a compacted in-flight tool turn identically in later runs",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withOpenClawTestState({ label: "compaction-thinking-prefix" }, async (state) => {
      const pluginDir = state.path("probe-plugin");
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "probe-proof",
          activation: { onStartup: true },
          contracts: { tools: ["cache_probe"] },
          configSchema: { type: "object", properties: {}, additionalProperties: false },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        `module.exports = { id: "probe-proof", register(api) {
          api.registerTool({ name: "cache_probe", label: "Cache probe", description: "Return a synthetic record.", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "synthetic tool result" }] }) });
        }};`,
      );
      const config: OpenClawConfig = {
        agents: {
          entries: { main: { workspace: state.workspaceDir } },
          defaults: {
            skipBootstrap: true,
            compaction: { keepRecentTokens: 2_000, memoryFlush: { enabled: false } },
            models: {
              [`${PROVIDER}/${MODEL}`]: { params: { transport: "sse", cacheRetention: "short" } },
            },
          },
        },
        models: {
          mode: "replace",
          providers: {
            [PROVIDER]: {
              api: "anthropic-messages",
              apiKey: "synthetic-thinking-replay",
              baseUrl: "https://cliproxy.example.test",
              models: [
                {
                  id: MODEL,
                  name: MODEL,
                  api: "anthropic-messages",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: CONTEXT_WINDOW,
                  maxTokens: 4_096,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
        plugins: {
          allow: ["probe-proof"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: { "probe-proof": { enabled: true } },
        },
        skills: { load: { watch: false } },
        tools: { allow: ["cache_probe"], toolSearch: false },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      await loadAndActivateRootPluginRegistry({
        config,
        workspaceDir: state.workspaceDir,
        throwOnLoadError: true,
      });
      const sessionId = "thinking-replay";
      const sessionKey = `agent:main:${sessionId}`;
      const target = {
        agentId: "main",
        sessionId,
        sessionKey,
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
      // Enough older history that compaction summarizes it and keeps the in-flight tool turn.
      const seed = await SessionManager.openAsync(target, state.workspaceDir);
      for (let turn = 0; turn < 6; turn += 1) {
        await seed.appendMessageAsync({
          role: "user",
          content: `Earlier question ${turn}. ${"Background detail. ".repeat(600)}`,
          timestamp: Date.now() - 600_000 + turn * 1_000,
        });
        await seed.appendMessageAsync(
          makeAssistantMessageFixture({
            provider: PROVIDER,
            api: "anthropic-messages",
            model: MODEL,
            content: [{ type: "text", text: `Earlier answer ${turn}.` }],
            stopReason: "stop",
            errorMessage: undefined,
            timestamp: Date.now() - 600_000 + turn * 1_000 + 500,
          }),
        );
      }

      const host = getAiTransportHost();
      const requests: Array<{ label: string; payload: Payload }> = [];
      let mainRequests = 0;
      configureAiTransportHost({
        ...host,
        buildModelFetch: () => async (input, init) => {
          const raw = await new Request(input, init).text();
          const payload = JSON.parse(raw) as Payload;
          if (isCompactionSummaryRequest(raw)) {
            requests.push({ label: "summary", payload });
            return reply(
              "msg_summary",
              [{ type: "text", text: checkpointText({ Goal: "Earlier turns summarized." }) }],
              4_000,
            );
          }
          mainRequests += 1;
          requests.push({ label: `main-${mainRequests}`, payload });
          if (mainRequests === 1) {
            // Reported usage near the window makes the next tool-loop request compact mid-turn.
            return reply(
              "msg_tool",
              [
                { type: "thinking", thinking: "Check the record first.", signature: "sig-tool" },
                { type: "tool_use", id: "toolu_kept", name: "cache_probe" },
              ],
              CONTEXT_WINDOW - 4_000,
            );
          }
          return reply(
            `msg_${mainRequests}`,
            [
              {
                type: "thinking",
                thinking: `Answer ${mainRequests}.`,
                signature: `sig-${mainRequests}`,
              },
              { type: "text", text: `Answer ${mainRequests}.` },
            ],
            8_000,
          );
        },
      });
      const run = async (runId: string, prompt: string) => {
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", "probe-proof");
        try {
          return await runEmbeddedAgent({
            preparedRunAdmission: admission,
            agentId: "main",
            sessionId,
            sessionKey,
            sessionTarget: target,
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            config,
            provider: PROVIDER,
            model: MODEL,
            agentHarnessRuntimeOverride: "openclaw",
            modelSelectionLocked: true,
            codeModeOverride: false,
            thinkLevel: "medium",
            toolsAllow: ["cache_probe"],
            runId,
            timeoutMs: 120_000,
            prompt,
          });
        } finally {
          admission.close();
        }
      };
      try {
        await run("run-1", "Check the record, then answer.");
        await run("run-2", "And now?");
        await run("run-3", "Once more.");
        expect(requests.map((request) => request.label)).toEqual([
          "main-1",
          "summary",
          "main-2",
          "main-3",
          "main-4",
        ]);
        // main-2 continues the compacted run; main-3 and main-4 rebuild later runs from the transcript.
        const replayed = requests
          .slice(2)
          .map(({ payload }) =>
            payload.messages.find(
              (message) =>
                message.role === "assistant" &&
                Array.isArray(message.content) &&
                (message.content as Block[]).some((block) => block.type === "tool_use"),
            ),
          );
        expect(replayed[0]).toBeDefined();
        expect(replayed).toEqual([replayed[0], replayed[0], replayed[0]]);
      } finally {
        cleanupSessionResources(sessionId);
        configureAiTransportHost(host);
        clearEmbeddedSessionPromptStates([sessionId]);
        await clearActivePluginRegistry();
      }
    });
  },
);
