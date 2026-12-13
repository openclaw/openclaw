import fs from "node:fs";

const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:()-]{0,63}$/u;
const SECTION = /^([a-z0-9][a-z0-9._-]{0,63}) (\d+(?:\.\d+)?) s$/u;

const seconds = (ms) => `${Math.round(ms / 1000)}s`;

function stepTiming(step) {
  const name = step.name ?? step.step;
  const ms = step.durationMs ?? step.endedAtMs - step.startedAtMs;
  return typeof name === "string" && LABEL.test(name) && Number.isFinite(ms)
    ? `${name}=${seconds(ms)}`
    : undefined;
}

function doctorSections(step) {
  const line = step.diagnostics?.find(
    (entry) => typeof entry === "string" && entry.startsWith("Doctor sections: "),
  );
  if (!line || !LABEL.test(step.name ?? "")) {
    return undefined;
  }
  const sections = line
    .slice("Doctor sections: ".length)
    .split(/, |; slowest contributions: /u)
    .flatMap((entry) => {
      const match = SECTION.exec(entry);
      return match && !match[1].startsWith("pending.") && Number(match[2]) >= 1
        ? [`${match[1]}=${match[2]}s`]
        : [];
    });
  return sections.length ? `${step.name} sections: ${sections.join(", ")}` : undefined;
}

export function formatUpdateStepTimings(result) {
  const lines = [];
  const steps = Array.isArray(result?.steps) ? result.steps : [];
  const timings = steps.map(stepTiming).filter(Boolean);
  if (timings.length) {
    lines.push(`update steps: ${timings.join(", ")}`);
  }
  const phases = (Array.isArray(result?.phaseTimings) ? result.phaseTimings : []).flatMap(
    (entry) =>
      LABEL.test(entry?.phase ?? "") && Number.isFinite(entry.durationMs)
        ? [`${entry.phase}=${seconds(entry.durationMs)}`]
        : [],
  );
  if (phases.length) {
    lines.push(`update phases: ${phases.join(", ")}`);
  }
  for (const step of steps) {
    const sections = doctorSections(step);
    if (sections) {
      lines.push(`update ${sections}`);
    }
  }
  return lines;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const text = fs.readFileSync(process.argv[2], "utf8");
    for (const line of formatUpdateStepTimings(JSON.parse(text.slice(text.indexOf("{"))))) {
      console.log(line);
    }
  } catch {
    // Timing output is advisory; the caller's assertions own result validity.
  }
}
