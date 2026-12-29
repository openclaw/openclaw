import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { commitBackgroundResultToSession } from "../sessions/background-session-result.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import {
  answerReply,
  CONTEXT_WINDOW,
  MODEL,
  PROVIDER,
  setupCompactionProbe,
  toolReply,
} from "./embedded-agent-runner.compaction.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { SessionManager } from "./sessions/session-manager.js";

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
