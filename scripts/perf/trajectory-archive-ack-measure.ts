import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { replaceSessionEntrySync } from "../../src/config/sessions/session-accessor.js";
import { callGateway } from "../../src/gateway/call.js";
import { registerSealedRuntimeProcessEntrypoints } from "../../src/infra/runtime-process-url.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../../src/trajectory/runtime-store.test-support.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { prepareGatewayMatrixProcessOwner } from "../lib/code-mode-matrix-process-owner.js";

const directory = process.argv[2];
assert(
  directory && process.platform === "linux",
  "Pass a compiled Vitest worker directory on Linux",
);
const entry = path.resolve(
  directory,
  "dist/cli/state-dir-gateway-check.server-fixture.test-support.js",
);
const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
function counters(pid: number) {
  const read = (name: string) => readFileSync("/proc/" + pid + "/" + name, "utf8");
  const stat = read("stat").split(") ").at(-1)!.split(" ");
  const io = read("io");
  return {
    cpuMs: ((Number(stat[11]) + Number(stat[12])) * 1000) / ticks,
    reads: Number(/^syscr: (\d+)/mu.exec(io)?.[1]),
    readChars: Number(/^rchar: (\d+)/mu.exec(io)?.[1]),
    rssKiB: Number(/^VmRSS:\s+(\d+)/mu.exec(read("status"))?.[1]),
  };
}

const gateway = await createOpenClawTestInstance({
  name: "archive-ack",
  entrypoint: [entry],
  gatewayCommandPrefix: [process.execPath],
  config: { hooks: { enabled: false }, session: { maintenance: { trajectoryArchiveGuard: true } } },
  env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
});
await runQaGatewayFixture(
  async () => {
    registerSealedRuntimeProcessEntrypoints(
      "serviceChildRelay",
      await prepareGatewayMatrixProcessOwner(path.resolve(directory), gateway.state.root),
    );
    const agentId = "main";
    const storePath = path.join(gateway.state.agentDir(agentId), "openclaw-agent.sqlite");
    gateway.state.applyEnv();
    gateway.env.OPENCLAW_TEST_GATEWAY_TOKEN = gateway.gatewayToken;
    gateway.env.OPENCLAW_GATEWAY_PORT = String(gateway.port);
    const start = Date.now() - 4 * 60 * 60 * 1_000;
    const files = 64;
    const events = 64;
    for (let index = 0; index < files; index++) {
      const sessionId = "archive-" + index;
      const updatedAt = start + index * 1000;
      replaceSessionEntrySync(
        { agentId, storePath, sessionKey: "agent:main:" + sessionId },
        { sessionId, updatedAt },
      );
      appendSqliteTrajectoryRuntimeEvents(
        { agentId, storePath, sessionId },
        Array.from({ length: events }, (_, seq) =>
          createTrajectoryEvent({
            type: seq === events - 1 ? "session.ended" : "tool.result",
            sessionId,
            seq,
            ts: new Date(updatedAt + seq).toISOString(),
          }),
        ),
      );
    }
    await gateway.startGateway();
    const pid = gateway.child?.pid;
    assert(pid);
    const request = (cursor?: number) =>
      callGateway<{
        registeredThrough: number;
        acknowledgedThrough: number;
        oldestUnacknowledgedAgeMs: number;
      }>({
        url: gateway.url,
        token: gateway.gatewayToken,
        method: "sessions.trajectoryArchive." + (cursor ? "ack" : "status"),
        params: cursor ? { agentId, cursor } : { agentId },
      });
    const status = await request();
    assert.equal(status.registeredThrough, files);
    assert.equal(status.acknowledgedThrough, 0);
    for (const cursor of [1, 2]) {
      const before = counters(pid);
      const earliest = Date.now();
      const begin = performance.now();
      const result = await request(cursor);
      const elapsedMs = performance.now() - begin;
      const after = counters(pid);
      assert.equal(result.acknowledgedThrough, cursor);
      const next = start + cursor * 1000 + events - 1;
      assert(
        result.oldestUnacknowledgedAgeMs >= earliest - next &&
          result.oldestUnacknowledgedAgeMs <= Date.now() - next,
      );
      console.log(
        JSON.stringify({
          cursor,
          files,
          events,
          elapsedMs,
          cpuMs: after.cpuMs - before.cpuMs,
          reads: after.reads - before.reads,
          readChars: after.readChars - before.readChars,
          rssKiB: after.rssKiB,
          load: loadavg()[0],
        }),
      );
    }
    assert.equal((await request(1)).acknowledgedThrough, 2);
  },
  () => gateway.cleanup(),
);
