import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { CronRunLogEntry } from "./run-log-types.js";
import { compareCronJobWithScript, readOutputNumbers } from "./script-offer.js";

const job = {
  name: "Disk check",
  sessionTarget: "isolated" as const,
  payload: {
    kind: "agentTurn" as const,
    message: "Run `cat disk.txt`. If usage is above 85, say so. Otherwise reply NO_REPLY.",
  },
};

function run(index: number, usage: number | undefined) {
  const alert = usage !== undefined && usage > 85;
  const entry: CronRunLogEntry = {
    ts: 1_000 + index,
    jobId: "disk",
    action: "finished",
    status: "ok",
    runId: `run-${index}`,
    // A NO_REPLY run on a live Gateway (2026-12-04) recorded no summary or suppression reason.
    ...(alert ? { summary: `Disk usage is ${usage}%, above the limit.` } : {}),
    usage: { total_tokens: 6_000 },
  };
  const readings =
    usage === undefined
      ? undefined
      : [{ command: "cat disk.txt", values: readOutputNumbers(`${usage}\n`) }];
  return { entry, readings };
}

/** Oldest first in, newest first out, like run history. */
function history(usages: Array<number | undefined>) {
  return usages.map((usage, index) => run(index, usage)).toReversed();
}

async function runScript(script: string, output: string) {
  const exec = async () => ({ status: "completed", exitCode: 0, aggregated: output });
  return (await vm.runInNewContext(`(async () => {\n${script}\n})()`, { exec })) as {
    notify?: string;
  };
}

describe("compareCronJobWithScript", () => {
  it("offers a script that repeats the agent's choices once held-out runs agree", async () => {
    const comparison = compareCronJobWithScript(job, history([62, 91, 70, 88, 55, 93]));

    expect(comparison?.runs["run-5"]).toEqual({ verdict: "same", choice: "alert" });
    expect(comparison?.runs["run-0"]).toBeUndefined();
    expect(comparison?.offer).toMatchObject({ checkedRuns: 4, tokensPerRun: 6_000 });
    await expect(runScript(comparison!.offer!.script, "97\n")).resolves.toEqual({
      notify: "Disk usage is 97%, above the limit.",
    });
    await expect(runScript(comparison!.offer!.script, "85\n")).resolves.toEqual({});
  });

  it("makes no offer from quiet runs alone or past a run it could not check", () => {
    expect(compareCronJobWithScript(job, history([62, 70, 55, 67, 60]))).toBeUndefined();

    const comparison = compareCronJobWithScript(job, history([62, 91, 70, undefined, 55, 93, 64]));
    expect(comparison?.runs["run-3"]).toEqual({ verdict: "unknown" });
    expect(comparison?.offer).toBeUndefined();
  });
});
