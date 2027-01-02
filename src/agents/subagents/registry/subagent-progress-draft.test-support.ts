import { beforeEach, expect } from "vitest";
import {
  markRequesterTurnYielded,
  registerSubagentRun,
  settleRequesterAfterSessionSpawns,
} from "./subagent-registry.js";
import { writeSubagentSessionEntry } from "./subagent-registry.persistence.test-support.js";

export const requesterKey = "agent:main:main";
export const childKey = (id: string) => `agent:main:subagent:${id}`;

export function useSubagentProgressCohort(fixture: { readonly stateDir: string }) {
  beforeEach(async () => {
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "main",
      sessionKey: requesterKey,
      defaultSessionId: "requester-session",
    });
  });

  return async function yieldCohort(
    requesterTurnRunId: string,
    ids: readonly string[],
    requesterOrigin?: { channel: string; to: string; accountId: string },
    labels?: Readonly<Record<string, string>>,
    cleanup: "keep" | "delete" = "keep",
  ) {
    const revision = (id: string) =>
      cleanup === "delete" ? { lifecycleRevision: `${id}-revision` } : {};
    for (const id of ids) {
      await writeSubagentSessionEntry({
        stateDir: fixture.stateDir,
        agentId: "main",
        sessionKey: childKey(id),
        defaultSessionId: `${id}-session`,
        ...revision(id),
      });
    }
    for (const id of ids) {
      await registerSubagentRun({
        runId: id,
        childSessionKey: childKey(id),
        childAgentId: "main",
        sessionEntry: { sessionId: `${id}-session`, ...revision(id) },
        requesterSessionKey: requesterKey,
        requesterAgentId: "main",
        requesterDisplayKey: requesterKey,
        requesterOrigin,
        requesterTurnRunId,
        task: `Delegated ${id}`,
        ...(labels?.[id] ? { label: labels[id] } : {}),
        cleanup,
        expectsCompletionMessage: true,
      });
    }
    const spawns = ids.map((id) => ({
      runId: id,
      childSessionKey: childKey(id),
      expectsCompletionMessage: true,
    }));
    expect(
      await markRequesterTurnYielded({
        requesterSessionKey: requesterKey,
        requesterAgentId: "main",
        requesterTurnRunId,
      }),
    ).toBe(ids.length);
    expect(
      await settleRequesterAfterSessionSpawns({
        requesterSessionKey: requesterKey,
        requesterAgentId: "main",
        requesterTurnRunId,
        requesterYielded: true,
        acceptedSessionSpawns: spawns,
      }),
    ).toBe(true);
    return spawns;
  };
}
