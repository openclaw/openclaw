import {
  estimateTokens,
  findCutPoint,
  getMessageFromEntryForCompaction,
} from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { iterateSessionContextEntries } from "../../packages/agent-core/src/harness/session/session.js";
import { classifyToolPairingFacts } from "../../packages/agent-core/src/harness/session/tool-pairing-facts.js";
import { collectToolPairingMessageFact } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { SessionForkRequest } from "./embedded-agent-runner/session-fork-request.js";
import type { SessionManager } from "./sessions/session-manager.js";

/** Bound only the detached copy, after model preparation supplies the actual request budget. */
export async function prepareSessionForkHistory(input: {
  manager: SessionManager | undefined;
  request: SessionForkRequest;
  contextTokenBudget: number | undefined;
}): Promise<SessionForkRequest> {
  const { manager, request, contextTokenBudget } = input;
  if (
    !request.trimHistory ||
    request.preparedRequest ||
    request.cachePrewarm ||
    !manager ||
    manager.getSessionTarget() ||
    contextTokenBudget === undefined ||
    !Number.isFinite(contextTokenBudget) ||
    contextTokenBudget <= 0
  ) {
    return request;
  }
  const tokensBefore = manager
    .buildSessionContext()
    .messages.reduce((total, message) => total + estimateTokens(message), 0);
  if (tokensBefore <= contextTokenBudget * 0.8) {
    return request;
  }
  // Use the current model view, including retained pre-compaction turns, never retired history.
  const branch = manager.getBranch();
  const entries = Array.from(iterateSessionContextEntries(branch), ({ entry }) => entry);
  // Reset retention is selective. A new compaction must not restore rows the reset omitted.
  const afterReset = new Set(
    branch
      .slice(branch.findLastIndex((entry) => entry.type === "reset") + 1)
      .map((entry) => entry.id),
  );
  const keepTokens = Math.floor(contextTokenBudget / 2);
  const cut = findCutPoint(entries, 0, entries.length, keepTokens, {
    budget: { maxTokens: keepTokens, reserveTokens: 0, estimateTokens },
  });
  const firstKept = entries.findIndex(
    (entry, index) =>
      index >= cut.firstKeptEntryIndex &&
      afterReset.has(entry.id) &&
      entry.type === "message" &&
      entry.message.role === "user",
  );
  if (firstKept <= 0) {
    // One oversized final turn cannot be shortened without losing its initiating input.
    return request;
  }
  // Advancing a split cut to a user input must not separate an interleaved tool result.
  const pairing = entries.map((entry) => {
    const message = getMessageFromEntryForCompaction(entry);
    return message ? collectToolPairingMessageFact(message) : undefined;
  });
  if (
    classifyToolPairingFacts(pairing).some(
      (frame) =>
        frame.startIndex < firstKept &&
        frame.occurrences.some((call) => call.result && call.result.index >= firstKept),
    )
  ) {
    return request;
  }
  await manager.appendCompactionAsync(
    "Earlier conversation was omitted for this background review. Review only the retained recent turns.",
    entries[firstKept]!.id,
    tokensBefore,
  );
  // The new history boundary cannot reuse the source's pinned request prefix.
  return { ...request, pin: undefined };
}
