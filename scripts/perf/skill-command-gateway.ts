import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  createGatewayBenchEnv,
  waitForInitialProbe,
} from "../lib/gateway-bench-runtime.ts";

const root = mkdtempSync(path.join(tmpdir(), "skill-commands-"));
const workspace = path.join(root, "workspace");
const configPath = path.join(root, "openclaw.json");
const port = await getFreePort();
assert.notEqual(port, 18789);
const token = randomUUID();
process.env = createGatewayBenchEnv(root, configPath, {
  startupTrace: false,
  caseEnv: {
    OPENCLAW_GATEWAY_TOKEN: token,
    OPENCLAW_GATEWAY_PORT: String(port),
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_PATH_BOOTSTRAPPED: "1",
  },
});
writeFileSync(
  configPath,
  JSON.stringify({
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: { ...BASE_GATEWAY_BENCH_CONFIG.gateway, port, auth: { mode: "token" } },
    agents: { entries: { main: { workspace } } },
    plugins: { enabled: false },
    skills: { allowBundled: [], load: { watch: true } },
    cron: { enabled: false },
  }),
);
const folder = (name: string) => path.join(workspace, "skills", name);
function writeSkill(name: string, description: string) {
  mkdirSync(folder(name), { recursive: true });
  writeFileSync(
    path.join(folder(name), "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nGuide\n`,
  );
}
for (let i = 0; i < 64; i++) {
  writeSkill(`bench${i}`, "before");
}
const { captureRuntimeConfigAsyncReader } = await import("../../src/config/io.runtime.js");
await captureRuntimeConfigAsyncReader()();
const { upsertSessionEntryCore } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry.js");
const sessionKey = "agent:main:main";
const row = await upsertSessionEntryCore(
  { agentId: "main", sessionKey },
  {
    sessionId: randomUUID(),
    updatedAt: Date.now(),
    authProfileOverride: "test:alternate",
    authProfileOverrideSource: "user",
  },
);
assert.equal(row?.authProfileOverride, "test:alternate");
const { GatewayClient } = await import("../../src/gateway/client.js");
const connected = Promise.withResolvers<void>();
const client = new GatewayClient({
  url: `ws://127.0.0.1:${port}`,
  token,
  clientName: "cli",
  mode: "cli",
  scopes: ["operator.admin", "operator.read", "operator.write"],
  onHelloOk: () => connected.resolve(),
  onConnectError: connected.reject,
});
const preload = process.argv[3];
const child = fork(
  path.resolve(process.argv[2] ?? "dist/entry.js"),
  ["gateway", "run", "--bind", "loopback", "--port", String(port)],
  {
    execArgv: preload ? ["--require", path.resolve(preload)] : [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  },
);
async function sample(): Promise<unknown> {
  if (!preload) {
    return undefined;
  }
  const response = once(child, "message", { signal: AbortSignal.timeout(5000) });
  child.send("stats");
  return (await response)[0];
}
async function measure(method: "commands.list" | "chat.startup", moved = false) {
  await sample();
  const start = performance.now();
  type Catalog = { commands: { source: string; name: string; description: string }[] };
  const result = await client.request<Catalog & { metadata?: Catalog }>(
    method,
    method === "chat.startup" ? { sessionKey } : {},
  );
  const ms = performance.now() - start;
  const stats = await sample();
  const skills = (result.metadata ?? result).commands.filter((c) => c.source === "skill");
  assert.equal(skills.length, 64);
  assert.equal(
    skills.find((c) => c.name === (moved ? "benchnew" : "bench0"))?.description,
    moved ? "after-move" : "before",
  );
  console.log(JSON.stringify({ method, moved, ms, skills: skills.length, stats }));
}
try {
  const startAt = performance.now();
  const ready = await waitForInitialProbe({
    port,
    path: "/readyz",
    startAt,
    deadlineAt: startAt + 60000,
    isDone: () => child.exitCode !== null,
  });
  assert.equal(ready.status, 200);
  client.start();
  await connected.promise;
  await delay(2000);
  await measure("chat.startup");
  await measure("chat.startup");
  await measure("commands.list");
  await measure("commands.list");
  renameSync(folder("bench0"), folder("benchnew"));
  writeSkill("benchnew", "after-move");
  await delay(3500);
  await measure("chat.startup", true);
  await measure("commands.list", true);
} finally {
  client.stop();
  child.kill("SIGTERM");
}
