/**
 * Compares a scheduled agent job's recorded choices with the one-command script that could
 * replace it. A run whose whole tool use was one `exec` records that call and the numbers it
 * printed; history reads check the limit the job's instructions name against them. Nothing here
 * calls a tool or the model.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hashCronJobDefinition } from "./definition-hash.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronScriptEvidence } from "./types.js";

export type CronScriptRunCheck =
  | { verdict: "same" | "different"; choice: "alert" | "quiet" }
  | { verdict: "unknown" };

export type CronScriptComparison = {
  offer?: { script: string; tokensPerRun?: number; checkedRuns: number };
  runs: Record<string, CronScriptRunCheck>;
};

type CronScriptReading = NonNullable<CronScriptEvidence["reading"]>;

const MAX_VALUES = 24;
const MAX_COMMAND_CHARS = 500;
const MIN_CHECKED_RUNS = 4;
/** Newest runs a comparison reads; older ones no longer describe the job. */
export const MAX_COMPARED_RUNS = 20;
const NUMBER_PATTERN = /-?\d+(?:\.\d+)?/g;
/** Exec arguments a script repeats; any other argument changes placement or approval. */
const REPLAYED_EXEC_ARGS = new Set(["command", "workdir", "env", "timeoutSeconds"]);
/** A display title changes nothing, and scripts always wait for the command. */
const IGNORED_EXEC_ARGS = new Set(["title", "yieldMs"]);
/** Longer phrases first, so "at or above" never reads as "above". */
const LIMIT_PATTERN =
  /\b(at or above|at least|at or below|at most|greater than|more than|higher than|exceeds?|above|over|less than|lower than|below|under)\s+(-?\d+(?:\.\d+)?)/gi;
const LIMIT_OPERATORS: Record<string, ">" | ">=" | "<" | "<="> = {
  "at or above": ">=",
  "at least": ">=",
  "at or below": "<=",
  "at most": "<=",
  "less than": "<",
  "lower than": "<",
  below: "<",
  under: "<",
};

/** Ties a run's evidence to the instructions and tools it ran with. */
export function scriptEvidenceDefinition(payload: { message: string; toolsAllow?: string[] }) {
  return hashCronJobDefinition({
    message: payload.message,
    toolsAllow: payload.toolsAllow ?? null,
  });
}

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

/**
 * Records one run's evidence. A reading counts only when the run's whole tool use was a single
 * replayable `exec`; reporting the outcome through `automations` is not part of the task.
 */
export function createCronScriptEvidenceCollector(definition: string) {
  let toolCalls = 0;
  let pending: { toolCallId: string; args: Record<string, unknown> } | undefined;
  let reading: CronScriptReading | undefined;
  return {
    started(toolCallId: string, name: string, args: unknown) {
      if (name === "automations") {
        return;
      }
      toolCalls++;
      if (
        name === "exec" &&
        isRecord(args) &&
        typeof args.command === "string" &&
        args.command.length <= MAX_COMMAND_CHARS &&
        Object.keys(args).every((key) => REPLAYED_EXEC_ARGS.has(key) || IGNORED_EXEC_ARGS.has(key))
      ) {
        pending = {
          toolCallId,
          args: Object.fromEntries(
            Object.entries(args).filter(([key]) => REPLAYED_EXEC_ARGS.has(key)),
          ),
        };
      }
    },
    finished(toolCallId: string, result: unknown) {
      if (pending?.toolCallId !== toolCallId) {
        return;
      }
      const output = toolOutputText(result);
      const values = output === undefined ? {} : readOutputNumbers(output);
      if (Object.keys(values).length > 0) {
        reading = { args: pending.args, values };
      }
    },
    evidence: (): CronScriptEvidence => ({
      definition,
      ...(toolCalls === 1 && reading ? { reading } : {}),
    }),
  };
}

type RunFacts = {
  key: string;
  choice: "alert" | "quiet";
  reading?: CronScriptReading;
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

type Limit = { operator: ">" | ">=" | "<" | "<="; value: number };
type Rule = { args: Record<string, unknown>; key: string; limit: Limit };

/** Limits the instructions state with their comparison, such as "above 85" or "at least 3". */
function namedLimits(message: string): Limit[] {
  return [...message.matchAll(LIMIT_PATTERN)].map((match) => ({
    operator: LIMIT_OPERATORS[match[1]!.toLowerCase()] ?? ">",
    value: Number(match[2]),
  }));
}

function readValue(run: RunFacts, rule: Pick<Rule, "args" | "key">): number | undefined {
  return run.reading && JSON.stringify(run.reading.args) === JSON.stringify(rule.args)
    ? run.reading.values[rule.key]
    : undefined;
}

function decide(limit: Limit, value: number): "alert" | "quiet" {
  const { operator, value: bound } = limit;
  const alert =
    operator === ">"
      ? value > bound
      : operator === ">="
        ? value >= bound
        : operator === "<"
          ? value < bound
          : value <= bound;
  return alert ? "alert" : "quiet";
}

/** The reading a named limit explains over the most runs, once quiet runs and alerts both appear. */
function fitRule(runs: RunFacts[], limits: Limit[]): Rule | undefined {
  let best: { rule: Rule; points: number } | undefined;
  const candidates = new Map<string, Pick<Rule, "args" | "key">>();
  for (const { reading } of runs) {
    for (const key of Object.keys(reading?.values ?? {})) {
      candidates.set(JSON.stringify([reading!.args, key]), { args: reading!.args, key });
    }
  }
  for (const candidate of candidates.values()) {
    const points = runs.flatMap((run) => {
      const value = readValue(run, candidate);
      return value === undefined ? [] : [{ value, choice: run.choice }];
    });
    const choices = new Set(points.map((point) => point.choice));
    if (choices.size < 2 || points.length <= (best?.points ?? 0)) {
      continue;
    }
    const limit = limits.find((named) =>
      points.every((point) => decide(named, point.value) === point.choice),
    );
    if (limit) {
      best = { rule: { ...candidate, limit }, points: points.length };
    }
  }
  return best?.rule;
}

function extractionCode(key: string): string {
  if (key.startsWith("json:")) {
    const path: unknown = JSON.parse(key.slice("json:".length));
    const segments = Array.isArray(path) ? path.map(String) : [];
    return `JSON.parse(output)${segments.map((segment) => `[${JSON.stringify(segment)}]`).join("")}`;
  }
  return `Number((output.match(/${NUMBER_PATTERN.source}/g) ?? [])[${Number(key.slice("text:".length))}])`;
}

/** Reuses the agent's latest alert wording when it shows the reading as a number of its own. */
function alertTemplate(runs: RunFacts[], rule: Rule, jobName: string): string {
  for (const run of runs) {
    const value = readValue(run, rule);
    const summary = run.summary?.trim();
    if (run.choice === "alert" && value !== undefined && summary) {
      const parts = summary.split(
        new RegExp(`(?<![\\d.])${String(value).replace(".", "\\.")}(?![\\d.])`),
      );
      if (parts.length === 2) {
        return `${JSON.stringify(parts[0])} + value + ${JSON.stringify(parts[1])}`;
      }
    }
  }
  return `${JSON.stringify(`${jobName}: `)} + value`;
}

function buildScript(rule: Rule, runs: RunFacts[], jobName: string): string {
  return [
    `const result = await exec(${JSON.stringify(rule.args)});`,
    `if (result.status !== "completed" || result.exitCode !== 0) {`,
    `  throw new Error("The check command failed: " + String(result.aggregated ?? "").slice(-200));`,
    `}`,
    `const output = String(result.aggregated ?? "");`,
    `const value = ${extractionCode(rule.key)};`,
    `if (typeof value !== "number" || !Number.isFinite(value)) {`,
    `  throw new Error("The check command didn’t print the number this automation compares.");`,
    `}`,
    `return value ${rule.limit.operator} ${rule.limit.value} ? { notify: ${alertTemplate(runs, rule, jobName)} } : {};`,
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
  job: { name: string; sessionTarget: string; message: string; toolsAllow?: string[] },
  history: Array<{ entry: CronRunLogEntry; evidence?: CronScriptEvidence }>,
): CronScriptComparison | undefined {
  const definition = scriptEvidenceDefinition(job);
  const limits = namedLimits(job.message);
  // Runs from an earlier version of the instructions or tools describe a different task.
  const runs = history.flatMap(({ entry, evidence }): RunFacts[] => {
    const choice = runChoice(entry);
    return choice && evidence?.definition === definition
      ? [
          {
            key: entry.runId ?? String(entry.ts),
            choice,
            reading: evidence.reading,
            summary: entry.result?.summary ?? entry.summary,
            tokens: runTokens(entry),
          },
        ]
      : [];
  });
  // Each run is judged only by what the runs before it showed, so agreement is never the
  // rule restating the history it was fitted on.
  const checks: Record<string, CronScriptRunCheck> = {};
  const checked: RunFacts[] = [];
  for (const [index, run] of runs.entries()) {
    const rule = fitRule(runs.slice(index + 1), limits);
    if (!rule) {
      continue;
    }
    const value = readValue(run, rule);
    const choice = value === undefined ? undefined : decide(rule.limit, value);
    checks[run.key] = choice
      ? { verdict: choice === run.choice ? "same" : "different", choice }
      : { verdict: "unknown" };
    checked.push(run);
  }
  if (checked.length === 0) {
    return undefined;
  }
  const rule = fitRule(runs, limits);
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
