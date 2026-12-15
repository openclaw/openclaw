import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  localAgentModelConfig,
  runLocalAgent,
  textReply,
  toolCall,
} from "./agent-local-process.test-support.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const parentTask = "PARENT-FOLLOWUP-PROBE";
const childTask = "CHILD-FOLLOWUP-PROBE";
const childResult = "CHILD-RESULT-731";

function lastToolOutput(body: Record<string, unknown>): string {
  return Array.isArray(body.input)
    ? JSON.stringify(
        body.input.filter((entry) => asRecord(entry).type === "function_call_output").slice(-1),
      )
    : "";
}

it(
  "agent --local runs exec in the follow-up run that a subagent completion starts after sessions_yield",
  { timeout: 120_000 },
  async () => {
    const root = tempDirs.make("openclaw-local-followup-exec-");
    const fixture = createCliProcessFixture(root, {
      TMPDIR: root,
      NO_COLOR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    });
    const yielded = createDeferredCore();
    let parentRequests = 0;
    let spawnResult = "";
    let yieldResult = "";
    let followUpStarted = false;
    let execResult = "";
    const server = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.2",
      bindError: "follow-up exec provider did not bind",
      onRequest: async (request, response) => {
        const body = asRecord(JSON.parse(await readRequestText(request)));
        const input = JSON.stringify(body.input ?? "");
        const reply = textReply(response);
        if (input.includes(childTask) && !input.includes(parentTask)) {
          await yielded.promise;
          await sleep(500);
          reply(childResult);
          return;
        }
        if (body.stream === false) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              id: `resp_${randomUUID()}`,
              object: "response",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: `msg_${randomUUID()}`,
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "Follow-up exec", annotations: [] }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            }),
          );
          return;
        }
        if (!input.includes(parentTask)) {
          reply("metadata complete");
          return;
        }
        parentRequests++;
        if (parentRequests === 1) {
          toolCall(response, "exec", {
            code: `const [spawn]=await catalog.search("sessions_spawn");text(await spawn({task:${JSON.stringify(`${childTask}: reply with 731.`)},runtime:"subagent"}));`,
            awaitResults: true,
          });
        } else if (parentRequests === 2) {
          spawnResult = lastToolOutput(body);
          toolCall(response, "sessions_yield", { message: "Waiting for the child result." });
          yielded.resolve();
        } else if (!followUpStarted) {
          followUpStarted = input.includes(childResult);
          yieldResult = lastToolOutput(body);
          toolCall(response, "exec", {
            code: `text(await exec({command:"echo AFTER_YIELD_OK"}));`,
            awaitResults: true,
          });
        } else {
          execResult ||= lastToolOutput(body);
          reply("parent complete");
        }
      },
    });
    try {
      const config = localAgentModelConfig(root, server.baseUrl, ["openai", "memory-core"]);
      config.tools = { ...config.tools, exec: { mode: "full" }, codeMode: { enabled: true } };
      const result = await runLocalAgent(fixture, config, parentTask);
      const diagnostics = `${JSON.stringify({ code: result.code, spawnResult, yieldResult, followUpStarted, execResult })}\n${result.stderr.slice(-3000)}`;
      expect(spawnResult, diagnostics).toContain("accepted");
      expect(yieldResult, diagnostics).toContain("yielded");
      expect(followUpStarted, diagnostics).toBe(true);
      expect(execResult, diagnostics).not.toContain("owner lost");
      expect(execResult, diagnostics).toContain("AFTER_YIELD_OK");
    } finally {
      yielded.resolve();
      await server.close();
    }
  },
);
