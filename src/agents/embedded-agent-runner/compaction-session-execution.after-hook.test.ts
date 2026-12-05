import { beforeEach, expect, it } from "vitest";
import type { PluginHookCompactedMessage } from "../../plugins/hook-types.js";
import { agentSessionAutomaticCompaction } from "../sessions/agent-session-compaction.js";
import { useDirectCompactionSessionFixture } from "./compact.hooks.fixture.test-support.js";
import { createAgentSessionMock, hookRunner } from "./compact.hooks.harness.js";

const sessionKey = "agent:main:after-hook";
const fixture = useDirectCompactionSessionFixture(sessionKey);
beforeEach(() => {
  hookRunner.hasHooks.mockReturnValue(true);
});

it("gives after_compaction the summary and who wrote each folded message", async () => {
  const { compact, storePath, prepared } = fixture;
  const compactedMessages: PluginHookCompactedMessage[] = [
    { role: "user", provenanceKind: "external_user", senderId: "admin", senderIsOwner: true },
    { role: "assistant" },
    { role: "user", provenanceKind: "external_user", senderId: "guest", senderIsOwner: false },
  ];
  const createSession = createAgentSessionMock.getMockImplementation();
  if (!createSession) {
    throw new Error("Compaction session fixture is not initialized");
  }
  createAgentSessionMock.mockImplementationOnce(async (...args) => {
    const created = await createSession(...args);
    const automatic = created.session[agentSessionAutomaticCompaction];
    const committed = automatic.getMockImplementation();
    if (!committed) {
      throw new Error("Automatic compaction fixture is not initialized");
    }
    automatic.mockImplementationOnce(async (...compactionArgs) => ({
      ...(await committed(...compactionArgs)),
      compactedMessages,
    }));
    return created;
  });

  const result = await compact({
    agentId: "main",
    sessionId: prepared.sessionId,
    sessionKey,
    sessionFile: sessionKey,
    provider: "openai",
    model: "gpt-6-astra",
    sessionTarget: { agentId: "main", sessionId: prepared.sessionId, sessionKey, storePath },
    workspaceDir: prepared.workspaceDir,
    trigger: "overflow",
  });

  expect(result).toMatchObject({ ok: true, compacted: true, result: { summary: "summary" } });
  expect(hookRunner.runAfterCompaction).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ summary: "summary", compactedMessages }),
    expect.objectContaining({ sessionKey, sessionId: prepared.sessionId }),
  );
});
