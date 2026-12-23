import { spawnSync } from "node:child_process";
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

it.skipIf(process.platform === "win32")(
  "stops a built Gateway without first-importing a module after SIGTERM",
  async () => {
    const log = path.join(tempDirs.make("openclaw-late-imports-"), "late-imports.jsonl");
    instance = await createOpenClawTestInstance({
      name: "late-imports",
      stopTimeoutMs: 30_000,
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
    const child = instance.child;
    const snapshots: string[] = [];
    const stopStartedAt = Date.now();
    const snapshot = () => {
      const ps = spawnSync("ps", ["-eo", "pid,ppid,pgid,sid,stat,wchan:24,etimes,args"], {
        encoding: "utf8",
      }).stdout;
      snapshots.push(
        `+${Date.now() - stopStartedAt}ms\n${ps
          .split("\n")
          .filter((line) => /openclaw|sqlite|bun|relay|anchor/u.test(line))
          .map((line) => line.slice(0, 230))
          .join("\n")}`,
      );
    };
    const timers = [50, 1500, 4000].map((delay) => setTimeout(snapshot, delay));
    await instance.stopGateway();
    timers.forEach(clearTimeout);
    snapshots.push(`stopped after ${Date.now() - stopStartedAt}ms`);

    expect(
      { exitCode: child?.exitCode, signalCode: child?.signalCode },
      [
        ...instance
          .logs()
          .split("\n")
          .filter((line) => !/startup (?:phase|trace):/u.test(line))
          .slice(-80),
        ...snapshots,
      ].join("\n"),
    ).toEqual({ exitCode: 0, signalCode: null });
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
