import { expect, it, onTestFinished } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { resolveInboundConversationToolPolicy } from "./reply-tool-authority-inbound.js";
import { buildSessionEventContext, prepareSessionEventContext } from "./session-event-context.js";

it("keeps restart recovery intact for the agent and out of chat display", () => {
  const text =
    "The Gateway restarted while you were working. Resume your work: inspect saved child work before repeating effects. Workspace and publication ownership do not transfer.";
  const ctx = buildSessionEventContext({
    cfg: {},
    agentId: "main",
    sessionKey: "agent:main:repair",
    text,
    options: { source: "restart" },
    occurrenceId: "restart-occurrence",
    target: { sessionId: "existing", generation: "current" },
    assertCurrent() {},
  });
  expect(ctx.Body).toBe(text);
  expect(ctx.BodyForAgent).toBe(text);
  const displayed = projectChatDisplayMessages([
    { role: "user", content: ctx.BodyForAgent, provenance: ctx.InputProvenance },
  ]);
  expect(displayed).toEqual([]);
  expect(JSON.stringify(displayed)).not.toContain("publication ownership");
});

it("retains scheduled execution provenance without projecting the prompt as a result", () => {
  const sessionKey = "agent:main:scheduled-review";
  const job = makeCronJob({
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
  async (source) => {
    await expect(
      prepareSessionEventContext({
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
    ).rejects.toThrow("Restart recovery operator source");
  },
);

it("runs a channel event under the group policy of the conversation its producer named", () => {
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: "discord" }),
    groups: {
      resolveToolPolicy: (group) =>
        group.groupId === "thread-1" &&
        group.groupSpace === "guild-1" &&
        "groupParentId" in group &&
        group.groupParentId === "parent-1" &&
        group.groupChannel === "#greetings"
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
