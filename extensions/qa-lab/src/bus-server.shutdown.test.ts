import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { resolveTestNodeExecPath } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it } from "vitest";
import { busServerShutdownEntrypoint } from "./bus-server-runtime.test-support.js";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeExecPath = resolveTestNodeExecPath();

// Vitest's own handles would keep an unreferenced shutdown timer alive.
it.for(["bus", "provider"])(
  "finishes %s shutdown after rejecting an upload",
  async (kind, { signal }) => {
    const run = execFileAsync(
      nodeExecPath,
      [
        ...resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(busServerShutdownEntrypoint),
          nodeExecPath,
        ),
        kind,
      ],
      { cwd: repoRoot, encoding: "utf8", signal },
    );
    // Imports have the suite deadline. Bound server startup, rejection, shutdown and exit separately.
    let deadline: NodeJS.Timeout | undefined;
    run.child.stdout?.once("data", () => {
      deadline = setTimeout(() => run.child.kill(), 20_000);
    });
    try {
      const { stdout, stderr } = await run;
      expect(stdout.trim().split(/\r?\n/u)).toEqual(["fixture-loaded", "shutdown-complete"]);
      expect(stderr).toBe("");
    } finally {
      clearTimeout(deadline);
    }
  },
);
