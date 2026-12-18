import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { SQLITE_COLD_PREPARATION_CHILD } from "../../src/config/sessions/session-accessor.sqlite-archive-types.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../src/infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../../src/infra/runtime-worker-url.js";
import { createSpawnBrokerHost } from "../../src/process/spawn-broker/host.js";

assert.equal(process.platform, "linux");
const gibibyte = 1024 ** 3;
const entry = resolveRuntimeProcessEntrypointUrl("sessionTranscriptArchive");
const execArgv = [...resolveRuntimeWorkerArgv(entry).slice(0, -1), "--max-old-space-size=512"];
const args = [SQLITE_COLD_PREPARATION_CHILD];
const options = { serialization: "advanced" as const, env: process.env };
const broker = createSpawnBrokerHost();

async function measure(mode: "direct" | "broker") {
  const start = performance.now();
  const child: ChildProcess =
    mode === "direct"
      ? fork(entry, args, { ...options, execArgv, stdio: ["ignore", "ignore", "inherit", "ipc"] })
      : broker.spawn(process.execPath, [...execArgv, fileURLToPath(entry), ...args], {
          ...options,
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
  const mainThreadMs = performance.now() - start;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  try {
    await once(child, "spawn");
    return { mainThreadMs, spawnEventMs: performance.now() - start };
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}

try {
  await broker.ready();
  const cold = { direct: await measure("direct"), broker: await measure("broker") };
  const ballast = Array.from({ length: 10 }, () => Buffer.alloc(gibibyte, 1));
  const rssBytes = process.memoryUsage.rss();
  assert.ok(rssBytes >= 10 * gibibyte, `Expected at least 10 GiB RSS, observed ${rssBytes}`);
  const load = loadavg();
  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    samples.push({ direct: await measure("direct"), broker: await measure("broker") });
  }
  assert.equal(ballast.at(-1)?.at(-1), 1);
  console.log(JSON.stringify({ node: process.version, rssBytes, load, cold, samples }, null, 2));
} finally {
  await broker.close();
}
