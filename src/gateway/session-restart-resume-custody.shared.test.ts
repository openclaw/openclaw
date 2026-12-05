import { afterEach, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { sessionHasNonPrincipalParticipants } from "./session-restart-requester-sharing.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";

afterEach(() => closeOpenClawAgentDatabasesForTest());

const owner = { type: "human", source: "profile", id: "owner-profile" } as const;

it.each([
  { name: "no participants", entry: {}, shared: false },
  {
    name: "only the principal",
    entry: { participants: [{ identity: { type: "profile", id: "owner-profile" } }] },
    shared: false,
  },
  {
    name: "the principal and an agent",
    entry: {
      participants: [
        { identity: { type: "profile", id: "owner-profile" } },
        { identity: { type: "agent", id: "helper" } },
      ],
    },
    shared: false,
  },
  {
    name: "another person",
    entry: {
      participants: [
        { identity: { type: "profile", id: "owner-profile" } },
        { identity: { type: "profile", id: "guest-profile" } },
      ],
    },
    shared: true,
  },
  {
    name: "a channel sender",
    entry: {
      participants: [
        {
          identity: {
            type: "observation",
            pluginId: "discord",
            accountId: null,
            senderKind: "human",
            id: "sender",
          },
        },
      ],
    },
    shared: true,
  },
  {
    name: "identities beyond the projected list",
    entry: {
      participants: [{ identity: { type: "profile", id: "owner-profile" } }],
      participantCount: 2,
    },
    shared: true,
  },
] as const)("treats a session with $name as shared=$shared", ({ entry, shared }) => {
  expect(
    sessionHasNonPrincipalParticipants({
      createdActor: owner,
      ...(entry as object),
    } as Parameters<typeof sessionHasNonPrincipalParticipants>[0]),
  ).toBe(shared);
});

it("treats any person as shared when the session has no principal", () => {
  expect(
    sessionHasNonPrincipalParticipants({
      participants: [{ identity: { type: "profile", id: "someone" } }],
    }),
  ).toBe(true);
});

it.each([false, true])(
  "keeps a legacy owed completion pending instead of borrowing a shared principal (shared=%s)",
  (shared) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const person = ensureGatewayOwnerProfile("Restart custody owner");
      const guest = ensureProfileForEmail("restart-guest@example.test");
      const target = {
        agentId: "main",
        physicalAgentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      const sessionKey = "agent:main:dashboard:shared-requester";
      const entry = {
        sessionId: "shared-requester",
        lifecycleRevision: "original-revision",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: person.id } as const,
      };
      replaceSessionEntrySync({ ...target, sessionKey }, entry);
      const scope = { agentId: "main", env: state.env, sessionKey, sessionId: entry.sessionId };
      recordSessionParticipant(scope, {
        identity: { type: "profile", id: person.id },
        promptedAt: 1,
      });
      if (shared) {
        recordSessionParticipant(scope, {
          identity: { type: "profile", id: guest.id },
          promptedAt: 2,
        });
      }
      // A legacy row: no saved requester source.
      const child = createSubagentRunRecord({
        runId: "shared-owed-completion",
        childSessionKey: "agent:main:subagent:shared-child",
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        spawnMode: "session",
        completionTarget: "parent",
        endedAt: 1,
        delivery: { status: "pending" as const },
      });
      subagentRuns.set(child.runId, child);
      subagentRuns.retireCompletionAuthority(child);
      try {
        const restart = {
          context: createContext(),
          signal: new AbortController().signal,
          log: { warn: vi.fn() },
        };
        restart.context.resolveGatewayContext ??= () => restart.context;
        const stores = await prepareRestartStores(restart, [target]);
        await prepareRestartCompletionCustody(restart, stores![0]!);
        if (shared) {
          expect(String(restart.log.warn.mock.calls[0]?.[0])).toContain(
            "no saved requester for this shared session",
          );
          // Not refused for good: the row keeps its pending delivery and stays unbound.
          expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(true);
          expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
        } else {
          expect(restart.log.warn.mock.calls).toEqual([]);
          expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(false);
        }
      } finally {
        const current = subagentRuns.get(child.runId);
        if (current) {
          subagentRuns.retireCompletionAuthority(current);
        }
        subagentRuns.delete(child.runId);
      }
    }),
);
