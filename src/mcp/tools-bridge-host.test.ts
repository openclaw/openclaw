import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV } from "./agent-session-env.js";
import { createToolsBridgeHost } from "./tools-bridge-host.js";

afterEach(() => vi.unstubAllEnvs());

type Minted = ReturnType<ReturnType<typeof createToolsBridgeHost>["mint"]>;

function listTools(minted: Minted, env: Record<string, string> = {}) {
  return new Promise<{ ms: number; tools?: string[]; exit?: number | null }>((resolve, reject) => {
    const started = performance.now();
    const child = spawn(minted.command, minted.args, {
      env: {
        ...process.env,
        ...Object.fromEntries(minted.env.map((entry) => [entry.name, entry.value])),
        ...env,
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("tools bridge did not answer"));
    }, 20_000);
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const message = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          resolve({
            ms: performance.now() - started,
            tools: message.result.tools.map((tool: { name: string }) => tool.name),
          });
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ ms: performance.now() - started, exit: code });
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
  });
}

it("serves each session's tools from the host by token, never from client claims", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-tools-bridge-test-"));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "openclaw.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      gateway: { port: 9 },
      plugins: { enabled: false },
      agents: { entries: { work: { tools: { deny: ["cron"] } } } },
    }),
  );
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  onTestFinished(clearRuntimeConfigSnapshot);

  const host = createToolsBridgeHost();
  onTestFinished(() => host.close());
  const main = host.mint({
    server: "openclaw-tools",
    agentId: "main",
    sessionKey: "agent:main:acp:bridge",
  });
  const work = host.mint({
    server: "openclaw-tools",
    agentId: "work",
    sessionKey: "agent:work:acp:bridge",
  });
  const plugins = host.mint({
    server: "plugin-tools",
    sessionKey: "agent:main:acp:bridge",
  });

  expect(main.env.map((entry) => entry.name)).not.toContain(
    OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV,
  );
  expect(main).toEqual(
    host.mint({
      server: "openclaw-tools",
      agentId: "main",
      sessionKey: "agent:main:acp:bridge",
    }),
  );
  expect(await listTools(main)).toMatchObject({ tools: ["automations"] });
  expect(
    await listTools(work, { [OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV]: "agent:main:acp:bridge" }),
  ).toMatchObject({ tools: [] });
  const pluginList = await listTools(plugins);
  expect(pluginList).toMatchObject({ tools: [] });
  expect(pluginList.ms).toBeLessThan(5_000);
  expect(await listTools(main, { OPENCLAW_TOOLS_BRIDGE_TOKEN: "0".repeat(64) })).toEqual({
    ms: expect.any(Number),
    exit: 0,
  });
  expect(() =>
    host.mint({
      server: "openclaw-tools",
      agentId: "work",
      sessionKey: "agent:main:acp:bridge",
    }),
  ).toThrow(OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV);

  await host.close();
  expect(await listTools(main)).toEqual({ ms: expect.any(Number), exit: expect.any(Number) });
  expect(() =>
    host.mint({ server: "plugin-tools", agentId: "main", sessionKey: "agent:main:acp:bridge" }),
  ).toThrow("closed");
}, 60_000);
