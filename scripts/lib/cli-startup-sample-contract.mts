type CliStartupSample = {
  exitCode: number | null;
  signal: string | null;
  maxRssMb: number | null;
  timedOut?: boolean;
  stdoutTail?: string;
  stderrTail?: string;
  memory?: { error?: string };
};

type CliStartupCaseSamples = {
  id: string;
  expectedExitCodes?: readonly number[];
  expectedNonzeroOutputIncludes?: readonly string[];
  warmupSamples?: readonly CliStartupSample[];
  samples: readonly CliStartupSample[];
};

export function collectFailedSamples(result: {
  entry: string;
  cases: readonly CliStartupCaseSamples[];
}): string[] {
  const failures: string[] = [];
  for (const commandCase of result.cases) {
    if (commandCase.samples.length === 0) {
      failures.push(`${result.entry} ${commandCase.id}: no measured samples`);
    }
    for (const [sampleKind, samples] of [
      ["warmup", commandCase.warmupSamples ?? []],
      ["sample", commandCase.samples],
    ] as const) {
      for (const [sampleIndex, sample] of samples.entries()) {
        const label = `${result.entry} ${commandCase.id} ${sampleKind} ${sampleIndex + 1}`;
        const expectedExitCodes = new Set(commandCase.expectedExitCodes ?? [0]);
        if (sample.timedOut === true) {
          failures.push(`${label}: timed out`);
        } else if (sample.signal !== null) {
          failures.push(`${label}: exited via signal ${sample.signal}`);
        } else if (!expectedExitCodes.has(sample.exitCode ?? -1)) {
          failures.push(`${label}: exited with code ${String(sample.exitCode)}`);
        } else if (sample.maxRssMb === null) {
          failures.push(
            `${label}: did not report max RSS${sample.memory?.error ? ` (${sample.memory.error})` : ""}`,
          );
        } else if (sample.exitCode !== 0) {
          const output = `${sample.stdoutTail ?? ""}\n${sample.stderrTail ?? ""}`;
          const missing = (commandCase.expectedNonzeroOutputIncludes ?? []).filter(
            (snippet) => !output.includes(snippet),
          );
          if (missing.length > 0) {
            failures.push(
              `${label}: exited with expected code ${String(
                sample.exitCode,
              )} but output did not match expected clean-state markers (${missing.join(", ")})`,
            );
          }
        }
      }
    }
  }
  return failures;
}
