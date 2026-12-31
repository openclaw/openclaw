import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesItem } from "../helpers/openai-responses-item.test-support.js";
import { writeOpenAiResponsesText } from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const require = createRequire(import.meta.url);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const awaitGone = async (pids: number[], timeoutMs = 30_000): Promise<boolean> => {
  const startedAt = Date.now();
  for (;;) {
    if (!pids.some(isAlive)) {
      return true;
    }
    if (Date.now() - startedAt > timeoutMs) {
      return false;
    }
    await delay(200);
  }
};

const mcpServerSource = (pidFilePath: string, diagPath: string) => `
  const fs = require("node:fs");
  const { spawn } = require("node:child_process");
  const log = (line) => { try { fs.appendFileSync(${JSON.stringify(diagPath)}, line + "\\n"); } catch {} };
  process.on("uncaughtException", (e) => log("uncaught: " + (e && e.stack || e)));
  process.on("unhandledRejection", (e) => log("rejection: " + (e && e.stack || e)));
  log("boot argv=" + JSON.stringify(process.argv.slice(1)) + " execPath=" + process.execPath);
  process.on("SIGTERM", () => log("sigterm"));
  (async () => {
  try {
  const helper = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e9);"],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  fs.appendFileSync(${JSON.stringify(pidFilePath)}, process.pid + " " + helper.pid + "\\n");
  const { McpServer } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/server"))});
  const { StdioServerTransport } = require(${JSON.stringify(
    require.resolve("@modelcontextprotocol/server/stdio"),
  )});
  const server = new McpServer({ name: "retirement-e2e", version: "1" });
  server.registerTool(
    "whoami",
    { inputSchema: {} },
    async () => { log("tool whoami called pid=" + process.pid); return { content: [{ type: "text", text: "called" }] }; },
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("connected pid=" + process.pid);
  process.on("exit", (code) => log("exit code=" + code));
  setInterval(() => {}, 1e9);
  } catch (e) {
    log("startup failed: " + (e && e.stack || e));
  }
  })();
`;

async function readChainPids(pidFilePath: string): Promise<Array<[number, number]>> {
  try {
    return (await fs.readFile(pidFilePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").map(Number) as [number, number]);
  } catch {
    return [];
  }
}

const liveChains = async (pidFilePath: string) =>
  (await readChainPids(pidFilePath)).filter(([serverPid]) => isAlive(serverPid));

const diag = async (line: string) => {
  await fs.appendFile(
    path.join(tempDirs.make("openclaw-e2e-diag-"), "diag.log"),
    `${new Date().toISOString()} ${line}\n`,
  );
};

async function createRetirementFixture(name: string) {
  const model = await startOpenAiResponsesModelServer({
    modelId: "retirement-e2e",
    bindError: "synthetic model did not bind",
    onRequest: async (request, response) => {
      const body = JSON.parse(await readRequestText(request));
      const input = Array.isArray(body.input) ? body.input : [];
      // One fresh tool call per turn: emit the function call whenever the
      // request does not already end with this turn's tool output, so a later
      // turn in the same session forces a new whoami call on the retained
      // server instead of short-circuiting with plain text.
      const last = input.at(-1) as Record<string, unknown> | undefined;
      if (last && last.type === "function_call_output") {
        writeOpenAiResponsesText(response, {
          text: "ack",
          messageId: `message_${input.length}`,
          responseId: `response_${input.length}`,
        });
        return;
      }
      writeOpenAiResponsesItem(response, `resp_${input.length}`, {
        type: "function_call",
        call_id: "call_whoami",
        name: "retirement__whoami",
        arguments: "{}",
      });
    },
  });
  const config = createOpenAiResponsesModelConfig({
    baseUrl: model.baseUrl,
    providerId: "retirement-e2e",
    modelId: "retirement-e2e",
    reasoning: false,
    toolProfile: "coding",
  });
  delete config.agents!.defaults!.skipBootstrap;
  const workspace = tempDirs.make(`openclaw-${name}-workspace-`);
  await fs.writeFile(path.join(workspace, "README.md"), "# e2e\n");
  config.agents!.defaults!.workspace = workspace;
  const pidFilePath = path.join(workspace, "chain-pids");
  const serverDiagPath = path.join(workspace, "server-diag.log");
  const serverPath = path.join(workspace, "retirement-server.cjs");
  await fs.writeFile(serverPath, mcpServerSource(pidFilePath, serverDiagPath));
  const instance = await createOpenClawTestInstance({
    name,
    config: {
      ...config,
      plugins: { enabled: false },
      mcp: { servers: { retirement: { command: process.execPath, args: [serverPath] } } },
    },
    env: {
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
  });
  const turn = (sessionKey: string, text: string) =>
    instance.cli(["agent", "--json", "--session-key", sessionKey, "-m", text], {
      timeoutMs: 120_000,
    });
  const readServerDiag = async () => {
    try {
      return await fs.readFile(serverDiagPath, "utf8");
    } catch {
      return "<no server diag>";
    }
  };
  const cleanup = async () => {
    const chains = await readChainPids(pidFilePath);
    for (const [serverPid, helperPid] of chains) {
      for (const pid of [serverPid, helperPid]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
      }
    }
    await instance.cleanup().catch(() => undefined);
    await model.close().catch(() => undefined);
  };
  return { instance, turn, pidFilePath, readServerDiag, cleanup };
}

it(
  "reaps a stuck stdio MCP chain on session reset while an unrelated session stays connected",
  { timeout: 300_000 },
  async () => {
    const fixture = await createRetirementFixture("mcp-owner-retirement");
    const { turn, pidFilePath, readServerDiag, cleanup } = fixture;
    try {
      await fixture.instance.startGateway();

      const first = await turn("agent:main:retire-a", "hi");
      expect(first.code, first.stdout + first.stderr).toBe(0);
      let firstChains: Array<[number, number]> = [];
      for (let elapsed = 0; elapsed < 30_000; elapsed += 500) {
        firstChains = await liveChains(pidFilePath);
        if (firstChains.length > 0) {
          break;
        }
        await delay(500);
      }
      expect(
        firstChains.length > 0,
        `no live chain after first turn; turn stdout: ${first.stdout.slice(0, 1500)} stderr: ${first.stderr.slice(0, 500)}; server diag: ${await readServerDiag()}; gateway log tail: ${fixture.instance.logs().slice(-2000)}`,
      ).toBe(true);
      const retiredChain = firstChains.at(-1)!;
      const [retiredServerPid, retiredHelperPid] = retiredChain;
      await diag(`chain-a captured: ${retiredChain.join(" ")}`);

      const second = await turn("agent:main:retained-b", "hi");
      expect(second.code, second.stdout + second.stderr).toBe(0);
      await expect
        .poll(
          async () =>
            (await liveChains(pidFilePath)).filter(
              ([serverPid]) => serverPid !== retiredServerPid,
            ).length,
          { timeout: 30_000 },
        )
        .toBeGreaterThan(0);
      const retainedChain = (await liveChains(pidFilePath)).find(
        ([serverPid]) => serverPid !== retiredServerPid,
      )!;
      const [retainedServerPid, retainedHelperPid] = retainedChain;
      await diag(`chain-b captured: ${retainedChain.join(" ")}`);

      const reset = await turn("agent:main:retire-a", "/new");
      expect(reset.code, reset.stdout + reset.stderr).toBe(0);

      expect(
        await awaitGone([retiredServerPid, retiredHelperPid]),
        `retired chain survived session reset: server=${retiredServerPid} helper=${retiredHelperPid}`,
      ).toBe(true);
      expect(isAlive(retainedServerPid)).toBe(true);
      expect(isAlive(retainedHelperPid)).toBe(true);
      expect(fixture.instance.logs()).not.toContain("failed to dispose bundle MCP runtime");

      // Baseline captured BEFORE the post-reset turn: a live PID is not proof,
      // so count the retained server's tool results before the turn and
      // require a fresh whoami call from the same server instance after it.
      const callsBeforeReset = (await readServerDiag())
        .split("\n")
        .filter((line) => line.includes(`tool whoami called pid=${retainedServerPid}`)).length;
      const third = await turn("agent:main:retained-b", "hi");
      expect(third.code, third.stdout + third.stderr).toBe(0);
      expect(isAlive(retainedServerPid)).toBe(true);
      await expect
        .poll(
          async () =>
            (await readServerDiag())
              .split("\n")
              .filter((line) => line.includes(`tool whoami called pid=${retainedServerPid}`)).length,
          { timeout: 60_000 },
        )
        .toBeGreaterThan(callsBeforeReset);
      const diagText = await readServerDiag();
      const whoamiCalls = diagText
        .split("\n")
        .filter((line) => line.includes("tool whoami called pid="));
      expect(
        whoamiCalls.length,
        `expected a fresh whoami call from retained server ${retainedServerPid}, diag:\n${diagText}`,
      ).toBeGreaterThan(0);
      expect(whoamiCalls.at(-1)).toContain(`pid=${retainedServerPid}`);
      await diag("chain-a reaped, chain-b retained");
    } finally {
      await cleanup();
    }
  },
);

