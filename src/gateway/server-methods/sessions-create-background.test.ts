import path from "node:path";
import { afterEach, assert, expect, it, onTestFinished } from "vitest";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import { taskCompletionEvents } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { deliverSubagentAnnouncement } from "../../agents/subagents/announce/subagent-announce-delivery.js";
import { loadSubagentRegistryFromSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { getSubagentRunByRunId } from "../../agents/subagents/registry/subagent-registry.js";
import { resetSubagentRegistryForTests } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../../skills/runtime/run-usage.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerBackgroundTurn } from "../session-background-turn.js";

const fault = useSqliteWorkerFault([
  ...["$backgroundTurn", "$movedRunId"].map((field) => ({
    name: "reject_marker",
    match: /^(?:update|insert into) session_nodes\b/u,
    sql: `CREATE TEMP TRIGGER reject_marker BEFORE UPDATE ON main.session_nodes
      WHEN json_extract(NEW.entry_json, '$."${field}"') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'marker rejected'); END`,
  })),
  {
    name: "reject_registration",
    match: /^insert into subagent_runs\b/u,
    sql: `CREATE TEMP TRIGGER reject_registration BEFORE INSERT ON main.subagent_runs
      BEGIN SELECT RAISE(ABORT, 'registration rejected'); END`,
  },
]);

const runId = "run-workflow";
afterEach(async () => {
  clearAgentRunContext(runId);
  consumeRunSkillUsage(runId);
  await resetSubagentRegistryForTests({ persist: false });
});

it.each([
  ["source", 0],
  ["copy", 1],
  ["registry", 2],
  ["withdrawn", -2],
  ["success", -1],
] as const)("keeps the saved handoff consistent (%s)", async (stage, index) => {
  await withOpenClawTestState({}, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg = { session: { store: storePath } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:dashboard:source";
    const key = "agent:main:dashboard:copy";
    const source = { sessionId: "source", updatedAt: 1 };
    const entry = {
      sessionId: "copy",
      updatedAt: 2,
      forkSource: { sessionKey, sessionId: source.sessionId },
    };
    await upsertSessionEntryCore({ agentId, storePath, sessionKey }, source);
    await upsertSessionEntryCore({ agentId, storePath, sessionKey: key }, entry);
    registerAgentRunContext(runId, { sessionKey, projectSessionActive: true });
    recordRunSkillUsage({
      runId,
      name: "stock",
      source: "workspace",
      activation: "read",
      workflow: true,
    });
    if (index >= 0) {
      fault.enable(index);
    }
    let withdrawn = false;
    if (stage === "withdrawn") {
      onTestFinished(
        sessionChanges.subscribe((change) => {
          if ("sessionKey" in change && change.sessionKey === key) {
            withdrawn = true;
          }
        }),
      );
    }
    const saved = registerBackgroundTurn({
      cfg,
      turn: { sessionKey, runId, skillName: "stock" },
      copy: { agentId, key, entry, storePath, isNew: true },
      assertCurrent: () => {
        if (withdrawn) {
          throw new Error("registration rejected after withdrawal");
        }
      },
    });
    const active = stage === "success";
    if (active) {
      await saved;
    } else {
      await expect(saved).rejects.toThrow(/rejected/);
    }
    const read = (chat: string) =>
      loadSessionEntry({ agentId, storePath, sessionKey: chat, readConsistency: "latest" });
    const original = read(sessionKey);
    const copy = read(key);
    expect(original?.sessionId).toBe(source.sessionId);
    expect(copy?.forkSource).toEqual(entry.forkSource);
    expect({
      registry: loadSubagentRegistryFromSqlite().get(runId)?.requesterSessionKey,
      resident: getSubagentRunByRunId(runId)?.requesterSessionKey,
      owner: original?.spawnedBy,
      sourceRun: original?.$backgroundTurn?.runId,
      copyRun: copy?.$movedRunId,
    }).toStrictEqual({
      registry: active ? key : undefined,
      resident: active ? key : undefined,
      owner: active ? key : undefined,
      sourceRun: active ? runId : undefined,
      copyRun: active ? runId : undefined,
    });
    if (active) {
      const result = "Inventory complete";
      const deliver = () =>
        deliverSubagentAnnouncement({
          requesterSessionKey: key,
          targetRequesterSessionKey: key,
          requesterIsSubagent: false,
          sourceSessionKey: sessionKey,
          sourceRunId: runId,
          expectsCompletionMessage: true,
          directIdempotencyKey: runId,
          triggerMessage: result,
          internalEvents: taskCompletionEvents({
            childSessionKey: sessionKey,
            childSessionId: source.sessionId,
            result,
          }),
        });
      await deliver();
      await deliver();
      const readMessages = async (chat: string, sessionId: string) => {
        const events = await loadTranscriptEvents({
          agentId,
          sessionKey: chat,
          sessionId,
          storePath,
        });
        return events.filter((event) => isIndexedSessionEntry(event) && event.type === "message");
      };
      const messages = await readMessages(key, entry.sessionId);
      expect(messages).toMatchObject([
        { message: { role: "assistant", content: [{ type: "text", text: result }] } },
      ]);
      await persistSessionTranscriptTurn(
        { agentId, sessionKey: key, sessionId: entry.sessionId, storePath },
        {
          cwd: state.workspaceDir,
          messages: [{ message: { role: "user", content: "Order B", timestamp: Date.now() } }],
        },
      );
      const next = "agent:main:dashboard:next";
      const fork = await forkSessionFromParentTranscript({
        agentId,
        parentEntry: entry,
        parentSessionKey: key,
        sessionKey: next,
        storePath,
        forkFrom: "last-completed",
      });
      assert(fork.status === "created");
      expect(await readMessages(next, fork.transcript.sessionId)).toEqual(messages);
    }
  });
});
