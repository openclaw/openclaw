import fs from "node:fs/promises";
import path from "node:path";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import "../agents/agent-command.js";
import { clearRuntimeConfigSnapshot } from "../config/io.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { agentExecCommand } from "./agent-exec.test-support.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

it.each([
  { after: "a finished tool", emptyAt: [], total: 4 },
  { after: "an empty answer", emptyAt: [2], total: 5 },
  { after: "two empty answers", emptyAt: [2, 4], total: 6 },
])(
  "ends a run without a saved chat after $total requests following $after",
  { timeout: 120_000 },
  async ({ emptyAt, total }) => {
    const root = tempDirs.make("openclaw-agent-exec-silent-http-");
    const configPath = path.join(root, "openclaw.json");
    const model = "silent-fixture/test-model";
    let requests = 0;
    await withServer(
      (request, response) => {
        request.resume();
        requests += 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (emptyAt.some((position) => position === requests)) {
          response.end(
            `data: ${JSON.stringify({
              id: "chatcmpl_empty_fixture",
              choices: [
                { index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" },
              ],
            })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }
        if (requests > 1) {
          response.flushHeaders();
          return;
        }
        response.end(
          `data: ${JSON.stringify({
            id: "chatcmpl_silent_fixture",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_note",
                      type: "function",
                      function: {
                        name: "exec",
                        arguments: JSON.stringify({ command: "echo ran >> note.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
        );
      },
      async (baseUrl) => {
        await fs.writeFile(
          configPath,
          JSON.stringify({
            plugins: { enabled: false },
            env: { shellEnv: { enabled: false } },
            agents: {
              entries: { main: {} },
              defaults: {
                systemAgent: { agentId: "main" },
                model: { primary: model },
                models: { [model]: { agentRuntime: { id: "openclaw" } } },
                contextInjection: "never",
              },
            },
            tools: { allow: ["exec"], exec: { host: "gateway", security: "full", ask: "off" } },
            models: {
              providers: {
                "silent-fixture": {
                  api: "openai-completions",
                  apiKey: "synthetic-unused-key",
                  baseUrl: `${baseUrl}/v1`,
                  timeoutSeconds: 2,
                  request: { allowPrivateNetwork: true },
                  models: [{ id: "test-model", name: "Silent fixture" }],
                },
              },
            },
          }),
        );
        await withEnvAsync({ OPENCLAW_CONFIG_PATH: configPath }, async () => {
          const result = await agentExecCommand(
            "Save the note.",
            {
              config: configPath,
              cwd: root,
              codeMode: "direct",
              thinking: "off",
              timeout: "60",
              json: true,
            },
            createTestRuntime(),
          );
          const shown = JSON.stringify(result.envelope);
          expect(await fs.readFile(path.join(root, "note.txt"), "utf8")).toBe("ran\n");
          expect(requests).toBe(total);
          expect(result.exitCode).not.toBe(0);
          if (emptyAt.length === 0) {
            expect(shown).toContain(
              "Steps it had already finished are not undone and may run again if you repeat the request.",
            );
          }
          expect(shown).not.toContain("saved in this chat");
        });
      },
    );
  },
);
