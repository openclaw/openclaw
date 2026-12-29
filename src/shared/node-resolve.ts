import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatErrorMessage } from "../infra/errors.js";
import { type NodeMatchCandidate, resolveNodeIdFromCandidates } from "./node-match.js";

type ResolveNodeFromListOptions<TNode extends NodeMatchCandidate> = {
  allowDefault?: boolean;
  allowCompactDisplayName?: boolean;
  pickDefaultNode?: (nodes: TNode[]) => TNode | null;
};

export function resolveNodeIdFromNodeList<TNode extends NodeMatchCandidate>(
  nodes: TNode[],
  query?: string,
  options: ResolveNodeFromListOptions<TNode> = {},
): string {
  const q = normalizeOptionalString(query) ?? "";
  if (!q) {
    if (options.allowDefault === true && options.pickDefaultNode) {
      const picked = options.pickDefaultNode(nodes);
      if (picked) {
        return picked.nodeId;
      }
    }
    throw new Error("node required");
  }
  return resolveNodeIdFromCandidates(nodes, q, options.allowCompactDisplayName);
}

export function resolveNodeFromNodeList<TNode extends NodeMatchCandidate>(
  nodes: TNode[],
  query?: string,
  options: ResolveNodeFromListOptions<TNode> = {},
): TNode {
  const nodeId = resolveNodeIdFromNodeList(nodes, query, options);
  return nodes.find((node) => node.nodeId === nodeId) ?? ({ nodeId } as TNode);
}

export type EligibleNodeMessages<TNode extends NodeMatchCandidate> = {
  ineligibleExact: (query: string, eligibleIds: string) => string;
  nameResolveFailed: (reason: string, eligibleIds: string) => string;
  noneEligible: () => string;
  multipleEligible: (eligible: TNode[]) => string;
};

function formatNodeIdList(nodes: NodeMatchCandidate[]): string {
  return nodes.length > 0
    ? nodes
        .map((node) => node.nodeId)
        .toSorted()
        .join(", ")
    : "none";
}

export function resolveEligibleNodeFromList<TNode extends NodeMatchCandidate>(
  nodes: TNode[],
  query: string | undefined,
  isEligible: (node: TNode) => boolean,
  messages: EligibleNodeMessages<TNode>,
): TNode {
  const eligible = nodes.filter(isEligible);
  const trimmed = query?.trim();
  if (trimmed) {
    const lowerTrimmed = trimmed.toLowerCase();
    const exactNode =
      nodes.find((node) => node.nodeId === trimmed) ??
      nodes.find((node) => node.nodeId.toLowerCase() === lowerTrimmed);
    if (exactNode) {
      if (!isEligible(exactNode)) {
        throw new Error(messages.ineligibleExact(trimmed, formatNodeIdList(eligible)));
      }
      return exactNode;
    }
    try {
      const nodeId = resolveNodeIdFromNodeList(eligible, trimmed);
      const match = eligible.find((node) => node.nodeId === nodeId);
      if (match) {
        return match;
      }
    } catch (error) {
      throw new Error(
        messages.nameResolveFailed(formatErrorMessage(error), formatNodeIdList(eligible)),
        {
          cause: error,
        },
      );
    }
    throw new Error(`node not found: ${trimmed}`);
  }
  const only = eligible.length === 1 ? eligible.at(0) : undefined;
  if (only) {
    return only;
  }
  if (eligible.length === 0) {
    throw new Error(messages.noneEligible());
  }
  throw new Error(messages.multipleEligible(eligible));
}
