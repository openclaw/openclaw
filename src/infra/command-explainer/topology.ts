import type { Node as TreeSitterNode } from "web-tree-sitter";
import type { CommandOperator, CommandOperatorKind, CommandStep } from "./types.js";

export type RecordedCommandStep = CommandStep & { id: string };

const operatorKinds = new Map<string, CommandOperatorKind>([
  ["&&", "and"],
  ["||", "or"],
  ["|&", "stderr-pipe"],
  ["|", "pipe"],
  [";", "sequence"],
  ["&", "background"],
]);

// Record the grammar token while the owning tree (including a wrapper tree)
// is alive. Comments and other named nodes never supply operator text.
export function followingOperator(node: TreeSitterNode): CommandOperatorKind {
  for (let current: TreeSitterNode | null = node; current; current = current.parent) {
    const next = current.nextSibling;
    if (next) {
      return next.isNamed
        ? "newline-sequence"
        : (operatorKinds.get(next.type) ?? "newline-sequence");
    }
  }
  return "newline-sequence";
}

type CommandTopologyBucket = [RecordedCommandStep, ...RecordedCommandStep[]];

function commandTopologyBuckets(commands: RecordedCommandStep[]): CommandTopologyBucket[] {
  const buckets = new Map<string, CommandTopologyBucket>();
  for (const command of commands) {
    const key = `${command.context}\0${command.parentCommandId ?? ""}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(command);
    } else {
      buckets.set(key, [command]);
    }
  }

  for (const bucket of buckets.values()) {
    bucket.sort((left, right) => left.span.startIndex - right.span.startIndex);
  }
  return Array.from(buckets.values());
}

export function resolveCommandOperators(
  commands: RecordedCommandStep[],
  following: ReadonlyMap<string, CommandOperatorKind>,
): CommandOperator[] {
  const operators: CommandOperator[] = [];
  for (const bucket of commandTopologyBuckets(commands)) {
    const parentCommandId = bucket[0].parentCommandId;
    for (const fromCommand of bucket.slice(0, -1)) {
      const operator = following.get(fromCommand.id) ?? "newline-sequence";
      const topologyOperator: CommandOperator = {
        kind: operator,
        fromCommandId: fromCommand.id,
      };
      if (parentCommandId) {
        topologyOperator.parentCommandId = parentCommandId;
      }
      operators.push(topologyOperator);
    }
  }

  return operators;
}
