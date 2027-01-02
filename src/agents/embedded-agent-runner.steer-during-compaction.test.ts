import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import {
  type Payload,
  PROVIDER,
  MODEL,
  CONTEXT_WINDOW,
  reply,
  toolReply,
  answerReply,
  setupCompactionProbe,
} from "./embedded-agent-runner.compaction.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import { clearEmbeddedSessionPromptStates } from "./embedded-agent-runner/session-prompt-state.js";
import { createSessionsSendTestCaller } from "./openclaw-tools.sessions-steering.test-support.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { trySessionsSendActiveRunDelivery } from "./tools/sessions-send-tool.delivery.js";

const TEST_TIMEOUT_MS = 240_000;

it.each([
  { name: "during a compaction that continues the turn", compacts: true, recorded: false },
  { name: "during a compaction that replays the saved turn", compacts: true, recorded: true },
  { name: "between the last tool result and the final answer", compacts: false, recorded: false },
])(
  "keeps accepted sessions_send messages that arrive $name",
  { timeout: TEST_TIMEOUT_MS },
  async ({ compacts, recorded }) => {
    await withOpenClawTestState({ label: "steer-compaction" }, async (state) => {
      const sessionId = "steer-receiver";
      const { config, sessionKey, target } = await setupCompactionProbe(state, sessionId);

      const provenance = {
        kind: "inter_session" as const,
        sourceSessionKey: "agent:main:sender",
        sourceTool: "sessions_send",
      };
      const host = getAiTransportHost();
      const requests: Array<{ label: string; payload: Payload }> = [];
      let mainRequests = 0;
      const corrections: [string, string] = [
        "Use the South warehouse figures.",
        "Round to whole units.",
      ];
      const sent: Array<Awaited<ReturnType<typeof trySessionsSendActiveRunDelivery>>> = [];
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
            return toolReply(compacts ? CONTEXT_WINDOW - 4_000 : 8_000);
          }
          if (mainRequests === 2 && !compacts) {
            await send();
          }
          return answerReply(mainRequests);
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
        await run("run-1", "Check the record, then answer.");
        const answered = JSON.stringify(requests.at(-1)?.payload);
        await run("run-2", "And now?");
        const next = JSON.stringify(requests.at(-1)?.payload);
        expect(sent).toMatchObject(
          corrections.map(() => ({ ok: true, targetDisposition: "steered" })),
        );
        expect(requests.filter(({ label }) => label === "summary")).toHaveLength(compacts ? 1 : 0);
        const messages = (await SessionManager.openAsync(target, state.workspaceDir))
          .getBranch()
          .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
        const saved = messages.filter(
          (message) =>
            message.role === "user" &&
            corrections.some((text) => JSON.stringify(message.content).includes(text)),
        );
        expect(saved, "accepted message is not in the transcript").toMatchObject(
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
          expect(next.split(text), "the next turn still sees it").toHaveLength(2);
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
