import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withWorktreeGitConfig } from "../agents/worktrees/checkout-git-config.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "../agents/worktrees/git.js";
import { removeManagedCheckout } from "../agents/worktrees/removal-git.js";
import * as commandExec from "../process/exec.js";
import { createDeferredCore } from "../shared/deferred.js";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreTimersAndMocks);

it("joins admitted recovery despite caller cancellation and the checkout removal deadline", async () => {
  const directory = dirs.make("openclaw-settled-git-");
  const release = path.join(directory, "release");
  const ready = createDeferredCore();
  const controller = new AbortController();
  const run = commandExec.runCommandWithTimeout;
  vi.spyOn(commandExec, "runCommandWithTimeout").mockImplementation(async (_argv, options) =>
    run(
      [
        process.execPath,
        "-e",
        `
        const fs = require('node:fs');
        const dir = process.argv[1];
        const watcher = fs.watch(dir, () => {
          if (fs.existsSync(dir + '/release')) watcher.close();
        });
        process.stdout.write('ready\\n');
      `,
        directory,
      ],
      {
        ...(typeof options === "number" ? { timeoutMs: options } : options),
        onOutputChunk: () => {
          ready.resolve();
        },
      },
    ),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const removal = withWorktreeGitConfig(directory, false, {}, (git) =>
    removeManagedCheckout(
      {
        id: "fixture",
        name: "fixture",
        repoRoot: directory,
        repoFingerprint: "fixture",
        path: path.join(directory, "fixture"),
        branch: "openclaw/fixture",
        baseRef: "HEAD",
        ownerKind: "manual",
        createdAt: 1,
        lastActiveAt: 1,
      },
      git,
      true,
      "recovery",
      undefined,
      controller.signal,
    ),
  );
  try {
    await Promise.race([
      ready.promise,
      removal.then(() => {
        throw new Error("child exited before admission");
      }),
    ]);
    controller.abort();
    await vi.advanceTimersByTimeAsync(WORKTREE_CHECKOUT_TIMEOUT_MS + 1_000);
    await fs.writeFile(release, "settle");
    await expect(removal).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
    await fs.writeFile(release, "settle");
    await removal;
  }
});
