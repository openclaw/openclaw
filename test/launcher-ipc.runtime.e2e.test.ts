import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { terminateManagedChild } from "../scripts/lib/managed-child-process.mts";
import { resolveTestNodeExecPath } from "../src/test-utils/node-process.js";
import { acquireTestPortBlock } from "../src/test-utils/port-claims.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// Runtime tier: only the built candidate, real Node IPC and real Gateway readiness
// can prove that process replacement has not disconnected the resident launcher.
it(
  "sends the launcher ready frame with an inherited compile cache",
  { timeout: 90_000 },
  async ({ signal }) => {
    const home = tempDirs.make("openclaw-launcher-ipc-");
    const claim = await acquireTestPortBlock({ offsets: [0, 1, 2] });
    const config = path.join(home, "openclaw.json");
    await fs.writeFile(
      config,
      JSON.stringify({
        gateway: {
          mode: "local",
          port: claim.port,
          auth: { mode: "none" },
          controlUi: { enabled: false },
        },
        plugins: { enabled: false },
      }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
    );
    delete env.NODE_DISABLE_COMPILE_CACHE;
    delete env.NODE_OPTIONS;
    const child = fork(
      path.resolve("dist/index.js"),
      ["gateway", "run", "--port", String(claim.port)],
      {
        execPath: resolveTestNodeExecPath(),
        execArgv: [],
        env: {
          ...env,
          HOME: home,
          OPENCLAW_STATE_DIR: path.join(home, "state"),
          OPENCLAW_CONFIG_PATH: config,
          OPENCLAW_LAUNCHER_IPC: "1",
          OPENCLAW_RELEASE_LAUNCHER_FORWARDED: "1",
          NODE_COMPILE_CACHE: path.join(home, "inherited-cache"),
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        detached: process.platform !== "win32",
      },
    );
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk;
    });
    const closed = once(child, "close");
    try {
      const { promise: ready, resolve, reject } = Promise.withResolvers<unknown>();
      child.on("message", (message) => {
        if (
          message &&
          typeof message === "object" &&
          "type" in message &&
          message.type === "openclaw.ready"
        ) {
          resolve(message);
        }
      });
      child.once("error", reject);
      child.once("disconnect", () =>
        reject(new Error(`Candidate lost launcher IPC before ready: ${output}`)),
      );
      child.once("close", (code, exitSignal) =>
        reject(new Error(`Candidate closed (${code ?? exitSignal}): ${output}`)),
      );
      signal.addEventListener(
        "abort",
        () => reject(new Error(`No launcher ready frame: ${output}`)),
        { once: true },
      );
      const message = await ready;
      expect(message).toMatchObject({ type: "openclaw.ready", buildId: expect.any(String) });
      expect(child.connected).toBe(true);
    } finally {
      terminateManagedChild(child, "SIGKILL");
      await closed;
      await claim.release();
    }
  },
);
