import fs from "node:fs/promises";
import path from "node:path";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

export type Block = Record<string, unknown>;
export type Payload = { messages: Array<{ role: string; content: unknown }> };

export const PROVIDER = "cliproxy";
export const MODEL = "claude-fable-5-2";
export const CONTEXT_WINDOW = 200_000;

export function reply(id: string, blocks: Block[], inputTokens: number): Response {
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

export function toolReply(inputTokens: number) {
  return reply(
    "msg_tool",
    [
      { type: "thinking", thinking: "Check the record first.", signature: "sig-tool" },
      { type: "tool_use", id: "toolu_kept", name: "cache_probe" },
    ],
    inputTokens,
  );
}

export function answerReply(mainRequests: number) {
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
}

export async function setupCompactionProbe(state: OpenClawTestState, sessionId: string) {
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
  const sessionKey = `agent:main:${sessionId}`;
  const target = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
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
  return { config, sessionKey, target };
}
