import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("settles the workspace sidecar off the hook thread through contention, failure, and retirement", async () => {
  const workspace = await fs.realpath(tempDirs.make("openclaw-session-memory-sidecar-"));
  const preload = path.join(workspace, "observe.mjs");
  await fs.writeFile(
    preload,
    `import files from "node:fs/promises";
import path from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { __setFsSafeTestHooksForTest } from ${JSON.stringify(import.meta.resolve("@openclaw/fs-safe/test-hooks"))};

const workspace = ${JSON.stringify(workspace)};
const events = new BroadcastChannel(workspace);
events.unref();
let releaseRestored = false;
events.addEventListener("message", (event) => {
  if (event.data === "restore release") releaseRestored = true;
});

__setFsSafeTestHooksForTest({
  beforeSidecarLockPublish(lockPath) {
    for (const scenario of ["contended", "retiring-acquisition"]) {
      if (lockPath === path.join(workspace, scenario, "memory", ".session-memory.lock")) {
        events.postMessage(scenario + " publication");
      }
    }
  },
});

const access = files.access;
files.access = async function (file, ...args) {
  if (path.dirname(file) === path.join(workspace, "write-error", "memory")) {
    throw Object.assign(new Error("test denied note path access"), { code: "EACCES" });
  }
  if (file === path.join(workspace, "retiring", "memory", "2026-12-17-1412.md")) {
    await new Promise((resolve) => {
      events.addEventListener("message", function resume(event) {
        if (event.data !== "resume retiring write") return;
        events.removeEventListener("message", resume);
        resolve();
      });
      events.postMessage("retiring write holds lock");
    });
  }
  return Reflect.apply(access, this, [file, ...args]);
};

const remove = files.rm;
files.rm = async function (file, ...args) {
  const scenario = ["release-error", "release-error-peer"].find(
    (scenario) => file === path.join(workspace, scenario, "memory", ".session-memory.lock"),
  );
  if (scenario && !releaseRestored) {
    throw Object.assign(new Error("test denied lock release"), { code: "EACCES" });
  }
  await Reflect.apply(remove, this, [file, ...args]);
  if (scenario) events.postMessage(scenario + " released");
};
`,
  );
  const { stdout } = await promisify(execFile)(
    process.versions.bun ? "node" : process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      fileURLToPath(new URL("./handler-sidecar-lock.test-support.ts", import.meta.url)),
      workspace,
    ],
    {
      env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
      timeout: 45_000,
    },
  );
  expect(stdout).toContain("session-memory sidecar checks passed");
}, 50_000);
