// In a built checkout: node --import ./scripts/tsx.mjs scripts/perf/mcp-idle-retirement-measure.ts
// Compare alternating revisions with five connected servers. Time only the real idle sweep.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { startMcpLifecycleServer } from "../../src/agents/agent-bundle-mcp-lifecycle.test-support.js";
import { setSessionMcpRuntimeScheduler } from "../../src/agents/agent-bundle-mcp-manager-api.js";
import { peekSessionMcpRuntimeManager } from "../../src/agents/agent-bundle-mcp-manager-cleanup.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { registerSealedRuntimeProcessEntrypoints } from "../../src/infra/runtime-process-url.js";
import { writeProbeMcpServer } from "../e2e/lib/mcp-code-mode-probe-server.js";
import { prepareGatewayMatrixProcessOwner } from "../lib/code-mode-matrix-process-owner.js";

const workspaceDir = await mkdtemp(path.join(tmpdir(), "mcp-idle-measure-"));
const script = path.join(workspaceDir, "stdio.mjs");
let deletes = 0;
const http = await startMcpLifecycleServer({
  toolName: "read",
  text: () => "ok",
  onDelete: async () => {
    deletes++;
  },
});
const ttl = 600_000;
let now = Date.now();
const scheduler = new GatewayScheduler({
  clock: {
    now: () => now,
    monotonicNow: () => performance.now(),
    arm: () => () => {},
  },
});
// A source-loaded benchmark uses the same compiled child owners as a packaged Gateway.
registerSealedRuntimeProcessEntrypoints(
  "serviceChildRelay",
  await prepareGatewayMatrixProcessOwner(process.cwd(), workspaceDir),
);
await setSessionMcpRuntimeScheduler(scheduler);
const manager = peekSessionMcpRuntimeManager();
assert.ok(manager);
const stdio = { command: process.execPath, args: [script] };
const cfg: OpenClawConfig = {
  plugins: { enabled: false },
  mcp: {
    sessionIdleTtlMs: ttl,
    servers: {
      one: stdio,
      two: stdio,
      three: stdio,
      four: { transport: "streamable-http", url: http.url + "/four" },
      five: { transport: "streamable-http", url: http.url + "/five" },
    },
  },
};
const input = {
  cfg,
  sessionId: "mcp-idle-measure",
  workspaceDir,
  manifestRegistry: { plugins: [] },
};
try {
  await writeProbeMcpServer(script);
  const lease = await manager.acquire(input);
  try {
    const catalog = await lease.runtime.getCatalog();
    assert.equal(new Set(catalog.tools.map((tool) => tool.serverName)).size, 5);
    for (const name of ["one", "two", "three"]) {
      assert.ok(!(await lease.runtime.callTool(name, "lookup_note", { id: "alpha" })).isError);
    }
    for (const name of ["four", "five"]) {
      assert.ok(!(await lease.runtime.callTool(name, "read", {})).isError);
    }
  } finally {
    lease.releaseLease();
  }
  // Advance eligibility alone. Transport close, process exit and joins use the real clock.
  now = lease.runtime.lastUsedAt + ttl + 1;
  const priorDeletes = deletes;
  const cpu = process.cpuUsage();
  const start = performance.now();
  await manager.sweepIdleRuntimes();
  const wallMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  const retiredHttpSessions = deletes - priorDeletes;
  assert.equal(retiredHttpSessions, 2);
  assert.equal(manager.peekSession({ sessionId: input.sessionId }), undefined);
  const next = await manager.acquire(input);
  try {
    await next.runtime.getCatalog();
    const read = await next.runtime.callTool("four", "read", {});
    const reopened = read.isError !== true;
    if (reopened) {
      assert.ok(read.content.some((item) => item.type === "text" && item.text === "ok"));
    } else {
      assert.match(JSON.stringify(read.content), /previous runtime has not confirmed shutdown/);
    }
    console.log(
      JSON.stringify({
        wallMs,
        managerCpuUs: user + system,
        deletes: retiredHttpSessions,
        reopened,
        load: loadavg(),
      }),
    );
  } finally {
    next.releaseLease();
  }
} finally {
  try {
    await manager.disposeAll();
  } finally {
    await scheduler.stop();
    await http.close();
    await rm(workspaceDir, { recursive: true, force: true });
  }
}
