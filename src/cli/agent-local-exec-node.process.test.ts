import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import {
  localAgentModelConfig,
  runLocalAgent,
  textReply,
  toolCall,
} from "./agent-local-process.test-support.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const task = "LOCAL-EXEC-NODE-PROBE";
const execCalls = [{ command: "echo NODE-RAN", node: "unknown" }, { command: "echo RETRY-OK" }];

it(
  "agent --local refuses exec node without a Gateway, then runs the plain retry",
  { timeout: 120_000 },
  async () => {
    const root = tempDirs.make("openclaw-local-exec-node-");
    const fixture = createCliProcessFixture(root, {
      TMPDIR: root,
      NO_COLOR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    });
    let turns = 0;
    const outputs: string[] = [];
    const server = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.2",
      bindError: "local exec node provider did not bind",
      onRequest: async (request, response) => {
        const body = asRecord(JSON.parse(await readRequestText(request)));
        const reply = textReply(response);
        if (!JSON.stringify(body.input ?? "").includes(task)) {
          reply("metadata complete");
          return;
        }
        if (turns > 0 && Array.isArray(body.input)) {
          const last = body.input.findLast(
            (entry) => asRecord(entry).type === "function_call_output",
          );
          outputs.push(String(asRecord(last).output));
        }
        const args = execCalls[turns++];
        if (args) {
          toolCall(response, "exec", args);
          return;
        }
        reply("done");
      },
    });
    const claim = await acquireTestPortBlock({ offsets: [0] });
    try {
      const config = localAgentModelConfig(root, server.baseUrl, ["openai"]);
      config.gateway = { port: claim.port };
      const result = await runLocalAgent(fixture, config, task);
      expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
      expect(outputs, result.stderr).toHaveLength(2);
      expect(outputs[0]).toContain(
        "Omit node and host to run the command on the configured exec host (this machine unless that host is node), or tell the user to start the Gateway and pair a node.",
      );
      expect(outputs[0]).not.toContain("gateway.auth");
      expect(outputs[0]).not.toContain("NODE-RAN");
      expect(outputs[1]).toContain("RETRY-OK");
    } finally {
      await claim.release();
      await server.close();
    }
  },
);
