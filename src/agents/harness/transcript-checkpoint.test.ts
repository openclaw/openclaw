import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { checkpointText } from "../sessions/compaction/checkpoint.test-support.js";
import {
  assistantText,
  withSessionState,
} from "../sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { compactHarnessTranscript } from "./transcript-checkpoint.js";

it("saves the managed native checkpoint and keeps the last complete turn", async () => {
  await withSessionState("managed-native-checkpoint", async ({ state, scope }) => {
    const workspaceDir = state.statePath();
    const manager = await SessionManager.openAsync(scope, workspaceDir);
    for (const label of ["earlier project", "current project", "last project"]) {
      await manager.appendMessageAsync(makeUserMessage(`Review the ${label}.`, Date.now()));
      await manager.appendMessageAsync(assistantText(`Reviewed the ${label}.`));
    }
    const originalEntry = await readSessionEntryInWorker(scope);
    if (!originalEntry) {
      throw new Error("Missing the seeded session");
    }
    const summarize = vi.fn(async () => checkpointText({ Goal: "Review the projects." }));
    const result = await compactHarnessTranscript(
      {
        sessionId: scope.sessionId,
        sessionKey: scope.sessionKey,
        sessionTarget: scope,
        sessionFile: scope.storePath,
        workspaceDir,
        agentDir: state.agentDir("main"),
        provider: "antigravity-native",
        model: "gemini-example",
        trigger: "manual",
        contextTokenBudget: 4096,
        config: { agents: { defaults: { compaction: { keepRecentTokens: 1 } } } },
      },
      originalEntry,
      {},
      () => {},
      summarize,
    );

    expect(result).toMatchObject({ ok: true, compacted: true });
    expect(summarize).toHaveBeenCalledOnce();
    expect(summarize).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("Review the earlier project."),
      }),
    );
    const reopened = await SessionManager.openAsync(scope, workspaceDir);
    const context = reopened.buildSessionContext().messages;
    expect(context).toContainEqual(
      expect.objectContaining({
        role: "compactionSummary",
        summary: expect.stringContaining("Review the projects."),
      }),
    );
    expect(context.at(-2)).toMatchObject({ role: "user", content: "Review the last project." });
    expect(context.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Reviewed the last project." }],
    });
  });
});
