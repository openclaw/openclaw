import type { CommandOperator, CommandOperatorKind, CommandStep } from "./types.js";

export type RecordedCommandStep = CommandStep & { id: string };

export type LocatedCommand = {
  step: RecordedCommandStep;
  source: string;
  startIndex: number;
  endIndex: number;
};

type CommandTopologyBucket = [LocatedCommand, ...LocatedCommand[]];

function commandTopologyBuckets(commands: LocatedCommand[]): CommandTopologyBucket[] {
  const buckets = new Map<string, CommandTopologyBucket>();
  for (const command of commands) {
    const key = `${command.step.context}\0${command.step.parentCommandId ?? ""}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(command);
    } else {
      buckets.set(key, [command]);
    }
  }

  for (const bucket of buckets.values()) {
    bucket.sort((left, right) => left.startIndex - right.startIndex);
  }
  return Array.from(buckets.values());
}

function topologyOperatorFromSeparator(gap: string): CommandOperatorKind | null {
  const separator = gap.replace(/^(?:[ \t]|\\\n)+/u, "");
  if (separator.startsWith("#") && separator.includes("\n")) {
    return "newline-sequence";
  }
  const candidates: Array<{ kind: CommandOperatorKind; text: string }> = [
    { kind: "and", text: "&&" },
    { kind: "or", text: "||" },
    { kind: "stderr-pipe", text: "|&" },
    { kind: "pipe", text: "|" },
    { kind: "sequence", text: ";" },
    { kind: "background", text: "&" },
    { kind: "newline-sequence", text: "\r\n" },
    { kind: "newline-sequence", text: "\n" },
    { kind: "newline-sequence", text: "\r" },
  ];
  let best: { kind: CommandOperatorKind; offset: number } | null = null;
  for (const candidate of candidates) {
    const offset = separator.indexOf(candidate.text);
    if (offset < 0) {
      continue;
    }
    if (!best || offset < best.offset) {
      best = { kind: candidate.kind, offset };
    }
  }
  return best?.kind ?? null;
}

export function resolveCommandOperators(commands: LocatedCommand[]): CommandOperator[] {
  const operators: CommandOperator[] = [];

  for (const bucket of commandTopologyBuckets(commands)) {
    const parentCommandId = bucket[0].step.parentCommandId;
    for (const [index, from] of bucket.entries()) {
      const to = bucket[index + 1];
      if (!to || to.startIndex < from.endIndex) {
        continue;
      }
      const separator = from.source.slice(from.endIndex, to.startIndex);
      const operator = topologyOperatorFromSeparator(separator);
      if (!operator) {
        continue;
      }
      const topologyOperator: CommandOperator = {
        kind: operator,
        fromCommandId: from.step.id,
      };
      if (parentCommandId) {
        topologyOperator.parentCommandId = parentCommandId;
      }
      operators.push(topologyOperator);
    }
  }

  return operators;
}
