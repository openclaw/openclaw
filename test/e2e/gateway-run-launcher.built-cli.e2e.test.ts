import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { writeLauncher } from "../../src/update/launcher.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function createLauncherFixture() {
  const home = tempDirs.make("openclaw-launcher-args-");
  const prefix = path.join(home, "install");
  const launcher = await writeLauncher(prefix);
  await fs.symlink(path.resolve("."), path.join(prefix, "openclaw"), "junction");

  return { home, launcher };
}

it.each([
  { args: ["--port", "typo"], error: /Invalid --port/g, code: 1 },
  {
    args: [],
    config: { gateway: { mode: "local", notARealKey: true } },
    error: /OpenClaw config is invalid/g,
    code: 78,
  },
])("reports $error once and exits $code", async ({ args, config, error, code }) => {
  const { home, launcher } = await createLauncherFixture();
  const state = path.join(home, "state");
  if (config) {
    await fs.mkdir(state);
    await fs.writeFile(path.join(state, "openclaw.json"), JSON.stringify(config));
  }
  const result = await runCliProcessChild({
    nodeArgs: [launcher, "gateway", "run", ...args],
    cwd: home,
    env: {
      PATH: path.dirname(process.execPath),
      HOME: home,
      USERPROFILE: home,
      OPENCLAW_STATE_DIR: state,
      NO_COLOR: "1",
    },
  });

  expect(result.stderr.match(error)).toHaveLength(1);
  expect(result.code, result.stderr).toBe(code);
});

it("retries a missing password file and becomes ready after it arrives", async () => {
  const { home, launcher } = await createLauncherFixture();
  const file = path.join(home, "gateway-password");
  const instance = await createOpenClawTestInstance({
    name: "late-password-file",
    entrypoint: [launcher],
    gatewayArgs: ["--auth", "password", "--password-file", file],
    config: { plugins: { enabled: false } },
  });
  try {
    const [started, delivered] = await Promise.allSettled([
      instance.startGateway(),
      (async () => {
        await expect
          .poll(() => instance.logs(), { timeout: 30_000 })
          .toContain("Gateway password file");
        await fs.writeFile(file, "fixture-password", { mode: 0o600 });
      })(),
    ]);
    if (delivered.status === "rejected") {
      throw delivered.reason;
    }
    if (started.status === "rejected") {
      throw started.reason;
    }
    expect((await fetch(`http://127.0.0.1:${instance.port}/readyz`)).status).toBe(200);
  } finally {
    await instance.cleanup();
  }
});
