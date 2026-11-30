import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.test-support.js";

const tempDirs = createTempDirTracker();
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
beforeEach(() => {
  scheduler = createTestGatewayScheduler(createGatewaySchedulerClock(Date.now()).clock);
});
afterEach(async () => {
  await scheduler.stop();
  tempDirs.cleanup();
});

// Each start logs "<server pid> <helper pid>"; the helper stands in for the
// grandchildren a package-runner launch leaves under the server.
const serverSource = (logPath: string) => `
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore" });
appendFileSync(${JSON.stringify(logPath)}, process.pid + " " + helper.pid + "\\n");
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "lazy-probe", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    send(message.id, { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] });
  } else if (message.method === "tools/call") {
    send(message.id, { content: [{ type: "text", text: String(process.pid) }] });
  } else {
    send(message.id, {});
  }
});
const shutdown = () => { helper.kill(); process.exit(0); };
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it("starts a session's stdio server only when that session uses it", async () => {
  const dir = tempDirs.make("openclaw-mcp-lazy-stdio-");
  const logPath = path.join(dir, "starts.log");
  const serverPath = path.join(dir, "server.mjs");
  const wrapperPath = path.join(dir, "runner.sh");
  fs.writeFileSync(logPath, "");
  fs.writeFileSync(serverPath, serverSource(logPath));
  // Non-exec shell chain, like `npm exec` -> sh -> server.
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nsh -c '"${process.execPath}" "${serverPath}"'\n`, {
    mode: 0o755,
  });
  const starts = () =>
    fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").map(Number));
  const liveServers = () =>
    starts()
      .map(([server]) => server)
      .filter(isAlive);

  const manager = createSessionMcpRuntimeManager({ scheduler });
  const cfg = {
    plugins: { enabled: false },
    mcp: { servers: { probe: { command: wrapperPath } } },
  };
  try {
    const runtimes = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        manager.getOrCreate({ sessionId: `session-${index}`, workspaceDir: dir, cfg }),
      ),
    );
    const catalogs = await Promise.all(runtimes.map((runtime) => runtime.getCatalog()));
    for (const catalog of catalogs) {
      expect(catalog.tools.map((tool) => tool.toolName)).toEqual(["whoami"]);
    }
    // One cold listing serves every session; only the listing session keeps a process.
    expect(starts()).toHaveLength(1);
    const [[listerPid, listerHelperPid]] = starts();
    expect(liveServers()).toEqual([listerPid]);

    const results = await Promise.all(
      runtimes.slice(5).map((runtime) => runtime.callTool("probe", "whoami", {})),
    );
    const calledPids = results.map((result) =>
      Number(JSON.stringify(result.content).match(/\d+/)?.[0]),
    );
    expect(new Set(calledPids).size).toBe(5);
    // Callers start their own process; sessions that never call start none.
    const expected = new Set([listerPid, ...calledPids]);
    expect(starts()).toHaveLength(expected.size);
    expect(new Set(liveServers())).toEqual(expected);
    expect(isAlive(listerHelperPid)).toBe(true);
  } finally {
    await manager.disposeAll();
  }
  // Stop reaps every tree, including grandchildren under the non-exec shell chain.
  expect(starts().flat().filter(isAlive)).toEqual([]);
}, 60_000);
