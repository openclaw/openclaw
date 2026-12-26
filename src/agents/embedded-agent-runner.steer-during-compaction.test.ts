import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { steerPluginActiveRun } from "../plugins/host-hook-steering.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { createSessionsSendTestCaller } from "./openclaw-tools.sessions-steering.test-support.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { trySessionsSendActiveRunDelivery } from "./tools/sessions-send-tool.delivery.js";

type Block = Record<string, unknown>;
type Payload = { messages: Array<{ role: string; content: unknown }> };

const PROVIDER = "cliproxy";
const MODEL = "claude-fable-5-2";
const CONTEXT_WINDOW = 200_000;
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

it.each([
  { name: "during a compaction that continues the turn", compacts: true, recorded: false },
  {
    name: "while a plugin unloads during compaction",
    compacts: true,
    recorded: false,
    unload: true,
  },
  { name: "during a compaction that replays the saved turn", compacts: true, recorded: true },
  { name: "between the last tool result and the final answer", compacts: false, recorded: false },
])(
  "keeps accepted steering messages that arrive $name",
  { timeout: TEST_TIMEOUT_MS },
  async ({ compacts, recorded, unload }) => {
    await withOpenClawTestState({ label: "steer-compaction" }, async (state) => {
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
      const sessionId = "steer-receiver";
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

      const provenance = {
        kind: "inter_session" as const,
        sourceSessionKey: "agent:main:sender",
        sourceTool: "sessions_send",
      };
      const host = getAiTransportHost();
      const requests: Array<{ label: string; payload: Payload }> = [];
      let mainRequests = 0;
      const corrections = ["Use the South warehouse figures.", "Round to whole units."];
      const sent: Array<Awaited<ReturnType<typeof trySessionsSendActiveRunDelivery>>> = [];
      const guidance = {
        sessionKey,
        text: "Check units again.",
        displayText: "Check units",
        idempotencyKey: "review-1",
      };
      const receipts: Awaited<ReturnType<typeof steerPluginActiveRun>>[] = [];
      let loaded = true;
      const steer = (pluginId: string) =>
        steerPluginActiveRun({
          cfg: { ...config, session: { store: target.storePath } },
          pluginId,
          input: pluginId === "example" ? guidance : { sessionKey, text: "Discard this note." },
          assertCurrent: () => {
            if (!loaded && pluginId === "retiring") {
              throw new Error("Plugin is no longer loaded");
            }
          },
        });
      const send = async () => {
        for (const [index, message] of corrections.entries()) {
          sent.push(
            await withGatewayToolCallerIdentity(
              createSessionsSendTestCaller("agent:main:sender"),
              () =>
                trySessionsSendActiveRunDelivery(
                  {
                    cfg: config,
                    callGateway: async () => {
                      throw new Error("Unexpected Gateway fallback");
                    },
                    runId: `peer-correction-${index}`,
                    mode: "steer",
                    sendParams: {
                      message,
                      agentId: "main",
                      inputProvenance: provenance,
                      sourceReplyDeliveryMode: "automatic",
                    },
                    sessionKey,
                    sessionStoreTarget: {
                      agentId: "main",
                      canonicalKey: sessionKey,
                      storePath: target.storePath,
                    },
                  },
                  false,
                ),
            ),
          );
        }
        if (unload) {
          receipts.push(await steer("retiring"), await steer("example"));
          loaded = false;
        }
      };
      configureAiTransportHost({
        ...host,
        buildModelFetch: () => async (input, init) => {
          const raw = await new Request(input, init).text();
          const payload = JSON.parse(raw) as Payload;
          if (isCompactionSummaryRequest(raw)) {
            requests.push({ label: "summary", payload });
            await send();
            return reply(
              "msg_summary",
              [{ type: "text", text: checkpointText({ Goal: "Earlier turns summarized." }) }],
              4_000,
            );
          }
          mainRequests += 1;
          requests.push({ label: `main-${mainRequests}`, payload });
          if (mainRequests === 1) {
            return reply(
              "msg_tool",
              [
                { type: "thinking", thinking: "Check the record first.", signature: "sig-tool" },
                { type: "tool_use", id: "toolu_kept", name: "cache_probe" },
              ],
              compacts ? CONTEXT_WINDOW - 4_000 : 8_000,
            );
          }
          if (mainRequests === 2 && unload) {
            receipts.push(await steer("example"));
          }
          if (mainRequests === 2 && !compacts) {
            await send();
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
            timeoutMs: 120_000,
            prompt,
            replyOperation: operation,
            ...(recorded
              ? {
                  userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                    target: { ...target, sessionEntry: undefined },
                    input: { text: prompt, idempotencyKey: `${runId}:user` },
                  }),
                }
              : {}),
          });
        } finally {
          operation.complete();
          admission.close();
        }
      };
      try {
        const first = await run("run-1", "Check the record, then answer.");
        expect(first.meta.error).toBeUndefined();
        const answered = JSON.stringify(requests.at(-1)?.payload);
        await run("run-2", "And now?");
        expect(sent).toMatchObject(
          corrections.map(() => ({ ok: true, targetDisposition: "steered" })),
        );
        expect(requests.filter(({ label }) => label === "summary")).toHaveLength(compacts ? 1 : 0);
        const messages = (await SessionManager.openAsync(target, state.workspaceDir))
          .getBranch()
          .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
        if (unload) {
          expect(answered).not.toContain("Discard this note.");
          expect(JSON.stringify(messages)).not.toContain("Discard this note.");
          expect(receipts).toMatchObject([{ steered: true }, { steered: true }, { steered: true }]);
          const resumed = requests.find(({ label }) => label === "main-2");
          expect(JSON.stringify(resumed?.payload).split(guidance.text)).toHaveLength(2);
          expect(answered.split(guidance.text)).toHaveLength(2);
          expect(
            messages.filter(
              (m) => m.role === "user" && JSON.stringify(m.content).includes(guidance.text),
            ),
          ).toMatchObject([
            {
              display: false,
              idempotencyKey: guidance.idempotencyKey,
              __openclaw: { pluginSteering: { displayText: guidance.displayText } },
            },
          ]);
        }
        const saved = messages.filter(
          (message) =>
            message.role === "user" &&
            corrections.some((text) => JSON.stringify(message.content).includes(text)),
        );
        expect(saved, "accepted message is not in the transcript").toHaveLength(2);
        expect(saved).toMatchObject(
          corrections.map((text, index) => ({
            content: expect.stringContaining(text),
            idempotencyKey: `peer-correction-${index}:user`,
            provenance,
          })),
        );
        const toolResult = messages.findIndex((message) => message.role === "toolResult");
        expect(toolResult).toBeGreaterThanOrEqual(0);
        expect(messages.indexOf(saved[0]!)).toBeGreaterThan(toolResult);
        // The turn that received them answers with both in view, each once.
        for (const text of corrections) {
          expect(answered.split(text)).toHaveLength(2);
        }
      } finally {
        cleanupSessionResources(sessionId);
        configureAiTransportHost(host);
        clearEmbeddedSessionPromptStates([sessionId]);
        await clearActivePluginRegistry();
      }
    });
  },
);
