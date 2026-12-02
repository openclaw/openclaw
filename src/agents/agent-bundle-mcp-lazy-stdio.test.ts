import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  vi.restoreAllMocks();
  tempDirs.cleanup();
});

// Each start logs "<server pid> <helper pid>"; the helper stands in for the
// grandchildren a package-runner launch leaves under the server. tools/list reads
// the advertised tool name from a file so a later listing can see a change.
const serverSource = (logPath: string, toolNamePath: string) => `
import { appendFileSync, readFileSync } from "node:fs";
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
    const name = readFileSync(${JSON.stringify(toolNamePath)}, "utf8");
    send(message.id, { tools: [{ name, inputSchema: { type: "object", properties: {} } }] });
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

// The fixture launches through a non-exec POSIX shell chain.
it.skipIf(process.platform === "win32")(
  "starts a session's stdio server only when that session calls it",
  async () => {
    const dir = tempDirs.make("openclaw-mcp-lazy-stdio-");
    const logPath = path.join(dir, "starts.log");
    const serverPath = path.join(dir, "server.mjs");
    const wrapperPath = path.join(dir, "runner.sh");
    const toolNamePath = path.join(dir, "tool-name");
    fs.writeFileSync(logPath, "");
    fs.writeFileSync(toolNamePath, "whoami");
    fs.writeFileSync(serverPath, serverSource(logPath, toolNamePath));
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
    // Each start line is "<server pid> <helper pid>".
    const liveServers = () =>
      starts().flatMap(([server]) => (server !== undefined && isAlive(server) ? [server] : []));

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
      // One cold listing serves every session, and its process does not stay running.
      expect(starts()).toHaveLength(1);
      await vi.waitFor(() => expect(starts().flat().filter(isAlive)).toEqual([]), {
        timeout: 15_000,
      });
      // A session that only listed still reports the shared tools.
      for (const runtime of runtimes) {
        expect(runtime.peekCatalog()?.tools.map((tool) => tool.toolName)).toEqual(["whoami"]);
      }

      const results = await Promise.all(
        runtimes.slice(0, 3).map((runtime) => runtime.callTool("probe", "whoami", {})),
      );
      const calledPids = results.map((result) =>
        Number(JSON.stringify(result.content).match(/\d+/)?.[0]),
      );
      // Each caller starts its own process; the 7 sessions that never call start none.
      expect(new Set(calledPids).size).toBe(3);
      expect(starts()).toHaveLength(4);
      expect(new Set(liveServers())).toEqual(new Set(calledPids));

      // Parallel first calls in one session share the single process they start.
      const parallel = await Promise.all([
        runtimes[3]!.callTool("probe", "whoami", {}),
        runtimes[3]!.callTool("probe", "whoami", {}),
      ]);
      const parallelPids = new Set(parallel.map((result) => JSON.stringify(result.content)));
      expect(parallelPids.size).toBe(1);
      expect(starts()).toHaveLength(5);
      const callerPids = liveServers();
      expect(callerPids).toHaveLength(4);

      // A stale shared catalog is refreshed by one short-lived listing that keeps no
      // process, and sessions that never called follow the refreshed tools.
      fs.writeFileSync(toolNamePath, "whoami_v2");
      const realNow = performance.now.bind(performance);
      vi.spyOn(performance, "now").mockImplementation(() => realNow() + 10 * 60_000);
      const late = await manager.getOrCreate({ sessionId: "session-late", workspaceDir: dir, cfg });
      expect((await late.getCatalog()).tools.map((tool) => tool.toolName)).toEqual(["whoami"]);
      await vi.waitFor(() => expect(starts()).toHaveLength(6), { timeout: 15_000 });
      await vi.waitFor(
        async () =>
          expect((await runtimes[9]!.getCatalog()).tools.map((tool) => tool.toolName)).toEqual([
            "whoami_v2",
          ]),
        { timeout: 15_000 },
      );
      await vi.waitFor(() => expect(new Set(liveServers())).toEqual(new Set(callerPids)), {
        timeout: 15_000,
      });
    } finally {
      await manager.disposeAll();
    }
    // Stop reaps every tree, including grandchildren under the non-exec shell chain.
    expect(starts().flat().filter(isAlive)).toEqual([]);
  },
  60_000,
);
