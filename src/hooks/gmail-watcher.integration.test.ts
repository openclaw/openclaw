import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import {
  isProcessAlive as alive,
  waitForProcessExit,
} from "../../test/scripts/live-process-fixture.test-support.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { serviceChildHostTransportPrelude } from "../process/supervisor/adapters/child.service-lifecycle.test-support.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { startGmailWatcher, stopGmailWatcher } from "./gmail-watcher.js";
import { createGmailConfig } from "./gmail.test-support.js";

const describePosix = process.platform === "win32" ? describe.skip : describe;

async function openGogFixture() {
  const receipts = await openFixtureReceiptChannel();
  const tmpDir = mkdtempSync(join(tmpdir(), "openclaw-gog-integration-"));
  const pids: number[] = [];
  const pushToken = randomBytes(24).toString("hex");
  const hookToken = randomBytes(24).toString("hex");
  const transportReceipt = join(tmpDir, "transport.json");
  onTestFinished(async () => {
    try {
      await stopGmailWatcher();
    } catch {}
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
    await receipts.close();
  });

  const helperPath = join(tmpDir, "credential-helper.mjs");
  const helperPidPath = join(tmpDir, "helper.pid");
  const writeScript = (filePath: string, lines: string[]) =>
    writeFileSync(filePath, lines.join("\n"));
  writeScript(helperPath, [
    fixtureReceiptClientSource(receipts.endpoint),
    'import { renameSync, writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(transportReceipt)}, JSON.stringify({
        push: process.env.OPENCLAW_GOG_WATCH_PUSH_TOKEN === ${JSON.stringify(pushToken)},
        hook: process.env.OPENCLAW_GOG_WATCH_HOOK_TOKEN === ${JSON.stringify(hookToken)},
        argvClean: !process.argv.some(arg => arg.includes(${JSON.stringify(pushToken)}) || arg.includes(${JSON.stringify(hookToken)}))
      }));`,
    'process.on("SIGTERM", () => {});',
    "setInterval(() => {}, 1000);",
    `writeFileSync(${JSON.stringify(`${helperPidPath}.tmp`)}, [process.ppid, process.pid].join(" "));`,
    `renameSync(${JSON.stringify(`${helperPidPath}.tmp`)}, ${JSON.stringify(helperPidPath)});`,
    `sendReceipt(${JSON.stringify(helperPidPath)}, "ready");`,
  ]);

  const gogScript = join(tmpDir, "gog");
  writeScript(gogScript, [
    "#!/bin/bash",
    'case "$*" in',
    '  *"schema gmail watch serve"*) echo \'{ "schema_version": 1, "command": { "type": "command", "name": "serve", "flags": [{"name":"token","type":"string"},{"name":"hook-token","type":"string"},{"name":"token-env","type":"string"},{"name":"hook-token-env","type":"string"}] } }\'; exit 0 ;;',
    '  *"watch start"*) echo "[gog] watch registered"; exit 0 ;;',
    '  *"watch serve"*)',
    `    ${JSON.stringify(process.execPath)} ${JSON.stringify(helperPath)} "$@" &`,
    "    trap 'echo \"[gog] SIGTERM (child NOT killed)\"; exit 0' TERM",
    "    while true; do sleep 0.3; done ;;",
    "esac",
  ]);
  chmodSync(gogScript, 0o755);

  vi.stubEnv("PATH", `${tmpDir}:${process.env["PATH"] ?? ""}`);
  const config = createGmailConfig("integration@example.com");
  config.hooks!.token = hookToken;
  config.hooks!.gmail!.pushToken = pushToken;

  return {
    config,
    pids,
    tmpDir,
    ready: receipts.waitFor(helperPidPath, "ready").then(() => {
      pids.push(...readFileSync(helperPidPath, "utf8").split(" ").map(Number));
    }),
    readTransport: () => JSON.parse(readFileSync(transportReceipt, "utf8")),
  };
}

describePosix("gmail-watcher process-tree shutdown (integration)", () => {
  it("stopGmailWatcher removes gog and its credential-helper descendant", async ({ signal }) => {
    const { config, pids, ready, readTransport } = await openGogFixture();
    const wait = <T>(work: Promise<T>) => withinTest(work, signal);
    const result = await wait(
      startGmailWatcher(config, {
        scheduler: createTestGatewayScheduler(),
        signal,
      }),
    );

    expect(result.started).toBe(true);

    await wait(ready);

    expect(pids.map(alive)).toEqual([true, true]);
    expect(readTransport()).toEqual({
      push: true,
      hook: true,
      argvClean: true,
    });

    await wait(stopGmailWatcher());

    await Promise.all(pids.map((pid) => waitForProcessExit(pid, signal)));
    expect(pids.map(alive)).toEqual([false, false]);
  }, 15_000);

  it.runIf(process.platform === "linux").for([
    { name: "with the native reaper", env: {} },
    { name: "without the optional native reaper", env: { PROC_SAFE_NATIVE: "off" } },
  ])(
    "removes gog and its helper when the Gateway is killed $name",
    { timeout: 30_000 },
    async ({ env }, { signal }) => {
      const { config, pids, ready, tmpDir } = await openGogFixture();
      const prelude = await serviceChildHostTransportPrelude(tmpDir);
      const watcher = new URL("./gmail-watcher.ts", import.meta.url);
      const scheduler = new URL("../infra/gateway-scheduler.ts", import.meta.url);
      const gateway = spawn(
        process.execPath,
        [
          ...resolveRuntimeWorkerArgv(watcher).slice(0, -1),
          "--input-type=module",
          "-e",
          `${prelude}
           const { GatewayScheduler } = await import(${JSON.stringify(scheduler.href)});
           const { startGmailWatcher } = await import(${JSON.stringify(watcher.href)});
           const result = await startGmailWatcher(${JSON.stringify(config)}, {
             scheduler: new GatewayScheduler(),
           });
           if (!result.started) throw new Error(result.reason);`,
        ],
        { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] },
      );
      const exited = once(gateway, "exit");
      try {
        await withinTest(
          awaitGateBeforeSettlement(ready, exited, "Gateway exited before gog started"),
          signal,
        );
        expect(pids.map(alive)).toEqual([true, true]);
        gateway.kill("SIGKILL");
        expect((await exited)[1]).toBe("SIGKILL");
        await Promise.all(pids.map((pid) => waitForProcessExit(pid, signal)));
      } finally {
        gateway.kill("SIGKILL");
        await exited;
      }
    },
  );
});
