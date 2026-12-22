export type DifferentialStep = {
  step: string;
  exitCode: number;
  durationMs: number;
  failedExpectation?: string;
  observations: Record<string, string | number | boolean | null>;
  errorSignatures: string[];
};

export function compareReleaseSteps(baseline: DifferentialStep[], candidate: DifferentialStep[]) {
  const findings: string[] = [];
  const referenceErrors = baseline.flatMap(({ step, exitCode, failedExpectation }) =>
    failedExpectation || exitCode !== 0
      ? [`baseline: ${step}: ${failedExpectation ?? `exit ${exitCode}`}`]
      : [],
  );
  function index(steps: DifferentialStep[]) {
    const indexed = new Map(steps.map((step) => [step.step, step]));
    if (!steps.length || indexed.size !== steps.length) {
      throw new Error("Missing or duplicate step evidence");
    }
    return indexed;
  }
  const before = index(baseline);
  const after = index(candidate);
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name);
    const b = after.get(name);
    if (!a || !b) {
      findings.push(`${name}: step ${a ? "missing" : "added"}`);
      continue;
    }
    if (a.exitCode !== b.exitCode) {
      findings.push(`${name}: exit ${a.exitCode} → ${b.exitCode}`);
    }
    if (b.failedExpectation && b.failedExpectation !== a.failedExpectation) {
      findings.push(name + ": " + b.failedExpectation);
    }
    for (const key of new Set([...Object.keys(a.observations), ...Object.keys(b.observations)])) {
      if (a.observations[key] !== b.observations[key]) {
        findings.push(
          `${name}: ${key} ${JSON.stringify(a.observations[key]) ?? "(absent)"} → ${JSON.stringify(b.observations[key]) ?? "(absent)"}`,
        );
      }
    }
    for (const signature of new Set(b.errorSignatures)) {
      if (!a.errorSignatures.includes(signature)) {
        findings.push(`${name}: new error: ${signature}`);
      }
    }
    if (a.durationMs > 0 && b.durationMs >= 2 * a.durationMs) {
      findings.push(`${name}: duration ${a.durationMs} ms → ${b.durationMs} ms`);
    }
  }
  return { findings, referenceErrors };
}
