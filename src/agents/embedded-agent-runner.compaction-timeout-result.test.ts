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
import { commitBackgroundResultToSession } from "../sessions/background-session-result.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

type Block = Record<string, unknown>;

const PROVIDER = "cliproxy";
const MODEL = "claude-fable-5-2";
const CONTEXT_WINDOW = 200_000;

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

function toolReply(inputTokens: number) {
  return reply(
    "msg_tool",
    [
      { type: "thinking", thinking: "Check the record first.", signature: "sig-tool" },
      { type: "tool_use", id: "toolu_kept", name: "cache_probe" },
    ],
    inputTokens,
  );
}

function answerReply(mainRequests: number) {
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

async function setupCompactionProbe(state: OpenClawTestState, sessionId: string) {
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

const FINDING = "Sub-agent finding: the South warehouse is short.";

function streamSummary(signal: AbortSignal, endAfterMs?: number): Response {
  const encoder = new TextEncoder();
  let timer: NodeJS.Timeout | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: Record<string, unknown>) =>
        controller.enqueue(
          encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`),
        );
      const startedAt = Date.now();
      send({
        type: "message_start",
        message: {
          id: "msg_summary",
          type: "message",
          role: "assistant",
          model: MODEL,
          content: [],
          usage: { input_tokens: 4_000, output_tokens: 0 },
        },
      });
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      timer = setInterval(() => {
        send({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "No sections here. " },
        });
        if (endAfterMs !== undefined && Date.now() - startedAt >= endAfterMs) {
          clearInterval(timer);
          send({ type: "content_block_stop", index: 0 });
          send({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 20 },
          });
          send({ type: "message_stop" });
          controller.close();
        }
      }, 200);
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          controller.error(signal.reason);
        },
        { once: true },
      );
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it(
  "keeps a sub-agent result that finishes while the turn times out in compaction",
  { timeout: 240_000 },
  async () => {
    await withOpenClawTestState({ label: "compaction-timeout-result" }, async (state) => {
      const sessionId = "compaction-timeout-result";
      const { config, sessionKey, target } = await setupCompactionProbe(state, sessionId);
      config.agents!.defaults!.compaction!.timeoutSeconds = 20;
      const host = getAiTransportHost();
      const mainRequests: string[] = [];
      let summaries = 0;
      let resultSaved: ReturnType<typeof commitBackgroundResultToSession> | undefined;
      configureAiTransportHost({
        ...host,
        buildModelFetch: () => async (input, init) => {
          const request = new Request(input, init);
          const raw = await request.text();
          if (isCompactionSummaryRequest(raw)) {
            summaries += 1;
            resultSaved ??= commitBackgroundResultToSession({
              agentId: "main",
              sessionKey,
              text: FINDING,
              idempotencyKey: "sub-agent-result",
              provenance: { kind: "subagent-completion" },
              config: { ...config, session: { store: target.storePath } },
            });
            const signal = init?.signal ?? request.signal;
            return streamSummary(signal, summaries === 1 ? 17_000 : undefined);
          }
          mainRequests.push(raw);
          return mainRequests.length === 1
            ? toolReply(CONTEXT_WINDOW - 4_000)
            : answerReply(mainRequests.length);
        },
      });
      const run = async (runId: string, prompt: string, timeoutMs: number) => {
        const admission = prepareSystemAgentRunAdmission(config, runId, "main", "probe-proof");
        const operation = createReplyOperation({
          sessionKey,
          sessionId,
          agentId: "main",
          target: captureSessionTarget({
            storeScope: target.storePath,
            sessionKey,
            agentId: "main",
          }),
          resetTriggered: false,
        });
        operation.setPhase("running");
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
            timeoutMs,
            prompt,
            replyOperation: operation,
          });
        } finally {
          operation.complete();
          admission.close();
        }
      };
      const stored = async () =>
        (await SessionManager.openAsync(target, state.workspaceDir))
          .getBranch()
          .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      try {
        await run("run-1", "Check the record, then answer.", 14_000).catch(() => undefined);
        expect(await resultSaved).toEqual({ ok: true });
        const afterTimeout = await stored();
        expect({ summaries, mainRequests: mainRequests.length }).toEqual({
          summaries: 2,
          mainRequests: 1,
        });
        expect(
          afterTimeout.filter((message) => JSON.stringify(message).includes(FINDING)),
        ).toHaveLength(1);

        config.agents!.defaults!.compaction!.enabled = false;
        await run("run-2", "And now?", 120_000);
        expect(mainRequests.at(-1)!.split(FINDING)).toHaveLength(2);
      } finally {
        cleanupSessionResources(sessionId);
        configureAiTransportHost(host);
        clearEmbeddedSessionPromptStates([sessionId]);
        await clearActivePluginRegistry();
      }
    });
  },
);
