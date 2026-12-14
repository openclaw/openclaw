/**
 * Compares a scheduled agent job's recorded choices with the one-command script that could
 * replace it. A run whose whole tool use was one `exec` that printed a single number records that
 * call and the number; an offer needs the whole decision to be one comparison and every run to agree.
 * Nothing here calls a tool or the model.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { escapeRegExp } from "../shared/regexp.js";
import { hashCronJobDefinition } from "./definition-hash.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronScriptEvidence } from "./types.js";

/** `configRevision` is the job version the offer replaces; switching applies only to that version. */
export type CronScriptOffer = {
  script: string;
  configRevision: string;
  tokensPerRun?: number;
  checkedRuns: number;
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
// Each permitted procedural step concerns the same exec, its arguments, or the final reply.
// A qualifier on one of these steps must not disappear along with it.
const REPLAY_STEP =
  /^(?:(?:make|use) (?:exactly )?one (?:direct )?exec (?:tool )?call|use the (?:printed |returned )?(?:result|output|reading)|(?:give|return) (?:your |the )?final reply(?: immediately)?)$/i;
const PROHIBITED_STEP =
  /^(?:repeat (?:the|this) (?:exec )?call|(?:invoke|use|call) another tool|(?:add|pass|supply) (?:extra|optional) arguments)$/i;
const SCALAR = /^(?:it|(?:printed |returned )?(?:reading|number|value|result|output))$/i;
const COMPARISON =
  /at or above|at least|at or below|at most|greater than|more than|higher than|exceeds?|above|over|less than|lower than|below|under/;
const NUMBER = /-?\d+(?:\.\d+)?/;
const UNIT = /(?:\s*%|\s*°[CF]| (?:jobs?|items?|units?|seconds?|bytes|USD(?: per unit)?))?/;
const CONDITION = new RegExp(
  `^(?:(?:the )?([a-z]+(?: [a-z]+)*?) (?:is )?)?(${COMPARISON.source}) (${NUMBER.source})(${UNIT.source})$`,
  "i",
);
// A literal field with an explicit N substitution names the unmodified reading. Do not infer
// aliases from similar words in the command, the agent’s observed replies, or the job name.
const ALERT_FIELD = new RegExp(
  `^([a-z]+(?: [a-z]+)*?)(?: is |: )(?:(\\$)N( per unit)?|N(${UNIT.source}))\\.?$`,
  "i",
);
// An unquoted sample must be a numeric example, not another sentence of instructions.
const EXAMPLE_REPLY = new RegExp(
  `(?:^|,? )(?:like|example reply): (?:[a-z]+ )?[a-z]+ is ${NUMBER.source}${UNIT.source}` +
    `(?:, (?:above|below) the ${NUMBER.source}${UNIT.source} limit)?$`,
  "i",
);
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
  choice: "alert" | "quiet";
  reading?: CronScriptReading;
  summary?: string;
  result?: CronRunLogEntry["result"];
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
type AlertText = [literal: string] | [prefix: string, suffix: string];
type Rule = { args: Record<string, unknown>; limit: Limit; unit: string; alert?: AlertText };

/**
 * A command or reply example can contain numbers without being a decision. An unrecognized
 * instruction, even in a separate sentence, could be another one.
 */
function instructedRule(message: string, args: Record<string, unknown>): Rule | undefined {
  let comparison: RegExpExecArray | undefined;
  let hasCommand = false;
  let field: RegExpExecArray | null = null;
  let alert: AlertText | undefined;
  for (const part of message.trim().split(/(?<=\.)\s+|;\s+|[\r\n]+/)) {
    const sentence = part.trim().replace(/\.$/, "");
    const command =
      /^(?:use exec to )?run (?:(?:this |the )?(?:exact )?(?:read-only )?command: )?(.+)$/i.exec(
        sentence,
      )?.[1];
    if (command) {
      if (hasCommand || command.replace(/^`(.+)`$/, "$1") !== args.command) {
        return undefined;
      }
      hasCommand = true;
      continue;
    }
    const argumentLiteral =
      /^(?:(?:its|the) (?:entire )?arguments(?: object)? (?:is|are)|use these arguments): (.+)$/i.exec(
        sentence,
      )?.[1];
    if (argumentLiteral) {
      if (argumentLiteral !== JSON.stringify(args)) {
        return undefined;
      }
      continue;
    }
    const prohibition = /^(?:do not|never) (.+)$/i.exec(sentence)?.[1];
    if (
      (prohibition &&
        prohibition.split(/, (?:or )?| or /i).every((step) => PROHIBITED_STEP.test(step))) ||
      sentence.split(/(?:,? then | and then )/i).every((step) => REPLAY_STEP.test(step)) ||
      /^(?:otherwise,? (?:stay quiet|(?:reply|return)(?: only)? NO_REPLY)|if there is nothing to report, (?:reply|return)(?: only)? NO_REPLY)$/i.test(
        sentence,
      )
    ) {
      continue;
    }
    const format =
      /^for an alert, (?:say|reply) (?:“([^”]*)”|"([^"]*)")( with N replaced by the (?:printed )?(?:reading|value|number))?$/i.exec(
        sentence,
      );
    if (format) {
      const literal = format[1] ?? format[2]!;
      if (alert || !literal.trim()) {
        return undefined;
      }
      if (format[3]) {
        const [prefix, suffix, extra] = literal.split(/\bN\b/);
        if (suffix === undefined || extra !== undefined) {
          return undefined;
        }
        alert = [prefix!, suffix];
        field = ALERT_FIELD.exec(literal);
      } else {
        alert = [literal];
      }
      continue;
    }
    const decision = sentence
      .replace(/(?:^|,? )(?:like|example reply): (?:“[^”]*”|"[^"]*")$/i, "")
      .replace(EXAMPLE_REPLY, "");
    if (!decision && decision !== sentence) {
      continue;
    }
    const condition =
      /^(?:alert|notify)(?: me)? (?:(?:if|when) )?(.+)$/i.exec(decision)?.[1] ??
      /^(?:if|when) (.+), (?:say so|alert|notify(?: me)?)$/i.exec(decision)?.[1];
    const match = condition && CONDITION.exec(condition);
    if (!match || comparison) {
      return undefined;
    }
    comparison = match;
  }
  if (!comparison) {
    return undefined;
  }
  const [, subject, operator, bound, unit] = comparison;
  if (subject && !SCALAR.test(subject)) {
    const name = subject.toLowerCase();
    const words = name.split(" ");
    const commandWords =
      typeof args.command === "string" ? args.command.toLowerCase().split(/[^a-z]+/) : [];
    const fromCommand = (word: string) => commandWords.includes(word);
    // The original disk check calls its reading "usage" without an explicit output field.
    const matchesField = field
      ? name === field[1]?.toLowerCase()
      : words.at(-1) === "usage" && words.slice(0, -1).every(fromCommand);
    // A label cannot redefine the bare command value ("twice the reading"). Interior words
    // in a compound must name the source, not join the metric to another condition.
    if (!matchesField || SCALAR.test(words.at(-1)!) || !words.slice(1, -1).every(fromCommand)) {
      return undefined;
    }
  }
  const boundUnit = unit?.trim().toLowerCase() ?? "";
  const readingUnit = field?.[2] ? `USD${field[3] ?? ""}` : field?.[4]?.trim();
  // A bare number does not carry a scale. A unitful comparison must explicitly display the
  // unmodified reading in that unit; the recorded alert texts must corroborate it below.
  if (boundUnit && readingUnit?.toLowerCase() !== boundUnit) {
    return undefined;
  }
  return {
    args,
    limit: { operator: LIMIT_OPERATORS[operator!.toLowerCase()] ?? ">", value: Number(bound) },
    unit: boundUnit,
    alert,
  };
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

/** A value can also occur in a fixed part of the message, such as the limit. Find an unambiguous
 * example; the caller still checks it against every alert, including ambiguous examples. */
function observedAlertTemplate(runs: RunFacts[]): AlertText | undefined {
  for (const run of runs) {
    if (run.choice !== "alert" || !run.reading || !run.summary) {
      continue;
    }
    const parts = run.summary.split(
      new RegExp(`(?<![\\d.])${escapeRegExp(String(run.reading.value))}(?![\\d.])`),
    );
    if (parts.length === 2) {
      return [parts[0]!, parts[1]!];
    }
  }
  return undefined;
}

function buildScript(
  rule: Rule,
  alert: AlertText,
  branches: ReadonlyMap<RunFacts["choice"], CronRunLogEntry["result"]>,
): string {
  const outcome = branches.get("alert")?.outcome;
  const quiet = branches.get("quiet");
  const notify =
    alert[1] === undefined
      ? JSON.stringify(alert[0])
      : `${JSON.stringify(alert[0])} + value + ${JSON.stringify(alert[1])}`;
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
    `if (!(value ${rule.limit.operator} ${rule.limit.value})) return ${quiet ? JSON.stringify({ result: quiet }) : "{}"};`,
    `const notify = ${notify};`,
    outcome
      ? `return { notify, result: { outcome: ${JSON.stringify(outcome)}, summary: notify } };`
      : `return { notify };`,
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

/** Newest-first history in, an offer when every checkable run agrees with the script. */
export function compareCronJobWithScript(
  job: {
    sessionTarget: string;
    message: string;
    toolsAllow?: string[];
    configRevision: string;
  },
  history: Array<{ entry: CronRunLogEntry; evidence?: CronScriptEvidence }>,
): CronScriptOffer | undefined {
  const definition = scriptEvidenceDefinition(job);
  // Runs from an earlier version of the instructions or tools describe a different task.
  const runs = history.flatMap(({ entry, evidence }): RunFacts[] => {
    const choice = runChoice(entry);
    return choice && evidence?.definition === definition
      ? [
          {
            choice,
            reading: evidence.reading,
            summary: entry.result?.summary ?? entry.summary,
            result: entry.result,
            tokens: runTokens(entry),
          },
        ]
      : [];
  });
  // Every run must have used the same command. Bind any literal command/arguments in the prompt
  // to that call, not to a command guessed from the wording.
  const args = runs.at(-1)?.reading?.args;
  const rule = args && instructedRule(job.message, args);
  if (!rule || job.sessionTarget !== "isolated") {
    return undefined;
  }
  const alert = rule.alert ?? observedAlertTemplate(runs);
  if (!alert) {
    return undefined;
  }
  const replayArgs = JSON.stringify(rule.args);
  const alertValues = new Set<number>();
  const branches = new Map<RunFacts["choice"], CronRunLogEntry["result"]>();
  const checked: RunFacts[] = [];
  for (const run of runs.toReversed()) {
    const reading = run.reading;
    if (
      !reading ||
      JSON.stringify(reading.args) !== replayArgs ||
      decide(rule.limit, reading.value) !== run.choice
    ) {
      return undefined;
    }
    const { value } = reading;
    const previous = branches.get(run.choice);
    if (
      branches.has(run.choice) &&
      (previous?.outcome !== run.result?.outcome ||
        (run.choice === "quiet" && previous?.summary !== run.result?.summary))
    ) {
      return undefined;
    }
    if (run.choice === "alert") {
      if (run.summary !== (alert[1] === undefined ? alert[0] : alert[0] + value + alert[1])) {
        return undefined;
      }
      alertValues.add(value);
    }
    // Only count a run as held out once earlier readings demonstrated both outcomes.
    if (branches.size === 2) {
      checked.push(run);
    }
    branches.set(run.choice, run.result);
  }
  if (checked.length < MIN_CHECKED_RUNS || ((rule.unit || !rule.alert) && alertValues.size < 2)) {
    return undefined;
  }
  const tokens = checked.flatMap((run) => (run.tokens === undefined ? [] : [run.tokens]));
  return {
    script: buildScript(rule, alert, branches),
    configRevision: job.configRevision,
    checkedRuns: checked.length,
    ...(tokens.length > 0
      ? { tokensPerRun: Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) }
      : {}),
  };
}
