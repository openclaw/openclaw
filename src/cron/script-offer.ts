/**
 * Compares a scheduled agent job's recorded choices with the one-command script that could
 * replace it. Runs record the numbers their `exec` reads printed; history reads replay a
 * threshold over them. Nothing here calls a tool or the model.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronJob } from "./types.js";

/** Numbers one `exec` call printed, keyed by where they sit in the output. */
export type CronRunReading = { command: string; values: Record<string, number> };

export type CronScriptRunCheck =
  | { verdict: "same" | "different"; choice: "alert" | "quiet" }
  | { verdict: "unknown" };

export type CronScriptComparison = {
  offer?: { script: string; tokensPerRun?: number; checkedRuns: number };
  runs: Record<string, CronScriptRunCheck>;
};

const MAX_READINGS = 4;
const MAX_VALUES = 24;
const MAX_COMMAND_CHARS = 500;
const MIN_CHECKED_RUNS = 4;
/** Newest runs a comparison reads; older ones no longer describe the job. */
export const MAX_COMPARED_RUNS = 20;
const NUMBER_PATTERN = /-?\d+(?:\.\d+)?/g;

function collectJsonNumbers(value: unknown, path: string[], out: Record<string, number>): void {
  if (Object.keys(out).length >= MAX_VALUES) {
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out[`json:${JSON.stringify(path)}`] = value;
  } else if (Array.isArray(value) || isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      collectJsonNumbers(child, [...path, key], out);
    }
  }
}

/** The same extraction the generated script repeats on its own output. */
export function readOutputNumbers(output: string): Record<string, number> {
  const values: Record<string, number> = {};
  const text = output.trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      collectJsonNumbers(JSON.parse(text), [], values);
      return values;
    } catch {
      // Not JSON after all: fall back to the numbers in the text.
    }
  }
  for (const [index, match] of [...text.matchAll(NUMBER_PATTERN)].slice(0, MAX_VALUES).entries()) {
    values[`text:${index}`] = Number(match[0]);
  }
  return values;
}

/** Exec output as a script sees it (`aggregated`), or the text a CLI runtime relayed. */
function toolOutputText(result: unknown): string | undefined {
  if (typeof result === "string") {
    return result;
  }
  if (!isRecord(result)) {
    return undefined;
  }
  if (isRecord(result.details) && typeof result.details.aggregated === "string") {
    return result.details.aggregated;
  }
  return Array.isArray(result.content)
    ? result.content
        .flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : []))
        .join("\n")
    : undefined;
}

/** Bounded readings from one run's `exec` calls, in call order. */
export function createCronRunReadingCollector() {
  const commands = new Map<string, string>();
  const readings: CronRunReading[] = [];
  return {
    started(toolCallId: string, name: string, args: unknown) {
      const command = isRecord(args) ? args.command : undefined;
      if (name === "exec" && typeof command === "string" && command.length <= MAX_COMMAND_CHARS) {
        commands.set(toolCallId, command);
      }
    },
    finished(toolCallId: string, result: unknown) {
      const command = commands.get(toolCallId);
      commands.delete(toolCallId);
      const output = command === undefined ? undefined : toolOutputText(result);
      if (command === undefined || output === undefined || readings.length >= MAX_READINGS) {
        return;
      }
      const values = readOutputNumbers(output);
      if (Object.keys(values).length > 0) {
        readings.push({ command, values });
      }
    },
    readings: () => (readings.length > 0 ? readings : undefined),
  };
}

export function parseCronRunReadings(value: unknown): CronRunReading[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const readings = value.flatMap((reading): CronRunReading[] => {
    if (!isRecord(reading) || typeof reading.command !== "string" || !isRecord(reading.values)) {
      return [];
    }
    const values = Object.fromEntries(
      Object.entries(reading.values).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ),
    );
    return [{ command: reading.command, values }];
  });
  return readings.length > 0 ? readings : undefined;
}

type RunFacts = {
  key: string;
  choice: "alert" | "quiet";
  readings?: CronRunReading[];
  summary?: string;
  tokens?: number;
};

function runChoice(entry: CronRunLogEntry): "alert" | "quiet" | undefined {
  if (entry.status !== "ok") {
    return undefined;
  }
  if (entry.result) {
    return entry.result.outcome === "no_change" ? "quiet" : "alert";
  }
  // A NO_REPLY turn records no summary at all; a suppressed reply was quiet on purpose too.
  return entry.summary?.trim() && !entry.deliverySuppressionReason ? "alert" : "quiet";
}

type Rule = { command: string; key: string; threshold: number; above: boolean };

function readValue(run: RunFacts, rule: Pick<Rule, "command" | "key">): number | undefined {
  return run.readings?.find((reading) => reading.command === rule.command)?.values[rule.key];
}

function decide(rule: Rule, value: number): "alert" | "quiet" {
  return (rule.above ? value > rule.threshold : value < rule.threshold) ? "alert" : "quiet";
}

/** Prefer a limit the job's own instructions name over a midpoint the history happens to allow. */
function chooseThreshold(low: number, high: number, above: boolean, message: string): number {
  const named = [...message.matchAll(NUMBER_PATTERN)]
    .map((match) => Number(match[0]))
    .find((value) => (above ? value >= low && value < high : value > low && value <= high));
  return named ?? (low + high) / 2;
}

/** The separating rule over the most runs, or none when every run made the same choice. */
function fitRule(runs: RunFacts[], message: string): Rule | undefined {
  let best: { rule: Rule; points: number } | undefined;
  const candidates = new Map<string, Pick<Rule, "command" | "key">>();
  for (const run of runs) {
    for (const reading of run.readings ?? []) {
      for (const key of Object.keys(reading.values)) {
        candidates.set(JSON.stringify([reading.command, key]), { command: reading.command, key });
      }
    }
  }
  for (const candidate of candidates.values()) {
    const points = runs.flatMap((run) => {
      const value = readValue(run, candidate);
      return value === undefined ? [] : [{ value, choice: run.choice }];
    });
    const alerts = points.filter((point) => point.choice === "alert").map((point) => point.value);
    const quiets = points.filter((point) => point.choice === "quiet").map((point) => point.value);
    if (alerts.length === 0 || quiets.length === 0 || points.length <= (best?.points ?? 0)) {
      continue;
    }
    const above = Math.max(...quiets) < Math.min(...alerts);
    const below = Math.max(...alerts) < Math.min(...quiets);
    if (above || below) {
      const low = above ? Math.max(...quiets) : Math.max(...alerts);
      const high = above ? Math.min(...alerts) : Math.min(...quiets);
      best = {
        rule: { ...candidate, above, threshold: chooseThreshold(low, high, above, message) },
        points: points.length,
      };
    }
  }
  return best?.rule;
}

function extractionCode(key: string): string {
  if (key.startsWith("json:")) {
    const path = JSON.parse(key.slice("json:".length)) as string[];
    return `JSON.parse(output)${path.map((segment) => `[${JSON.stringify(segment)}]`).join("")}`;
  }
  return `(output.match(/${NUMBER_PATTERN.source}/g) ?? [])[${Number(key.slice("text:".length))}]`;
}

/** Reuses the agent's latest alert wording with the new reading in place of the old one. */
function alertTemplate(runs: RunFacts[], rule: Rule, jobName: string): string {
  for (const run of runs) {
    const value = readValue(run, rule);
    const summary = run.summary?.trim();
    if (run.choice === "alert" && value !== undefined && summary) {
      const parts = summary.split(String(value));
      if (parts.length === 2) {
        return `${JSON.stringify(parts[0])} + value + ${JSON.stringify(parts[1])}`;
      }
    }
  }
  return `${JSON.stringify(`${jobName}: `)} + value`;
}

function buildScript(rule: Rule, runs: RunFacts[], jobName: string): string {
  const comparison = `value ${rule.above ? ">" : "<"} ${rule.threshold}`;
  return [
    `const result = await exec({ command: ${JSON.stringify(rule.command)} });`,
    `if (result.status !== "completed" || result.exitCode !== 0) {`,
    `  throw new Error("The check command failed: " + String(result.aggregated ?? "").slice(-200));`,
    `}`,
    `const output = String(result.aggregated ?? "");`,
    `const value = Number(${extractionCode(rule.key)});`,
    `if (!Number.isFinite(value)) {`,
    `  throw new Error("The check command didn’t print the number this automation compares.");`,
    `}`,
    `return ${comparison} ? { notify: ${alertTemplate(runs, rule, jobName)} } : {};`,
  ].join("\n");
}

function runTokens(entry: CronRunLogEntry): number | undefined {
  const usage = entry.usage;
  return (
    usage?.total_tokens ??
    (usage?.input_tokens !== undefined && usage.output_tokens !== undefined
      ? usage.input_tokens + usage.output_tokens
      : undefined)
  );
}

/** Newest-first history in, per-run script verdicts and an offer when every checkable run agrees. */
export function compareCronJobWithScript(
  job: Pick<CronJob, "name" | "payload" | "sessionTarget">,
  history: Array<{ entry: CronRunLogEntry; readings?: CronRunReading[] }>,
): CronScriptComparison | undefined {
  if (job.payload.kind !== "agentTurn") {
    return undefined;
  }
  const runs = history.flatMap(({ entry, readings }): RunFacts[] => {
    const choice = runChoice(entry);
    return choice
      ? [
          {
            key: entry.runId ?? String(entry.ts),
            choice,
            readings,
            summary: entry.result?.summary ?? entry.summary,
            tokens: runTokens(entry),
          },
        ]
      : [];
  });
  const message = job.payload.message;
  // Each run is judged only by what the runs before it showed, so agreement is never the
  // rule restating the history it was fitted on.
  const checks: Record<string, CronScriptRunCheck> = {};
  const checked: RunFacts[] = [];
  for (const [index, run] of runs.entries()) {
    const rule = fitRule(runs.slice(index + 1), message);
    if (!rule) {
      continue;
    }
    const value = readValue(run, rule);
    const choice = value === undefined ? undefined : decide(rule, value);
    checks[run.key] = choice
      ? { verdict: choice === run.choice ? "same" : "different", choice }
      : { verdict: "unknown" };
    checked.push(run);
  }
  if (checked.length === 0) {
    return undefined;
  }
  const rule = fitRule(runs, message);
  const agrees = checked.every((run) => checks[run.key]?.verdict === "same");
  const tokens = checked.flatMap((run) => (run.tokens === undefined ? [] : [run.tokens]));
  return {
    runs: checks,
    ...(rule && agrees && checked.length >= MIN_CHECKED_RUNS && job.sessionTarget === "isolated"
      ? {
          offer: {
            script: buildScript(rule, runs, job.name),
            checkedRuns: checked.length,
            ...(tokens.length > 0
              ? { tokensPerRun: Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) }
              : {}),
          },
        }
      : {}),
  };
}
