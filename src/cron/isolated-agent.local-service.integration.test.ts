import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { createProviderLocalServiceTestFixture } from "../agents/provider-local-service.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import "../agents/ai-transport-runtime-host.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  completedSse,
  listenLoopbackProvider,
  loopbackModelRuntime,
  loopbackProviderConfig,
} from "./cross-provider-fallback.test-support.js";
import {
  preflightCronModelProvider,
  resetCronModelProviderPreflightCacheForTest,
} from "./isolated-agent/model-preflight.runtime.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent/run.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import type { CronJob } from "./types.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  resetCronModelProviderPreflightCacheForTest();
});

it("starts a cold local service through the model request instead of using a fallback", async () => {
  await withOpenClawTestState({ label: "cron-local-service" }, async (state) => {
    installPrivateUpdateHandoffStore(state.root);
    const service = createProviderLocalServiceTestFixture();
    const port = await service.claimPort();
    const requestsPath = state.path("model-requests.jsonl");
    let fallbackRequests = 0;
    const backup = await listenLoopbackProvider((req, res) => {
      req.resume();
      fallbackRequests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(completedSse("gpt-4.1", "served by fallback"));
    });
    const local = {
      ...loopbackProviderConfig(`http://127.0.0.1:${port}/v1`),
      api: "openai-completions" as const,
      apiKey: "synthetic-local-key",
    };
    try {
      // The stopped port is real. Retain its negative preflight cache entry.
      expect(
        await preflightCronModelProvider({
          cfg: { models: { providers: { local } } },
          provider: "local",
          model: "gpt-4.1",
        }),
      ).toMatchObject({ status: "unavailable", reason: expect.stringContaining("ECONNREFUSED") });
      const cfg: OpenClawConfig = {
        plugins: { allow: ["openai"], slots: { memory: "none" } },
        skills: { load: { watch: false } },
        tools: { deny: ["*"] },
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
          defaults: {
            model: { primary: "local/gpt-4.1", fallbacks: ["backup/gpt-4.1"] },
            models: {
              "local/gpt-4.1": loopbackModelRuntime,
              "backup/gpt-4.1": loopbackModelRuntime,
            },
          },
        },
        models: {
          mode: "replace",
          providers: {
            local: {
              ...local,
              localService: {
                command: process.execPath,
                args: [
                  "-e",
                  `
                  const fs = require("node:fs");
                  require("node:http").createServer((req, res) => {
                    if (req.url === "/v1/models") { res.end("{}"); return; }
                    let body = "";
                    req.on("data", chunk => body += chunk);
                    req.on("end", () => {
                      fs.appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({url: req.url, body: JSON.parse(body)}) + "\\n");
                      const chunk = {id: "synthetic", object: "chat.completion.chunk", created: 1, model: "gpt-4.1", choices: [{index: 0, delta: {role: "assistant", content: "served by cold local service"}, finish_reason: "stop"}]};
                      res.writeHead(200, {"content-type": "text/event-stream"});
                      res.end("data: " + JSON.stringify(chunk) + "\\n\\ndata: [DONE]\\n\\n");
                    });
                  }).listen(${port}, "127.0.0.1");
                `,
                ],
                readyTimeoutMs: 5_000,
              },
            },
            backup: { ...loopbackProviderConfig(backup.url), apiKey: "synthetic-backup-key" },
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const job: CronJob = {
        id: "cold-local-service",
        name: "Cold local service",
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        state: {},
        payload: { kind: "agentTurn", message: "Reply.", lightContext: true },
        delivery: { mode: "none" },
      };
      const result = await runCronIsolatedAgentTurn({
        occurrence: TEST_SCHEDULED_OCCURRENCE,
        cfg,
        deps: {},
        job,
        deliveryAttemptFence: null,
        message: "Reply.",
        sessionKey: `cron:${job.id}`,
        lane: "cron",
      });
      expect(result.status, result.error).toBe("ok");
      expect(result.summary).toContain("served by cold local service");
      const requests = (await fs.readFile(requestsPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(requests).toMatchObject([{ url: "/v1/chat/completions", body: { model: "gpt-4.1" } }]);
      expect(fallbackRequests).toBe(0);
    } finally {
      await resetPreparedModelRuntimeSnapshotsForTest();
      await service.cleanup();
      await backup.close();
    }
  });
});

it("keeps one server process for a reply that runs a tool between two requests, then unloads it", async () => {
  await withOpenClawTestState({ label: "cron-local-service-hold" }, async (state) => {
    installPrivateUpdateHandoffStore(state.root);
    const service = createProviderLocalServiceTestFixture();
    const port = await service.claimPort();
    const requestsPath = state.path("model-requests.jsonl");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(state.workspaceDir, "notes.md"), "Buy milk.\n");
    // The model reads notes.md, then answers once the tool result is in the request.
    const server = `
      const fs = require("node:fs");
      require("node:http").createServer((req, res) => {
        if (req.url === "/v1/models") { res.end("{}"); return; }
        let body = "";
        req.on("data", chunk => body += chunk);
        req.on("end", () => {
          fs.appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({pid: process.pid}) + "\\n");
          const read = JSON.parse(body).messages.some(message => message.role === "tool");
          const delta = read
            ? {role: "assistant", content: "notes read"}
            : {role: "assistant", tool_calls: [{index: 0, id: "call-read", type: "function", function: {name: "read", arguments: JSON.stringify({path: "notes.md"})}}]};
          const chunk = {id: "synthetic", object: "chat.completion.chunk", created: 1, model: "gpt-4.1", choices: [{index: 0, delta, finish_reason: read ? "stop" : "tool_calls"}]};
          res.writeHead(200, {"content-type": "text/event-stream"});
          res.end("data: " + JSON.stringify(chunk) + "\\n\\ndata: [DONE]\\n\\n");
        });
      }).listen(${port}, "127.0.0.1");
    `;
    try {
      const cfg: OpenClawConfig = {
        plugins: { allow: ["openai"], slots: { memory: "none" } },
        skills: { load: { watch: false } },
        tools: { allow: ["read"], codeMode: false, toolSearch: false },
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
          defaults: {
            model: { primary: "local/gpt-4.1" },
            models: { "local/gpt-4.1": loopbackModelRuntime },
          },
        },
        models: {
          mode: "replace",
          providers: {
            local: {
              ...loopbackProviderConfig(`http://127.0.0.1:${port}/v1`),
              api: "openai-completions",
              apiKey: "synthetic-local-key",
              // No healthUrl: the run's hold and each request find the server by the base URL.
              // Unloading 1 ms after a release, a hold on another server entry would let this
              // one stop while the tool runs, and a new process would answer the second request.
              localService: {
                command: process.execPath,
                args: ["-e", server],
                readyTimeoutMs: 5_000,
                idleStopMs: 1,
              },
            },
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const job: CronJob = {
        id: "local-service-hold",
        name: "Local service hold",
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        state: {},
        payload: { kind: "agentTurn", message: "Read notes.md.", lightContext: true },
        delivery: { mode: "none" },
      };
      const result = await runCronIsolatedAgentTurn({
        occurrence: TEST_SCHEDULED_OCCURRENCE,
        cfg,
        deps: {},
        job,
        deliveryAttemptFence: null,
        message: "Read notes.md.",
        sessionKey: `cron:${job.id}`,
        lane: "cron",
      });
      expect(result.status, result.error).toBe("ok");
      expect(result.summary).toContain("notes read");
      const pids: number[] = (await fs.readFile(requestsPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).pid);
      const pid = pids[0] ?? 0;
      expect(pids).toEqual([pid, pid]);
      // The reply's end releases the hold, and the server unloads.
      await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      await resetPreparedModelRuntimeSnapshotsForTest();
      await service.cleanup();
    }
  });
});
