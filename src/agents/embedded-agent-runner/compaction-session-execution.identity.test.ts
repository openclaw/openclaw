import { expect, it } from "vitest";
import { agentSessionAutomaticCompaction } from "../sessions/agent-session-compaction.js";
import { useDirectCompactionSessionFixture } from "./compact.hooks.fixture.test-support.js";
import { createAgentSessionMock } from "./compact.hooks.harness.js";

const sessionKey = "agent:main:recovery-identity";
const fixture = useDirectCompactionSessionFixture(sessionKey);
it("persists recovery compaction under the identity its progress announced", async () => {
  const { compact, storePath, prepared } = fixture;
  await compact({
    agentId: "main",
    sessionId: prepared.sessionId,
    sessionKey,
    sessionFile: sessionKey,
    provider: "openai", // direct compaction callers pass the session model
    model: "gpt-6-astra",
    sessionTarget: { agentId: "main", sessionId: prepared.sessionId, sessionKey, storePath },
    workspaceDir: prepared.workspaceDir,
    trigger: "overflow",
    diagId: "ovf-host-progress",
  });

  const { session } = await createAgentSessionMock.mock.results[0]!.value;
  expect(session[agentSessionAutomaticCompaction]).toHaveBeenCalledOnce();
  expect(session[agentSessionAutomaticCompaction].mock.calls[0]?.[2]).toMatchObject({
    itemId: "ovf-host-progress",
  });
});
