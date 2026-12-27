import { randomUUID } from "node:crypto";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "../agents/agent-bundle-mcp-lifecycle.test-support.js";
import {
  localAgentModelConfig,
  runLocalAgent,
  textReply,
  toolCall,
} from "./agent-local-process.test-support.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const parentTask = "PARENT-SPAWN-PROBE";
const childTask = "CHILD-SPAWN-PROBE";
const childResult = "CHILD-RESULT-323";

it(
  "agent --local spawns a subagent, continues with its result, and exits with an MCP server configured",
  { timeout: 120_000 },
  async ({ onTestFailed }) => {
    const root = tempDirs.make("openclaw-local-subagent-spawn-");
    const fixture = createCliProcessFixture(root, {
      TMPDIR: root,
      NO_COLOR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    });
    let parentRequests = 0;
    let childRequests = 0;
    let spawnResult = "";
    let continuationSawChildResult = false;
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const progress: Record<string, number> = {};
    let mcpInitializations = 0;
    let mcpDeletes = 0;
    onTestFailed(() => {
      process.stderr.write(
        `[local-subagent] ${JSON.stringify({ elapsedMs: elapsed(), milestonesMs: progress, parentRequests, childRequests, continuationSawChildResult, mcpInitializations, mcpDeletes })}\n`,
      );
    });
    const server = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.2",
      bindError: "spawn probe provider did not bind",
      onRequest: async (request, response) => {
        const body = asRecord(JSON.parse(await readRequestText(request)));
        const input = JSON.stringify(body.input ?? "");
        const reply = textReply(response);
        if (input.includes(childTask) && !input.includes(parentTask)) {
          childRequests++;
          reply(childResult);
          progress.childReply ??= elapsed();
          return;
        }
        if (!input.includes(parentTask)) {
          reply("metadata complete");
          return;
        }
        parentRequests++;
        if (parentRequests === 1) {
          progress.spawnRequest = elapsed();
          toolCall(response, "dispatch_action", {
            id: "sessions_spawn",
            args: { task: `${childTask}: reply with 323.`, runtime: "subagent" },
          });
          return;
        }
        if (!spawnResult && Array.isArray(body.input)) {
          spawnResult = JSON.stringify(
            body.input.filter((entry) => asRecord(entry).type === "function_call_output"),
          );
        }
        continuationSawChildResult ||= input.includes(childResult);
        if (continuationSawChildResult) {
          progress.parentSawResult ??= elapsed();
        }
        reply("parent complete");
      },
    });
    const mcp = await startMcpHttpFixture(async (request, response) => {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders();
        return;
      }
      if (request.method === "DELETE") {
        mcpDeletes++;
        progress.lastMcpDelete = elapsed();
      }
      if (request.method !== "POST") {
        response.writeHead(200).end();
        return;
      }
      const message = await readMcpFixtureMessage(request);
      if (message.method === "initialize") {
        mcpInitializations++;
        progress.lastMcpInitialize = elapsed();
        response.setHeader("mcp-session-id", randomUUID());
        replyMcpFixtureResult(response, message, {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "probe", version: "1" },
        });
      } else if (message.method === "tools/list") {
        replyMcpFixtureResult(response, message, {
          tools: [{ name: "probe", inputSchema: { type: "object" } }],
        });
      } else {
        response.writeHead(202).end();
      }
    });
    try {
      const config = localAgentModelConfig(root, server.baseUrl, ["openai"]);
      config.mcp = { servers: { probe: { url: `${mcp.url}/mcp`, transport: "streamable-http" } } };
      progress.launch = elapsed();
      const result = await runLocalAgent(fixture, config, parentTask);
      progress.exit = elapsed();
      expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
      expect(spawnResult, result.stderr).toContain("accepted");
      expect(childRequests, result.stderr).toBe(1);
      expect(continuationSawChildResult, result.stderr).toBe(true);
    } finally {
      await server.close();
      await mcp.close();
    }
  },
);
