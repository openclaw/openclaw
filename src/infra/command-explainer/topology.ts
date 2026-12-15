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

type ParsedEdge = {
  nodeId: number;
  kind?: CommandOperatorKind;
  targetId?: number;
};

// Capture identities before the tree is released. A token alone cannot tell
// whether its operand will be included in the executable-only command view.
export function followingOperator(node: TreeSitterNode): ParsedEdge {
  for (let current: TreeSitterNode | null = node; current; current = current.parent) {
    const next = current.nextSibling;
    if (!next) {
      continue;
    }
    const kind = next.isNamed ? undefined : operatorKinds.get(next.type);
    if (!kind) {
      break;
    }
    let operand = next.nextNamedSibling;
    // Comments are trivia, but an intervening assignment is a real operand.
    while (operand?.type === "comment") {
      operand = operand.nextNamedSibling;
    }
    // Branch entry belongs to the first command, not its enclosing syntax.
    // The extractor still records indirect status for a negated result.
    while (operand?.type === "pipeline" || operand?.type === "negated_command") {
      operand = operand.firstNamedChild;
    }
    return { nodeId: node.id, kind, targetId: operand?.id };
  }
  return { nodeId: node.id };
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
  following: ReadonlyMap<string, ParsedEdge>,
): CommandOperator[] {
  const operators: CommandOperator[] = [];
  for (const bucket of commandTopologyBuckets(commands)) {
    const parentCommandId = bucket[0].parentCommandId;
    for (const [index, fromCommand] of bucket.entries()) {
      const toCommand = bucket[index + 1];
      if (!toCommand) {
        break;
      }
      const edge = following.get(fromCommand.id);
      // Merge outcomes rather than transferring a condition past omitted statements.
      const operator =
        edge?.kind &&
        edge.targetId !== undefined &&
        edge.targetId === following.get(toCommand.id)?.nodeId
          ? edge.kind
          : "newline-sequence";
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
