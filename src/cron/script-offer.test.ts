import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { CronRunLogEntry } from "./run-log-types.js";
import {
  compareCronJobWithCheck,
  compareCronJobWithScript,
  createCronScriptEvidenceCollector,
  scriptEvidenceDefinition,
} from "./script-offer.js";

const job = {
  name: "Disk check",
  sessionTarget: "isolated",
  message: "Run `cat disk.txt`. If usage is at or above 85, say so. Otherwise reply NO_REPLY.",
  configRevision: "rev-1",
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
    usage === undefined ? undefined : { args: { command: "cat disk.txt" }, value: usage };
  return { entry, evidence: { definition, ...(reading ? { reading } : {}) } };
}

/** Oldest first in, newest first out, like run history. */
function history(usages: Array<number | undefined>) {
  return usages.map((usage, index) => run(index, usage)).toReversed();
}

function offerAfterMatchingRuns(
  message: string,
  fixture: { values?: number[]; command?: string; alert?: (value: number) => string } = {},
) {
  const candidate = { ...job, message };
  const candidateDefinition = scriptEvidenceDefinition(candidate);
  const samples = history(fixture.values ?? [72, 93, 81, 87, 70, 92, 77, 88]);
  return compareCronJobWithScript(
    candidate,
    samples.map(({ entry, evidence }) => {
      const value = evidence.reading!.value;
      return {
        entry: entry.summary && fixture.alert ? { ...entry, summary: fixture.alert(value) } : entry,
        evidence: {
          definition: candidateDefinition,
          reading: { args: { command: fixture.command ?? "cat disk.txt" }, value },
        },
      };
    }),
  );
}

async function runScript(script: string, output: string) {
  const exec = async () => ({ status: "completed", exitCode: 0, aggregated: output });
  return (await vm.runInNewContext(`(async () => {\n${script}\n})()`, { exec })) as {
    notify?: string;
  };
}

describe("compareCronJobWithScript", () => {
  it("offers a script that keeps the instructed limit once held-out runs agree", async () => {
    const offer = compareCronJobWithScript(job, history([62, 91, 70, 88, 55, 93]));

    expect(offer).toMatchObject({
      checkedRuns: 4,
      tokensPerRun: 6_000,
      configRevision: "rev-1",
    });
    await expect(runScript(offer!.script, "85\n")).resolves.toEqual({
      notify: "Disk usage is 85%, above the limit.",
    });
    await expect(runScript(offer!.script, "84\n")).resolves.toEqual({});
    await expect(runScript(offer!.script, "96 errors: 0\n")).rejects.toThrow();
  });

  it("preserves dashboard outcomes without changing the alert text or quiet checks", async () => {
    const runs = history([62, 91, 70, 88, 55, 93]);
    for (const { entry } of runs) {
      entry.result = entry.summary
        ? { outcome: "needs_attention", summary: entry.summary }
        : { outcome: "no_change" };
    }
    const offer = compareCronJobWithScript(job, runs)!;
    const summary = "Disk usage is 96%, above the limit.";
    await expect(runScript(offer.script, "96")).resolves.toEqual({
      notify: summary,
      result: { outcome: "needs_attention", summary },
    });
    await expect(runScript(offer.script, "55")).resolves.toEqual({
      result: { outcome: "no_change" },
    });
    runs[0]!.entry.result = { outcome: "done", summary: runs[0]!.entry.summary! };
    expect(compareCronJobWithScript(job, runs)).toBeUndefined();
  });

  it("keeps an unseen exception on the agent even when every recorded decision matches", () => {
    const prompt = job.message.replace(
      "say so",
      "say so, like: Disk usage is 91%, above the 85% limit",
    );
    expect(offerAfterMatchingRuns(prompt)?.checkedRuns).toBe(6);
    expect(
      offerAfterMatchingRuns(prompt.replace("85, say so", "85 except at exactly 90%, say so")),
    ).toBeUndefined();
    expect(offerAfterMatchingRuns(prompt + " Maintenance windows are silent.")).toBeUndefined();
  });

  it("binds a named metric to the printed reading, not to an unrelated or converted field", () => {
    const prompt = [
      "Run `cat disk.txt`. Alert if the allocation skew is at or above 85%.",
      'For an alert, say "Allocation skew: N%." with N replaced by the reading.',
      "Otherwise stay quiet.",
      "Example reply: “Allocation skew is 91%, above the 85% limit.”",
    ].join(" ");
    const fixture = { alert: (n: number) => `Allocation skew: ${n}%.` };
    expect(offerAfterMatchingRuns(prompt, fixture)?.checkedRuns).toBe(6);
    expect(
      offerAfterMatchingRuns(prompt.replace("the allocation skew", "the free space"), fixture),
    ).toBeUndefined();
    expect(
      offerAfterMatchingRuns(
        prompt.replace("the allocation skew", "twice the allocation skew"),
        fixture,
      ),
    ).toBeUndefined();
    expect(offerAfterMatchingRuns(prompt.replace("N%.", "N seconds."), fixture)).toBeUndefined();
    expect(
      offerAfterMatchingRuns(prompt + "\nNever repeat the call on holidays.", fixture),
    ).toBeUndefined();
  });

  it("requires alerts to demonstrate a unitful command's raw reading, not just the same choices", () => {
    const command = "get-temperature --unit F";
    const message = `Run ${command}. Alert if reading is above 85°C. Otherwise stay quiet.`;
    const fixture = {
      command,
      // All classifications agree with raw >85. At a later 90°F the two rules diverge.
      values: [62, 191, 70, 188, 55, 193],
      alert: (value: number) => `Temperature: ${(((value - 32) * 5) / 9).toFixed(1)} °C.`,
    };
    expect(offerAfterMatchingRuns(message, fixture)).toBeUndefined();
    const withFormat =
      message + ' For an alert, say "Temperature: N °C." with N replaced by the reading.';
    expect(offerAfterMatchingRuns(withFormat, fixture)).toBeUndefined();
    expect(
      offerAfterMatchingRuns(withFormat, {
        ...fixture,
        values: [62, 191, 70, 191, 55, 191],
        alert: (n) => `Temperature: ${n} °C.`,
      }),
    ).toBeUndefined();
  });

  it("preserves a literal alert without inventing a reading or a fallback", async () => {
    const message =
      'Run cat disk.txt. Alert if reading is at or above 85. For an alert, say "DISK FULL". Otherwise stay quiet.';
    const fixture = { alert: () => "DISK FULL" };
    const offer = offerAfterMatchingRuns(message, fixture);
    expect(offer).toBeDefined();
    await expect(runScript(offer!.script, "90")).resolves.toEqual({ notify: "DISK FULL" });
    expect(offerAfterMatchingRuns(job.message, fixture)).toBeUndefined();
  });

  it("makes no offer from quiet runs, past a run it could not check, or after an edit", () => {
    expect(compareCronJobWithScript(job, history([62, 70, 55, 67, 60]))).toBeUndefined();

    expect(
      compareCronJobWithScript(job, history([62, 91, 70, undefined, 55, 93, 64])),
    ).toBeUndefined();

    const edited = { ...job, message: job.message.replace("disk.txt", "other.txt") };
    expect(compareCronJobWithScript(edited, history([62, 91, 70, 88, 55, 93]))).toBeUndefined();

    const twoLimits = { ...job, message: `${job.message} Also say so below 10.` };
    const twoLimitRuns = history([62, 91, 70, 88, 55, 93]).map(({ entry, evidence }) => ({
      entry,
      evidence: { ...evidence, definition: scriptEvidenceDefinition(twoLimits) },
    }));
    expect(compareCronJobWithScript(twoLimits, twoLimitRuns)).toBeUndefined();

    const thousands = { ...job, message: job.message.replace("85", "85,000") };
    const thousandRuns = history([62, 91_000, 70, 88_000, 55, 93_000]).map(
      ({ entry, evidence }) => ({
        entry,
        evidence: { ...evidence, definition: scriptEvidenceDefinition(thousands) },
      }),
    );
    expect(compareCronJobWithScript(thousands, thousandRuns)).toBeUndefined();

    expect(
      compareCronJobWithScript(job, history([undefined, 62, 91, 70, 88, 55, 93])),
    ).toBeUndefined();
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

    const paced = createCronScriptEvidenceCollector("d");
    paced.started("a", "exec", { command: "cat disk.txt" });
    paced.finished("a", { details: { aggregated: "91\n" } });
    paced.started("b", "automations", { action: "record_result", outcome: "changed" });
    expect(paced.evidence().reading?.value).toBe(91);
    paced.started("c", "automations", { action: "next_check", in: "5m" });
    expect(paced.evidence()).toEqual({ definition: "d" });

    const twoNumbers = createCronScriptEvidenceCollector("d");
    twoNumbers.started("a", "exec", { command: "check-disk" });
    twoNumbers.finished("a", { details: { aggregated: "usage 91 errors 1\n" } });
    expect(twoNumbers.evidence()).toEqual({
      definition: "d",
      call: { args: { command: "check-disk" }, output: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });
});

describe("compareCronJobWithCheck", () => {
  const command = "ci builds --failed --since 24h --json";
  const builds = {
    sessionTarget: "isolated",
    scheduleKind: "every",
    hasTrigger: false,
    message: `Run: ${command}. If a build failed that you have not told me about yet, tell me which one. Otherwise reply NO_REPLY.`,
    configRevision: "rev-1",
  };
  /** Oldest first: each run's printed output and what the agent said, if anything. */
  function buildHistory(runs: Array<[output: string, told?: string]>, message = builds.message) {
    const runDefinition = scriptEvidenceDefinition({ message });
    return runs
      .map(([output, told], index) => ({
        entry: {
          ts: index * 900_000,
          jobId: "builds",
          action: "finished" as const,
          status: "ok" as const,
          ...(told ? { summary: told } : {}),
          usage: { total_tokens: 9_000 },
        },
        evidence: { definition: runDefinition, call: { args: { command }, output } },
      }))
      .toReversed();
  }
  const runs: Array<[string, string?]> = [
    ["a"],
    ["a"],
    ["a"],
    ["b", "web-app failed"],
    ["b"],
    ["b"],
    ["c"],
    ["c"],
  ];

  it("offers a check that starts the agent on new output and once a day", async () => {
    const offer = compareCronJobWithCheck(builds, buildHistory(runs));
    expect(offer).toMatchObject({ kind: "check", checkedRuns: 5, tokensPerRun: 9_000 });
    expect(offer?.runs?.[4]).toEqual({
      runAtMs: 3 * 900_000,
      changed: true,
      fires: true,
      summary: "web-app failed",
    });
    const check = async (output: string, state: unknown, now: number, exitCode = 0) =>
      (await vm.runInNewContext(`(async () => {\n${offer!.script}\n})()`, {
        exec: async () => ({ status: "completed", exitCode, aggregated: output }),
        trigger: { state },
        Date: { now: () => now },
      })) as { fire: boolean; state?: unknown };
    const first = await check("a", undefined, 0);
    expect(first.fire).toBe(true);
    await expect(check("a", first.state, 60_000)).resolves.toEqual({ fire: false });
    await expect(check("b", first.state, 60_000)).resolves.toMatchObject({ fire: true });
    await expect(check("a", first.state, 86_400_000)).resolves.toMatchObject({ fire: true });
    await expect(check("down", first.state, 60_000, 1)).resolves.toMatchObject({ fire: true });
  });

  it("makes no offer when unchanged output alerted or the instructions count time", () => {
    const repeatedAlert = runs.with(5, ["b", "web-app still failing"]);
    expect(compareCronJobWithCheck(builds, buildHistory(repeatedAlert))).toBeUndefined();
    for (const message of [
      `Run: ${command}. Tell me if a build is still failing after 2 days.`,
      `Run: ${command}. Notify me at 1200 UTC if a build failed. Otherwise reply NO_REPLY.`,
    ]) {
      expect(
        compareCronJobWithCheck({ ...builds, message }, buildHistory(runs, message)),
      ).toBeUndefined();
    }
  });
});
