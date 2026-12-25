import { closeSync, openSync, writeSync } from "node:fs";

export function writeTimingReplayMemoryCapture(
  file: string,
  repository: string,
  bytesPerLog: number,
) {
  const cohorts = 16;
  const header = {
    type: "header",
    version: 2,
    repository,
    collectorRevision: "a".repeat(40),
    lower: "2026-08-21T12:00:00.000Z",
    upper: "2026-08-28T12:00:00.000Z",
    seedTooling: false,
  };
  const fillerLine =
    "2026-08-27T23:00:00.000Z ordinary build output without a timing measurement\n";
  const filler = fillerLine.repeat(Math.ceil(bytesPerLog / fillerLine.length));
  const descriptor = openSync(file, "w");
  let logs = 0;
  let codeUnits = 0;
  const write = (record: unknown) => writeSync(descriptor, JSON.stringify(record) + "\n");
  try {
    write(header);
    for (let cohort = 0; cohort < cohorts; cohort++) {
      write({
        type: "run",
        run: {
          id: 810000 + cohort,
          run_attempt: 1,
          created_at: "2026-08-27T23:00:00.000Z",
          status: "completed",
          conclusion: "success",
          event: "schedule",
          head_branch: "main",
          head_sha: header.collectorRevision,
          source: "main",
        },
      });
      for (let entry = 0; entry < (cohort < 2 ? 72 : 71); entry++) {
        const key = `memory-replay-fixture-${entry % 4}`;
        const text =
          filler +
          `2026-08-27T23:00:00.000Z [shard:${key}] begin\n` +
          `2026-08-27T23:00:20.000Z [shard:${key}] end (exit 0)\n`;
        write({
          type: "log",
          log: { kind: "compact", labels: ["blacksmith-32vcpu-ubuntu-2404"], text },
        });
        logs += 1;
        codeUnits += text.length;
      }
    }
    write({ type: "complete", runs: cohorts, logs });
  } finally {
    closeSync(descriptor);
  }
  return { cohorts, logs, codeUnits };
}
