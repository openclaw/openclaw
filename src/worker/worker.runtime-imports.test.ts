import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { workerImportRuntimeEntrypoints } from "./worker-import-runtime.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const runtimeUrl = resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.runtime);
const processUrl = resolveRuntimeWorkerUrl({
  currentModuleUrl: import.meta.url,
  sourceWorkerName: "worker-process",
  distWorkerPath: "legacy-finalizer/src/worker/worker-process.js",
});

describe("worker runtime imports during admission", () => {
  it.each(["standalone", "managed"])(
    "opens %s transport before loading the process shell",
    async (mode) => {
      const root = tempDirs.make("worker-early-connect-");
      const result = await runNodeScript(
        (workerArgv) => [
          "--unhandled-rejections=strict",
          ...workerArgv(runtimeUrl).slice(0, -1),
          fileURLToPath(
            new URL("./worker-process-early-connect.test-support.mjs", import.meta.url),
          ),
          processUrl.href,
          resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.launchDescriptor).href,
          resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.admission).href,
          mode,
        ],
        {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
        },
        20_000,
        { cwd: repoRoot, maxBuffer: 1024 * 1024 },
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ mode, passed: true });
    },
  );
  it.each([
    ["rejected", "rejects hello without preparing the turn runtime"],
    ["cancelled", "cancels hello without preparing the turn runtime"],
    ["import-error", "surfaces import failure and joins pending imports and workspace reads"],
    ["accepted", "prepares runtimes and workspace files after accepted hello before the turn"],
    ["prepared", "loads the turn runtime without the Gateway model-profile registry"],
  ])("%s: %s", async (mode) => {
    const root = tempDirs.make("worker-runtime-imports-");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const result = await runNodeScript(
      (workerArgv) => [
        "--unhandled-rejections=strict",
        ...workerArgv(runtimeUrl).slice(0, -1),
        fileURLToPath(
          new URL(
            mode === "prepared"
              ? "./worker-turn-imports.test-support.mjs"
              : "./worker.runtime-imports.test-support.mjs",
            import.meta.url,
          ),
        ),
        ...(mode === "prepared"
          ? [runtimeUrl.href]
          : [
              mode,
              workspace,
              runtimeUrl.href,
              resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.launchDescriptor).href,
              resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.admission).href,
              resolveRuntimeWorkerUrl(workerImportRuntimeEntrypoints.websocketData).href,
            ]),
      ],
      {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        HOME: root,
        USERPROFILE: root,
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        OPENCLAW_STATE_DIR: path.join(root, "ambient-state"),
        OPENCLAW_CONFIG_PATH: path.join(root, "ambient-config.json"),
      },
      20_000,
      { cwd: repoRoot, maxBuffer: 1024 * 1024 },
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ mode, passed: true });
  });
});
