// Built Gateway shutdown must not first-import modules: an in-place update replaces
// hashed dist chunks under the running process (#160674, #185730).
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { writeRegistryPackagePlugin } from "../../src/plugins/test-helpers/plugin-registry-snapshot.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../helpers/openclaw-test-instance.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const probe = fileURLToPath(new URL("../helpers/gateway-late-import-probe.mjs", import.meta.url));
let instance: OpenClawTestInstance | undefined;
afterEach(async () => {
  await instance?.cleanup();
  instance = undefined;
});

/** Hashed dist chunks first imported after SIGTERM by a module loaded before it. */
function lateChunkImports(lines: string[]) {
  return lines.flatMap((line) => {
    const [, parent, specifier, fromLoadedModule] = JSON.parse(line) as [
      number,
      string | null,
      string,
      boolean,
    ];
    // Only hashed chunks vanish in a swap. Stable entries, workers started after
    // SIGTERM, and dependencies resolve in the replacement tree.
    return fromLoadedModule &&
      !parent?.includes("/node_modules/") &&
      /^\.\.?\/(?:.*\/)?[^/]+-[\w-]{8}\.mjs$/u.test(specifier)
      ? [`${path.basename(parent ?? "")} -> ${specifier}`]
      : [];
  });
}

// Windows stops the test Gateway with taskkill, which delivers no SIGTERM to observe.
it.skipIf(process.platform === "win32")(
  "stops a built Gateway without first-importing a module after SIGTERM",
  async () => {
    const log = path.join(tempDirs.make("openclaw-late-imports-"), "late-imports.jsonl");
    instance = await createOpenClawTestInstance({
      name: "late-imports",
      // A full Gateway close needs more than the fixture's quick-stop default.
      stopTimeoutMs: 30_000,
      env: {
        NODE_OPTIONS: `--import=${probe}`,
        OPENCLAW_TEST_LATE_IMPORT_LOG: log,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      },
    });
    await instance.startGateway();
    expect(await instance.entrypoint()).toEqual([expect.stringMatching(/^dist\/index\.m?js$/u)]);
    // Retention starts independently of post-ready maintenance and loads its own worker.
    // Let both startup paths settle before measuring shutdown's first imports.
    await vi.waitFor(
      () => {
        const logs = instance?.logs();
        expect(logs).toMatch(/startup (?:phase|trace): post-ready\.startup-maintenance \d/u);
        expect(logs).toContain("Session registry maintenance completed");
      },
      { timeout: 60_000, interval: 250 },
    );
    const child = instance.child;
    await instance.stopGateway();

    expect(child?.exitCode).toBe(0);
    // The preload observed the stop signal, so an empty log is a real result.
    expect(existsSync(`${log}.sigterm`)).toBe(true);
    const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
    expect(lateChunkImports(lines)).toEqual([]);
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
    // The first connection happens after node-host signal handlers and the plugin are ready.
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
    // Do not mistake an in-flight startup write from the logging worker for shutdown work.
    await vi.waitFor(
      async () => expect(await readFile(serviceLog, "utf8")).toContain("advertised commands"),
      { timeout: 10_000 },
    );
    const pid = Number(await readFile(pidFile, "utf8"));
    // Mark the swap boundary without installing an extra SIGTERM handler in the CLI.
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
