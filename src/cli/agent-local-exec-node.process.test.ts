import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const task = "LOCAL-EXEC-NODE-PROBE";
// The model first invents a node, then retries without one.
const execCalls = [{ command: "echo NODE-RAN", node: "unknown" }, { command: "echo RETRY-OK" }];

function execCall(response: ServerResponse, args: Record<string, unknown>) {
  const id = randomUUID();
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name: "exec",
    arguments: JSON.stringify(args),
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]);
}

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
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const reply = (text: string) =>
          writeOpenAiResponsesText(response, {
            text,
            messageId: `msg_${randomUUID()}`,
            responseId: `resp_${randomUUID()}`,
          });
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
          execCall(response, args);
          return;
        }
        reply("done");
      },
    });
    // No Gateway listens on the claimed port.
    const claim = await acquireTestPortBlock({ offsets: [0] });
    try {
      const config = createOpenAiResponsesModelConfig({
        baseUrl: server.baseUrl,
        providerId: "openai",
        modelId: "gpt-5.2",
        reasoning: false,
        toolProfile: "full",
      });
      config.plugins = { allow: ["openai"] };
      config.agents = {
        ...config.agents,
        defaults: { ...config.agents?.defaults, workspace: path.join(root, "workspace") },
        entries: { main: {} },
      };
      config.gateway = { port: claim.port };
      await fixture.writeConfig(config);
      const result = await runCliProcessChild({
        env: fixture.env,
        nodeArgs: [
          "--import",
          path.resolve("scripts/tsx.mjs"),
          fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
          "agent",
          "--local",
          "--agent",
          "main",
          "--session-id",
          randomUUID(),
          "--message",
          task,
          "--thinking",
          "off",
          "--timeout",
          "60",
          "--json",
        ],
      });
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
