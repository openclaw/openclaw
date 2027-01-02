import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import {
  type Block,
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
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";

const TEST_TIMEOUT_MS = 240_000;

it(
  "replays a compacted in-flight tool turn identically in later runs",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withOpenClawTestState({ label: "compaction-thinking-prefix" }, async (state) => {
      const sessionId = "thinking-replay";
      const { config, sessionKey, target } = await setupCompactionProbe(state, sessionId);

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
            return toolReply(CONTEXT_WINDOW - 4_000);
          }
          return answerReply(mainRequests);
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
