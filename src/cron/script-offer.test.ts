import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { CronRunLogEntry } from "./run-log-types.js";
import {
  compareCronJobWithScript,
  createCronScriptEvidenceCollector,
  readOutputNumbers,
  scriptEvidenceDefinition,
} from "./script-offer.js";

const job = {
  name: "Disk check",
  sessionTarget: "isolated",
  message: "Run `cat disk.txt`. If usage is at or above 85, say so. Otherwise reply NO_REPLY.",
};
const definition = scriptEvidenceDefinition(job);

function run(index: number, usage: number | undefined) {
  const alert = usage !== undefined && usage >= 85;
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
  const reading =
    usage === undefined
      ? undefined
      : { args: { command: "cat disk.txt" }, values: readOutputNumbers(`${usage}\n`) };
  return { entry, evidence: { definition, ...(reading ? { reading } : {}) } };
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
  it("offers a script that keeps the instructed limit once held-out runs agree", async () => {
    const comparison = compareCronJobWithScript(job, history([62, 91, 70, 88, 55, 93]));

    expect(comparison?.runs["run-5"]).toEqual({ verdict: "same", choice: "alert" });
    expect(comparison?.runs["run-0"]).toBeUndefined();
    expect(comparison?.offer).toMatchObject({ checkedRuns: 4, tokensPerRun: 6_000 });
    await expect(runScript(comparison!.offer!.script, "85\n")).resolves.toEqual({
      notify: "Disk usage is 85%, above the limit.",
    });
    await expect(runScript(comparison!.offer!.script, "84\n")).resolves.toEqual({});
  });

  it("makes no offer from quiet runs, past a run it could not check, or after an edit", () => {
    expect(compareCronJobWithScript(job, history([62, 70, 55, 67, 60]))).toBeUndefined();

    const comparison = compareCronJobWithScript(job, history([62, 91, 70, undefined, 55, 93, 64]));
    expect(comparison?.runs["run-3"]).toEqual({ verdict: "unknown" });
    expect(comparison?.offer).toBeUndefined();

    const edited = { ...job, message: job.message.replace("disk.txt", "other.txt") };
    expect(compareCronJobWithScript(edited, history([62, 91, 70, 88, 55, 93]))).toBeUndefined();
  });
});

describe("createCronScriptEvidenceCollector", () => {
  it("keeps the exec arguments and drops the reading when the run did more", () => {
    const single = createCronScriptEvidenceCollector("d");
    // An agent run on a live Gateway (2026-12-04) labeled its call with a title.
    single.started("a", "exec", {
      command: "cat disk.txt",
      title: "Read disk usage file",
      workdir: "/srv/metrics",
    });
    single.finished("a", { details: { aggregated: "91\n" } });
    expect(single.evidence().reading?.args).toEqual({
      command: "cat disk.txt",
      workdir: "/srv/metrics",
    });

    const more = createCronScriptEvidenceCollector("d");
    more.started("a", "exec", { command: "cat disk.txt" });
    more.finished("a", { details: { aggregated: "91\n" } });
    more.started("b", "exec", { command: "echo checked >> audit.log" });
    expect(more.evidence()).toEqual({ definition: "d" });
  });
});
