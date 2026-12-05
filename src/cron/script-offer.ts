/**
 * Compares a scheduled agent job's recorded choices with the one-command script that could
 * replace it. A run whose whole tool use was one `exec` that printed a single number records that
 * call and the number; history reads check the one limit the job's instructions name against them.
 * Nothing here calls a tool or the model.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hashCronJobDefinition } from "./definition-hash.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronScriptEvidence } from "./types.js";

export type CronScriptRunCheck =
  | { verdict: "same" | "different"; choice: "alert" | "quiet" }
  | { verdict: "unknown" };

export type CronScriptComparison = {
  /** `configRevision` is the job version the offer replaces; switching applies only to that version. */
  offer?: { script: string; configRevision: string; tokensPerRun?: number; checkedRuns: number };
  runs: Record<string, CronScriptRunCheck>;
};

type CronScriptReading = NonNullable<CronScriptEvidence["reading"]>;

const MAX_COMMAND_CHARS = 500;
const MIN_CHECKED_RUNS = 4;
/** Newest runs a comparison reads; older ones no longer describe the job. */
export const MAX_COMPARED_RUNS = 20;
/** Output that is one number and nothing else, so no other printed fact can steer the choice. */
const OUTPUT_PATTERN = /^\s*(-?\d+(?:\.\d+)?)\s*%?\s*$/;
/** Exec arguments a script repeats; any other argument changes placement or approval. */
const REPLAYED_EXEC_ARGS = new Set(["command", "workdir", "env", "timeoutSeconds"]);
/** A display title changes nothing, and scripts always wait for the command. */
const IGNORED_EXEC_ARGS = new Set(["title", "yieldMs"]);
/** Recording the outcome is what a script's return value does; every other action reads or changes state. */
const IGNORED_AUTOMATION_ACTIONS = new Set(["record_result"]);
/**
 * Longer phrases first, so "at or above" never reads as "above". A number that goes on
 * ("85,000", "85k") is not read as a shorter limit.
 */
const LIMIT_PATTERN =
  /\b(at or above|at least|at or below|at most|greater than|more than|higher than|exceeds?|above|over|less than|lower than|below|under)\s+(-?\d+(?:\.\d+)?)(?![\d,.]*\d|[a-z])/gi;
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
 * replayable `exec`; recording the outcome through `automations` is not part of the task.
 */
export function createCronScriptEvidenceCollector(definition: string) {
  let toolCalls = 0;
  let pending: { toolCallId: string; args: Record<string, unknown> } | undefined;
  let reading: CronScriptReading | undefined;
  return {
    started(toolCallId: string, name: string, args: unknown) {
      if (
        name === "automations" &&
        isRecord(args) &&
        IGNORED_AUTOMATION_ACTIONS.has(String(args.action))
      ) {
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
      const match = OUTPUT_PATTERN.exec(toolOutputText(result) ?? "");
      if (match) {
        reading = { args: pending.args, value: Number(match[1]) };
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
type Rule = { args: Record<string, unknown>; limit: Limit };

/** Limits the instructions state with their comparison, such as "above 85" or "at least 3". */
function namedLimits(message: string): Limit[] {
  return [...message.matchAll(LIMIT_PATTERN)].map((match) => ({
    operator: LIMIT_OPERATORS[match[1]!.toLowerCase()] ?? ">",
    value: Number(match[2]),
  }));
}

function readValue(run: RunFacts, rule: Pick<Rule, "args">): number | undefined {
  return run.reading && JSON.stringify(run.reading.args) === JSON.stringify(rule.args)
    ? run.reading.value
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

/** The command whose reading the named limit explains over the most runs, once quiet runs and alerts both appear. */
function fitRule(runs: RunFacts[], limit: Limit): Rule | undefined {
  let best: { rule: Rule; points: number } | undefined;
  const commands = new Map<string, Record<string, unknown>>();
  for (const { reading } of runs) {
    if (reading) {
      commands.set(JSON.stringify(reading.args), reading.args);
    }
  }
  for (const args of commands.values()) {
    const points = runs.flatMap((run) => {
      const value = readValue(run, { args });
      return value === undefined ? [] : [{ value, choice: run.choice }];
    });
    const choices = new Set(points.map((point) => point.choice));
    if (choices.size < 2 || points.length <= (best?.points ?? 0)) {
      continue;
    }
    if (points.every((point) => decide(limit, point.value) === point.choice)) {
      best = { rule: { args, limit }, points: points.length };
    }
  }
  return best?.rule;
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
    `const match = /${OUTPUT_PATTERN.source}/.exec(output);`,
    `if (!match) {`,
    `  throw new Error("The check command didn’t print the number this automation compares.");`,
    `}`,
    `const value = Number(match[1]);`,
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
  job: {
    name: string;
    sessionTarget: string;
    message: string;
    toolsAllow?: string[];
    configRevision: string;
  },
  history: Array<{ entry: CronRunLogEntry; evidence?: CronScriptEvidence }>,
): CronScriptComparison | undefined {
  const definition = scriptEvidenceDefinition(job);
  // A second limit is a second condition this one-comparison script would drop.
  const limits = new Map(namedLimits(job.message).map((named) => [JSON.stringify(named), named]));
  const [limit] = limits.values();
  if (limits.size !== 1 || !limit) {
    return undefined;
  }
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
    const rule = fitRule(runs.slice(index + 1), limit);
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
  const rule = fitRule(runs, limit);
  // Runs too old to be judged still need their reading: one that lacks it may have done more.
  const agrees =
    checked.every((run) => checks[run.key]?.verdict === "same") &&
    runs.every((run) => rule !== undefined && readValue(run, rule) !== undefined);
  const tokens = checked.flatMap((run) => (run.tokens === undefined ? [] : [run.tokens]));
  return {
    runs: checks,
    ...(rule && agrees && checked.length >= MIN_CHECKED_RUNS && job.sessionTarget === "isolated"
      ? {
          offer: {
            script: buildScript(rule, runs, job.name),
            configRevision: job.configRevision,
            checkedRuns: checked.length,
            ...(tokens.length > 0
              ? { tokensPerRun: Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) }
              : {}),
          },
        }
      : {}),
  };
}
