import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openFixtureReceiptChannel } from "../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { readLinuxProcessStat } from "../shared/pid-alive.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.test-support.js";
import { writeListToolsMcpServer } from "./agent-bundle-mcp-stdio.test-support.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-tools.js";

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

function readFixtureTree(pidPath: string) {
  const pid = Number(fs.readFileSync(pidPath, "utf8"));
  const server = readLinuxProcessStat(pid);
  if (!server) {
    throw new Error("fixture server disappeared at the list gate");
  }
  const parentPid = server.parentPid;
  const parent = readLinuxProcessStat(parentPid);
  if (!parent) {
    throw new Error("fixture parent disappeared at the list gate");
  }
  const argument = fs
    .readFileSync(`/proc/${parentPid}/cmdline`, "utf8")
    .split("\0")
    .find(
      (arg) =>
        path.isAbsolute(arg) &&
        /^service-child-group-anchor\.(?:[cm]?js|ts)$/.test(path.basename(arg)),
    );
  const statOptions = { bigint: true, throwIfNoEntry: false } as const;
  const selected = argument ? fs.statSync(argument, statOptions) : undefined;
  const manifest = fs.statSync(
    resolveRuntimeProcessEntrypointUrl("serviceChildGroupAnchor"),
    statOptions,
  );
  const sameManifestEntry =
    selected !== undefined &&
    manifest !== undefined &&
    selected.dev === manifest.dev &&
    selected.ino === manifest.ino;
  return {
    server: { pid, start: server.startedAt },
    parent: { pid: parentPid, start: parent.startedAt },
    entry: argument && sameManifestEntry ? path.basename(argument) : null,
    sameManifestEntry,
  };
}

function sameProcesses(tree: ReturnType<typeof readFixtureTree>) {
  return [tree.server, tree.parent].filter(
    ({ pid, start }) => readLinuxProcessStat(pid)?.startedAt === start,
  );
}

it.skipIf(process.platform !== "linux").each([false, true])(
  "observes cancellation before the first tool dispatch with a surviving borrower=%s",
  async (survives) => {
    const dir = tempDirs.make("openclaw-mcp-first-use-");
    const filePath = path.join(dir, "server.mjs");
    const pidPath = path.join(dir, "server.pid");
    const releasePath = path.join(dir, "answer-list");
    const receipts = await openFixtureReceiptChannel();
    const manager = createSessionMcpRuntimeManager({ scheduler });
    const sessionId = "first-use";
    const server = { command: process.execPath, args: [filePath] };
    const stage = async (description: string) => {
      const logPath = path.join(dir, description + ".log");
      await writeListToolsMcpServer(
        {
          filePath,
          pidPath,
          logPath,
          listToolsReleasePath: releasePath,
          tools: [{ name: "probe", description, inputSchema: { type: "object", properties: {} } }],
          callToolResult: { content: [{ type: "text", text: "probe answered" }] },
        },
        receipts.endpoint,
      );
      return logPath;
    };
    const answerList = () => fs.writeFileSync(releasePath, "");
    try {
      const coldLog = await stage("discovery");
      const runtime = await manager.getOrCreate({
        sessionId,
        workspaceDir: dir,
        cfg: { plugins: { enabled: false }, mcp: { servers: { fixture: server } } },
      });
      const materializing = materializeBundleMcpToolsForRun({ runtime });
      await awaitGateBeforeSettlement(
        receipts.waitFor(coldLog, "delay tools/list"),
        materializing,
        "catalog returned before listing",
      );
      const cold = readFixtureTree(pidPath);
      answerList();
      const materialized = await materializing;
      try {
        await runtime.joinCleanup?.();
        await vi.waitFor(() => expect(sameProcesses(cold)).toEqual([]), { timeout: 15_000 });
        const tool = materialized.tools.find((item) => item.name === "fixture__probe");
        if (!tool) {
          throw new Error("materialization did not expose the probe");
        }
        fs.unlinkSync(releasePath);
        const log = await stage("issued");
        const discarded = new Error("first caller left");
        await expect(tool.execute("pre-aborted", {}, AbortSignal.abort(discarded))).rejects.toBe(
          discarded,
        );
        expect(fs.existsSync(log)).toBe(false);
        const controller = new AbortController();
        const pending = tool.execute("first", {}, controller.signal);
        await awaitGateBeforeSettlement(
          receipts.waitFor(log, "delay tools/list"),
          pending,
          "first call returned before listing",
        );
        const issued = readFixtureTree(pidPath);
        const survivor = survives ? tool.execute("sibling", {}) : undefined;
        await nextEventLoopTurn();
        controller.abort(discarded);
        await expect(pending).rejects.toMatchObject({ name: "AbortError", cause: discarded });
        expect(fs.readFileSync(log, "utf8")).not.toContain("recv tools/call");
        answerList();
        await vi.waitFor(
          () => expect(runtime.peekCatalog()?.tools[0]?.description).toBe("issued"),
          {
            timeout: 15_000,
          },
        );
        if (survivor) {
          expect((await survivor).content).toEqual([{ type: "text", text: "probe answered" }]);
        }
        await runtime.joinCleanup?.();
        const requests = fs.readFileSync(log, "utf8").trim().split("\n");
        const count = (method: string) =>
          requests.filter((line) => line === "recv " + method).length;
        expect([count("initialize"), count("tools/list"), count("tools/call")]).toEqual([
          1,
          1,
          survives ? 1 : 0,
        ]);
        await vi.waitFor(
          () =>
            expect(sameProcesses(issued)).toEqual(survives ? [issued.server, issued.parent] : []),
          { timeout: 15_000 },
        );
        const open = sameProcesses(issued);
        expect(manager.totalActiveLeasesForSession(sessionId)).toBeGreaterThan(0);
        let successor: ReturnType<typeof readFixtureTree> | undefined;
        if (survives) {
          expect(Number(fs.readFileSync(pidPath, "utf8"))).toBe(issued.server.pid);
        } else {
          expect((await tool.execute("next", {})).content).toEqual([
            { type: "text", text: "probe answered" },
          ]);
          successor = readFixtureTree(pidPath);
          expect(successor.server).not.toEqual(issued.server);
        }
        await manager.disposeSession(sessionId);
        const finalTree = successor ?? issued;
        await vi.waitFor(() => expect(sameProcesses(finalTree)).toEqual([]), { timeout: 15_000 });
        console.info(
          "MCP_FIRST_USE",
          JSON.stringify({
            survives,
            cold,
            issued,
            open,
            calls: count("tools/call"),
            successor,
            retired: sameProcesses(finalTree),
          }),
        );
      } finally {
        answerList();
        await materialized.dispose();
      }
    } finally {
      answerList();
      try {
        await manager.disposeAll();
      } finally {
        await receipts.close();
      }
    }
  },
  60_000,
);
