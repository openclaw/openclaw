import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  computeWorkspaceManifest,
  prepareWorkspacePatch,
  runWorkspaceFilesystemComputation,
} from "../gateway/worker-environments/workspace-manifest-worker.js";
import { manifestFor } from "../gateway/worker-environments/workspace-recovery.test-support.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { exists, settle } from "./git-worker-lifecycle.test-support.js";
import { runWorkspaceGitCommand } from "./git-worker-workspace-command.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.unstubAllEnvs();
  await drainGlobalSingletonLifecycleState();
});

async function withBroker(
  run: (broker: ReturnType<typeof createSpawnBrokerHost>) => Promise<void>,
) {
  vi.stubEnv("OPENCLAW_GATEWAY_HOST_LIFELINE", undefined);
  const broker = createSpawnBrokerHost();
  try {
    await broker.ready();
    await runWithSpawnBroker(broker, () => run(broker));
  } finally {
    await broker.close();
  }
}

async function installGitFixture(
  directory: string,
  command: string,
  script: string,
): Promise<void> {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  await fs.writeFile(path.join(directory, "handler.cjs"), script);
  await fs.writeFile(
    path.join(directory, "git"),
    `#!/bin/sh
if [ "$3" = "$OPENCLAW_TEST_GIT_COMMAND" ] || { [ "$3" = "-c" ] && [ "$5" = "$OPENCLAW_TEST_GIT_COMMAND" ]; }; then
  exec "$OPENCLAW_TEST_NODE" "$OPENCLAW_TEST_GIT_FIXTURE/handler.cjs" "$2"
fi
exec "$OPENCLAW_TEST_REAL_GIT" "$@"
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);
  vi.stubEnv("OPENCLAW_TEST_GIT_COMMAND", command);
  vi.stubEnv("OPENCLAW_TEST_GIT_FIXTURE", directory);
  vi.stubEnv("OPENCLAW_TEST_REAL_GIT", realGit);
  vi.stubEnv("OPENCLAW_TEST_NODE", process.execPath);
}

describe.runIf(process.platform === "linux" && supportsSpawnBrokerCommandTransport())(
  "workspace Git over the stock broker",
  () => {
    it.each([
      ["fast-import", "abort"],
      ["pack-objects", "abort"],
      ["pack-objects", "broker death"],
    ] as const)(
      "joins %s and its files after %s",
      async (command, stop) => {
        const directory = tempDirs.make("workspace-git-settlement-");
        const started = path.join(directory, "started");
        const stopped = path.join(directory, "stopped");
        await installGitFixture(
          directory,
          command,
          `const fs = require("node:fs");
const path = require("node:path");
const cwd = process.argv[2];
const fastImport = process.env.OPENCLAW_TEST_GIT_COMMAND === "fast-import";
const file = path.join(cwd, fastImport ? ".git/snapshot-input" : "base.pack");
if (!fastImport) process.stdout.write("partial pack");
process.on("SIGTERM", () => {
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(stopped)}, JSON.stringify({ filePresent: fs.existsSync(file) }));
    process.exit(1);
  }, 75);
});
fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify({ cwd, pid: process.pid, ppid: process.ppid }));
setTimeout(() => process.exit(2), 8_000);
`,
        );
        await withBroker(async (broker) => {
          const abort = new AbortController();
          const pending = settle(
            computeWorkspaceManifest(
              {
                type: "workspace.reconcile.patch",
                input: {
                  payload: new TextEncoder().encode(
                    JSON.stringify({
                      root: directory,
                      stagingRoot: directory,
                      baseEntries: [],
                      appliedEntries: [],
                    }),
                  ),
                },
              },
              abort.signal,
            ),
          );
          try {
            await expect.poll(() => exists(started), { timeout: 5_000 }).toBe(true);
            const child = JSON.parse(await fs.readFile(started, "utf8"));
            expect(child.ppid).toBe(broker.pid);
            if (stop === "abort") {
              abort.abort(new Error("cancel workspace Git operation"));
            } else {
              process.kill(child.ppid, "SIGKILL");
            }
            expect((await pending).rejected).toBe(true);
            expect(JSON.parse(await fs.readFile(stopped, "utf8"))).toEqual({ filePresent: true });
            expect(await exists(`/proc/${child.pid}`)).toBe(false);
            expect(await exists(child.cwd)).toBe(false);
          } finally {
            abort.abort();
            await pending;
          }
        });
      },
      20_000,
    );

    it("keeps a partial pack within its byte cap and joins the writer", async () => {
      const directory = tempDirs.make("workspace-git-output-");
      const output = path.join(directory, "base.pack");
      await installGitFixture(
        directory,
        "pack-objects",
        "process.stdout.write(Buffer.alloc(32_768));",
      );
      await withBroker(async () => {
        const result = await runWorkspaceGitCommand(
          { kind: "output", cwd: directory, args: ["pack-objects"], path: output, maxBytes: 1_024 },
          process.env,
          new AbortController().signal,
          new Set([directory]),
        );
        expect(result.outputLimitExceeded).toBe(true);
        expect((await fs.stat(output)).size).toBeLessThanOrEqual(1_024);
        await fs.unlink(output);
      });
    });

    it("rechecks the worker grant after apply launches and before submitting the patch", async () => {
      const root = tempDirs.make("workspace-git-apply-");
      const staging = tempDirs.make("workspace-git-staged-");
      const patchPath = path.join(staging, "input.patch");
      await fs.writeFile(path.join(root, "file.txt"), "before\n");
      const after = "after workspace content\n".repeat(16_384);
      await fs.writeFile(path.join(staging, "file.txt"), after);
      const [base, current] = await Promise.all([manifestFor(root), manifestFor(staging)]);
      await withBroker(async (broker) => {
        const result = await prepareWorkspacePatch({
          root,
          stagingRoot: staging,
          baseEntries: base.entries,
          appliedEntries: current.entries,
        });
        expect(result.patch.byteLength).toBeGreaterThan(256 * 1024);
        await fs.writeFile(patchPath, result.patch);
        const input = {
          root,
          patchPath,
          appliedEntries: current.entries,
          directories: { retained: [], removed: [] },
        };
        await installGitFixture(
          staging,
          "apply",
          "process.stdin.resume(); setTimeout(() => process.exit(0), 8_000);",
        );
        let live = true;
        let applyChild: ReturnType<typeof broker.spawnExeca>["child"] | undefined;
        const spawn = broker.spawnExeca.bind(broker);
        const intercept = vi.spyOn(broker, "spawnExeca").mockImplementation((...args) => {
          const remote = spawn(...args);
          if (args[0].includes("apply")) {
            live = false;
            applyChild = remote.child;
          }
          return remote;
        });
        try {
          await expect(
            runWorkspaceFilesystemComputation(
              {
                type: "workspace.reconcile.apply",
                input,
              },
              {
                assertCurrent: () => {
                  if (!live) {
                    throw new Error("workspace apply grant revoked");
                  }
                },
              },
            ),
          ).rejects.toThrow("workspace apply grant revoked");
          expect(live).toBe(false);
          expect(applyChild?.signalCode).toBe("SIGTERM");
          expect(await fs.readFile(path.join(root, "file.txt"), "utf8")).toBe("before\n");
        } finally {
          intercept.mockRestore();
          vi.stubEnv("OPENCLAW_TEST_GIT_COMMAND", undefined);
        }
        await runWorkspaceFilesystemComputation({ type: "workspace.reconcile.apply", input });
        expect(await fs.readFile(path.join(root, "file.txt"), "utf8")).toBe(after);
      });
    });
  },
);
