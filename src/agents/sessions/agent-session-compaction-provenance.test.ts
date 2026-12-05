import { expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { agentSessionAutomaticCompaction } from "./agent-session-compaction.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

it("reports who wrote each message a compaction folds into its summary", async () => {
  const sessionManager = SessionManager.inMemory();
  const fromSender = (content: string, timestamp: number, senderId: string, owner: boolean) =>
    Object.assign(makeUserMessage(content, timestamp), {
      provenance: { kind: "external_user" as const },
      __openclaw: { senderId, senderName: "Display name", senderIsOwner: owner },
    });
  await sessionManager.appendMessageAsync(fromSender("Ship the release notes.", 1, "admin", true));
  await sessionManager.appendMessageAsync(createAssistant(testModel, "Drafting them."));
  await sessionManager.appendMessageAsync(fromSender("What does it cost?", 3, "guest", false));
  await sessionManager.appendMessageAsync(
    Object.assign(makeUserMessage("Worker finished the export.", 4), {
      provenance: { kind: "inter_session" as const },
    }),
  );
  await sessionManager.appendMessageAsync(createAssistant(testModel, "Noted."));
  await sessionManager.appendMessageAsync(makeUserMessage("Summarize where we are.", 6));
  const { session } = await createTestSession({
    sessionManager,
    settingsManager: SettingsManager.inMemory({
      compaction: { reserveTokens: 1_024, keepRecentTokens: 1 },
      retry: { enabled: false },
    }),
  });

  const outcome = await session[agentSessionAutomaticCompaction](
    undefined,
    undefined,
    "deterministic",
  );

  expect(outcome).toMatchObject({ status: "completed" });
  expect(outcome.status === "completed" && outcome.compactedMessages).toEqual([
    { role: "user", provenanceKind: "external_user", senderId: "admin", senderIsOwner: true },
    { role: "assistant" },
    { role: "user", provenanceKind: "external_user", senderId: "guest", senderIsOwner: false },
    { role: "user", provenanceKind: "inter_session" },
    { role: "assistant" },
  ]);
  expect(streamMocks.streamSimple).not.toHaveBeenCalled();
});
