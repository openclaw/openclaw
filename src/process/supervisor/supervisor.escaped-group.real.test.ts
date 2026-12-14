import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";
import { runWithProcessCleanupBudget } from "./cleanup-budget.js";
import { createProcessSupervisor } from "./supervisor.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// GNU timeout and setsid move a command out of the anchor's process group, so
// the anchor's group signals miss it while it keeps the lineage descriptor open.
it.skipIf(process.platform !== "darwin").each([
  { name: "exits on TERM, shutdown", ignoreTerm: false, shutdown: true },
  { name: "ignores TERM, shutdown", ignoreTerm: true, shutdown: true },
  { name: "ignores TERM, plain stop", ignoreTerm: true, shutdown: false },
])(
  "settles a command whose descendant left the group: $name",
  async ({ ignoreTerm, shutdown }) => {
    const cwd = tempDirs.make("openclaw-escaped-group-");
    const pidPath = path.join(cwd, "escapee.pid");
    const supervisor = createProcessSupervisor();
    const scopeKey = `escaped-group:${cwd}`;
    const closeScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "required-all" });
    // The trailing `:` keeps the root shell alive in the anchor group.
    const escapee = `${ignoreTerm ? '$SIG{TERM}="IGNORE"; ' : ""}setpgrp(0,0); open my $f, ">", "escapee.pid"; print $f $$; close $f; exec "sleep", "30"`;
    const run = await supervisor.spawn({
      mode: "anchored-shell",
      command: `perl -e '${escapee}'; :`,
      scopeKey,
      cwd,
    });
    let pid: number | undefined;
    try {
      await expect
        .poll(
          () => {
            try {
              return (pid = Number(readFileSync(pidPath, "utf8")) || undefined);
            } catch {
              return undefined;
            }
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      const startedAt = performance.now();
      runWithProcessCleanupBudget(
        shutdown ? { deadline: startedAt + 60_000, warn() {} } : undefined,
        () => run.cancel("manual-cancel"),
      );
      const extinction = run.waitForExtinction!();
      if (ignoreTerm) {
        // Not found after its parent died: settlement is bounded, not confirmed.
        await expect(extinction).rejects.toThrow("hard deadline");
        expect(performance.now() - startedAt).toBeLessThan(15_000);
        expect(isAlive(pid!)).toBe(true);
      } else {
        await extinction;
        expect(performance.now() - startedAt).toBeLessThan(5_000);
      }
    } finally {
      killPidIfAlive(pid);
      await closeScope().catch(() => {});
      await supervisor.shutdown().catch(() => {});
    }
  },
  40_000,
);
