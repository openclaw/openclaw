import { expect, it, onTestFinished } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.js";
import { buildGatewayRestartResumeText } from "../../gateway/session-restart-resume-prompt.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { resolveInboundConversationToolPolicy } from "./reply-tool-authority-inbound.js";
import { buildSessionEventContext } from "./session-event-context.js";

it.each([false, true])(
  "keeps restart input small and hidden from chat (unresolved shell: %s)",
  (unresolvedShell) => {
    const sourceRunId = "r".repeat(128);
    const text = buildGatewayRestartResumeText(sourceRunId, unresolvedShell);
    const ctx = buildSessionEventContext({
      cfg: {},
      agentId: "main",
      sessionKey: "agent:main:repair",
      text,
      options: { source: "restart", sourceRunId },
      occurrenceId: "restart-occurrence",
      target: { sessionId: "existing", generation: "current" },
      assertCurrent() {},
    });
    expect(ctx.Body).toBe(text);
    expect(ctx.BodyForAgent).toBe(text);
    expect(text).toContain(sourceRunId);
    expect(text).not.toMatch(/read[- ]only/i);
    expect(Buffer.byteLength(text)).toBeLessThan(719);
    const displayed = projectChatDisplayMessages([
      { role: "user", content: ctx.BodyForAgent, provenance: ctx.InputProvenance },
    ]);
    expect(displayed).toEqual([]);
  },
);

it("retains an existing in-session Scribe's binding and scheduled execution provenance", () => {
  const sessionKey = "agent:main:scheduled-review";
  const job = makeCronJob({
    declarationKey: "knowledge:scribe:conversations",
    payload: { kind: "agentTurn", message: "Learn from conversations" },
    sessionTarget: `session:${sessionKey}`,
    state: { runningAtMs: 1_000 },
  });
  const text = "Check the review and continue the authorized task.";
  const ctx = buildSessionEventContext({
    cfg: {},
    agentId: "main",
    sessionKey,
    text,
    options: {
      source: "cron",
      scheduledAutomation: {
        job,
        occurrence: TEST_SCHEDULED_OCCURRENCE,
        admissionSource: "operator-schedule",
        assertCurrent() {},
      },
    },
    occurrenceId: "scheduled-occurrence",
    target: { sessionId: "existing-session", generation: "current" },
    assertCurrent() {},
  });
  const messages = projectChatDisplayMessages(
    [{ role: "user", content: ctx.Body, provenance: ctx.InputProvenance }],
    { resolveCronJobName: () => "Review watcher" },
  );
  expect(messages).toEqual([]);
  expect(ctx.GatewayRunToolBindings).toEqual({ knowledge_scribe: "conversations" });
  expect(ctx.InputProvenance).toEqual({
    kind: "internal_system",
    sourceTool: "cron_execution",
    jobId: job.id,
    runId: "cron:job-1:1000",
    sourceSessionKey: sessionKey,
  });
  expect(ctx.BodyForAgent).toBe(text);
});

it.each([undefined, { version: 1 }, { version: 1, snapshot: null }])(
  "refuses new-session context for an undecodable scheduled authority: %j",
  (source) => {
    expect(() =>
      buildSessionEventContext({
        cfg: {},
        agentId: "main",
        sessionKey: "agent:main:scheduled",
        text: "work",
        options: {
          source: "cron",
          scheduledAutomation: {
            job: {
              ...makeCronJob({}),
              operatorSource: { executionRevision: "invalid", source } as never,
            },
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            admissionSource: "operator-schedule",
            assertCurrent() {},
          },
        },
        occurrenceId: "invalid-occurrence",
        target: { sessionId: "", generation: "current" },
        assertCurrent() {},
      }),
    ).toThrow("Restart recovery operator source");
  },
);

it("runs a channel event under the group policy of the conversation its producer named", () => {
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: "discord" }),
    groups: {
      resolveToolPolicy: ({ groupId, groupSpace, groupParentId, groupChannel }) =>
        groupId === "thread-1" &&
        groupSpace === "guild-1" &&
        groupParentId === "parent-1" &&
        groupChannel === "#greetings"
          ? { deny: ["exec"] }
          : undefined,
    },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
  onTestFinished(resetPluginRuntimeStateForTest);
  const sessionKey = "agent:main:discord:channel:thread-1";
  const ctx = buildSessionEventContext({
    cfg: {},
    agentId: "main",
    sessionKey,
    text: "A member came online.",
    options: {
      source: "plugin",
      groupSpace: "guild-1",
      groupParentId: "parent-1",
      groupChannel: "#greetings",
    },
    occurrenceId: "presence-occurrence",
    deliveryContext: { channel: "discord", to: "channel:thread-1", accountId: "default" },
    target: { sessionId: "", generation: "current" },
    assertCurrent() {},
  });
  expect(resolveInboundConversationToolPolicy({ ctx, config: {} })).toEqual({ deny: ["exec"] });
});
