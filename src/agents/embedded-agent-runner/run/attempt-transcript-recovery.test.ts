import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { SqliteTranscriptMutationConflictError } from "../../../config/sessions/session-mutation-conflict-error.js";
import * as workerAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { AgentMessage } from "../../runtime/index.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { stripSessionsYieldArtifacts } from "./attempt-sessions-yield.js";
import { normalizeCompactionRecoveryTranscriptTail } from "./attempt-transcript-helpers.js";

it.each(["yield", "compaction"] as const)(
  "recovers %s without publishing ahead of durable history",
  async (mode) => {
    await withOpenClawTestState({ label: "transcript-recovery" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId: "recovery",
        sessionKey: "agent:main:recovery",
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
      const reopen = () => SessionManager.openAsync(target);
      const sessionManager = await SessionManager.openAsync(target, state.workspaceDir);
      const user: AgentMessage = { role: "user", content: "continue", timestamp: 1 };
      await sessionManager.appendMessageAsync(user);
      const error = makeAgentAssistantMessage({
        content: [],
        stopReason: "error",
        errorMessage: "provider unavailable",
        timestamp: 2,
      });
      await sessionManager.appendMessageAsync(error);
      await sessionManager.appendCustomEntryAsync("preserved-state", { retained: true });
      const messages = [user, error];
      const activeSession = { messages, agent: { state: { messages } }, sessionManager };
      const recovery = { activeSession, sessionManager };
      const cleanup = () =>
        mode === "yield"
          ? stripSessionsYieldArtifacts(activeSession)
          : normalizeCompactionRecoveryTranscriptTail(recovery);
      const blocked = vi.fn(() => {
        throw new Error("recovery write failed");
      });
      const admission = probe.admission(workerAdmission, (request, grant, admit) => {
        const facts =
          isRecord(request.facts) && request.facts.kind === "session-manager-authority"
            ? request.facts.domainFacts
            : request.facts;
        if (
          request.stage === "commit" &&
          isRecord(facts) &&
          isRecord(facts.identity) &&
          facts.identity.nativeLocation === target.storePath
        ) {
          blocked();
        }
        admit(request, grant);
      });
      try {
        await expect(cleanup()).rejects.toThrow("recovery write failed");
      } finally {
        admission.mockRestore();
      }
      expect(blocked).toHaveBeenCalled();
      expect(activeSession.agent.state.messages).toEqual(messages);
      expect(sessionManager.buildSessionContext().messages).toEqual(messages);
      await cleanup();
      expect(activeSession.agent.state.messages).toEqual([user]);
      expect((await reopen()).buildSessionContext().messages).toEqual([user]);
      expect(sessionManager.getEntries()).toContainEqual(
        expect.objectContaining({ customType: "preserved-state" }),
      );
    });
  },
);

it("refuses compaction recovery when an unrelated custom message follows the failed reply", async () => {
  await withOpenClawTestState({ label: "recovery-notice" }, async (state) => {
    const target = {
      agentId: "main",
      sessionId: "recovery-notice",
      sessionKey: "agent:main:recovery-notice",
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const reopen = () => SessionManager.openAsync(target, state.workspaceDir);
    const sessionManager = await reopen();
    const user: AgentMessage = { role: "user", content: "continue", timestamp: 1 };
    const error = makeAgentAssistantMessage({ content: [], stopReason: "error", timestamp: 2 });
    const notice: AgentMessage = {
      role: "custom",
      customType: "background-exit",
      content: "The shell command exited with code 0.",
      display: false,
      timestamp: 3,
    };
    await sessionManager.appendMessageAsync(user);
    await sessionManager.appendMessageAsync(error);
    await (await reopen()).appendMessageAsync(notice);
    const messages = [user, error];
    const activeSession = { agent: { state: { messages } } };
    const before = (await reopen()).getBranch();

    await expect(
      normalizeCompactionRecoveryTranscriptTail({ activeSession, sessionManager }),
    ).rejects.toBeInstanceOf(SqliteTranscriptMutationConflictError);

    expect(activeSession.agent.state.messages).toBe(messages);
    expect((await reopen()).getBranch()).toEqual(before);
  });
});
