import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../../src/gateway/test-openai-responses-model.js";
import { writeRegistryPackagePlugin } from "../../src/plugins/test-helpers/plugin-registry-snapshot.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import {
  connectRestartClient,
  restartModelConfig,
  restartProviderServer,
  restartResumeEnv,
} from "../gateway-restart.test-support.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const probe = fileURLToPath(new URL("../helpers/gateway-late-import-probe.mjs", import.meta.url));
let instance: OpenClawTestInstance | undefined;
afterEach(async () => {
  await instance?.cleanup();
  instance = undefined;
});

function lateChunkImports(lines: string[]) {
  return lines.flatMap((line) => {
    const [, parent, specifier, fromLoadedModule] = JSON.parse(line) as [
      number,
      string | null,
      string,
      boolean,
    ];
    return fromLoadedModule &&
      !parent?.includes("/node_modules/") &&
      /^\.\.?\/(?:.*\/)?[^/]+-[\w-]{8}\.mjs$/u.test(specifier)
      ? [`${path.basename(parent ?? "")} -> ${specifier}`]
      : [];
  });
}

async function stopAndReadLateChunks(gateway: OpenClawTestInstance, log: string) {
  const child = gateway.child;
  assert(child, "Gateway exited before it was asked to stop");
  const exited = once(child, "exit");
  expect(child.kill("SIGTERM")).toBe(true);
  await exited;
  await gateway.stopGateway();

  expect(
    { exitCode: child.exitCode, signalCode: child.signalCode },
    gateway.logs().slice(-8_000),
  ).toEqual({ exitCode: 0, signalCode: null });
  expect(existsSync(`${log}.sigterm`)).toBe(true);
  const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return lateChunkImports(lines);
}

it.skipIf(process.platform === "win32")(
  "stops a built Gateway without first-importing a module after SIGTERM",
  async () => {
    const log = path.join(tempDirs.make("openclaw-late-imports-"), "late-imports.jsonl");
    instance = await createOpenClawTestInstance({
      name: "late-imports",
      stopTimeoutMs: 30_000,
      gracefulShutdownTimeoutMs: 60_000,
      env: {
        NODE_OPTIONS: `--import=${probe}`,
        OPENCLAW_TEST_LATE_IMPORT_LOG: log,
        OPENCLAW_NIX_MODE: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      },
    });
    await instance.startGateway();
    expect(await instance.entrypoint()).toEqual([expect.stringMatching(/^dist\/index\.m?js$/u)]);
    await vi.waitFor(
      () => {
        const logs = instance?.logs();
        expect(logs).toMatch(/startup (?:phase|trace): post-ready\.startup-maintenance \d/u);
        expect(logs).toContain("Session registry maintenance completed");
        expect(existsSync(`${log}.plugin-maintenance-read`)).toBe(true);
      },
      { timeout: 60_000, interval: 250 },
    );
    expect(await stopAndReadLateChunks(instance, log)).toEqual([]);
  },
  240_000,
);

it.skipIf(process.platform === "win32")(
  "saves the restart marker during a reply without late agent database worker imports",
  async ({ signal, onTestFinished }) => {
    const pending = createDeferred();
    const message = "Hold this reply until shutdown";
    const provider = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(pending, async (_request, _response, body) => {
          if (JSON.stringify(body.input).includes(message)) {
            pending.resolve();
          }
        }),
    });
    onTestFinished(async () => {
      provider.listener.closeAllConnections();
      await provider.releaseListener();
      await provider.claim.release();
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${provider.claim.port}/v1`);
    const log = path.join(tempDirs.make("openclaw-late-imports-"), "late-imports.jsonl");
    instance = await createOpenClawTestInstance({
      name: "late-imports-active",
      signal,
      config: {
        update: { checkOnStart: false },
        ...restartModelConfig(model, undefined),
      },
      stopTimeoutMs: 30_000,
      gracefulShutdownTimeoutMs: 60_000,
      env: {
        ...restartResumeEnv,
        NODE_OPTIONS: `--import=${probe}`,
        OPENCLAW_TEST_LATE_IMPORT_LOG: log,
        OPENCLAW_NIX_MODE: undefined,
      },
    });
    await instance.startGateway();
    expect(await instance.entrypoint()).toEqual([expect.stringMatching(/^dist\/index\.m?js$/u)]);
    const client = await connectRestartClient(instance, {}, signal);
    try {
      await client.request("chat.send", {
        sessionKey: "agent:main:main",
        message,
        idempotencyKey: randomUUID(),
      });
      await withinTest(pending.promise, signal);
    } finally {
      await client.stopAndWait();
    }
    const imports = await stopAndReadLateChunks(instance, log);
    const worker = "openclaw-agent-execution.worker.js";
    expect(existsSync(path.join("dist", "state", worker))).toBe(true);
    expect(imports.filter((edge) => edge.startsWith(`${worker} ->`))).toEqual([]);
    expect(instance.logs()).toMatch(/shutdown restart resume: .*"marked":1/u);
  },
  240_000,
);

it.skipIf(process.platform === "win32")(
  "retires a built node host's registered plugin without first-importing old chunks on stop",
  async ({ signal, onTestFinished }) => {
    const root = tempDirs.make("openclaw-node-shutdown-");
    const plugin = path.join(root, "plugin");
    const log = path.join(root, "late-imports.jsonl");
    const serviceLog = path.join(root, "node.log");
    const pidFile = path.join(root, "node.pid");
    const disposed = path.join(root, "disposed");
    writeRegistryPackagePlugin(plugin, { pluginId: "shutdown-probe" });
    await writeFile(
      path.join(plugin, "index.ts"),
      `import { appendFileSync, writeFileSync } from "node:fs";
       export default { register(api) {
         writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
         api.lifecycle.onDispose(() => appendFileSync(${JSON.stringify(disposed)}, "disposed\\n"));
       } };`,
    );
    instance = await createOpenClawTestInstance({
      name: "node-shutdown",
      config: {
        plugins: { allow: ["shutdown-probe"], load: { paths: [plugin] } },
        logging: { level: "info", file: serviceLog },
      },
      env: {
        NODE_OPTIONS: `--import=${probe}`,
        OPENCLAW_TEST_LATE_IMPORT_LOG: log,
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_TEST_FILE_LOG: "1",
      },
      signal,
    });
    const endpoint = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () => createServer((socket) => socket.destroy()),
    });
    onTestFinished(async () => {
      await endpoint.releaseListener();
      await endpoint.claim.release();
    });
    const connected = once(endpoint.listener, "connection", { signal });
    const command = instance.cli(
      ["node", "run", "--host", "127.0.0.1", "--port", String(endpoint.claim.port)],
      { timeoutMs: 45_000 },
    );
    await Promise.race([
      connected,
      command.then((result) => {
        throw new Error(result.stderr || "node exited before connecting");
      }),
    ]);
    await vi.waitFor(
      async () => expect(await readFile(serviceLog, "utf8")).toContain("advertised commands"),
      { timeout: 10_000 },
    );
    const pid = Number(await readFile(pidFile, "utf8"));
    writeFileSync(`${log}.sigterm`, "");
    process.kill(pid, "SIGTERM");
    const result = await command;
    expect(result.stderr).not.toMatch(/CLI cleanup failed|ERR_MODULE_NOT_FOUND/u);
    expect(await readFile(disposed, "utf8")).toBe("disposed\n");
    const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
    expect(lateChunkImports(lines)).toEqual([]);
  },
  60_000,
);
