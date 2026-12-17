import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveSenderToolPolicy } from "../../agents/sender-tool-policy.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
  withTestChannelRegistry,
} from "../../channels/message-access/host-ingress.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { resolveToolsBySender } from "../../config/tools-by-sender.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.js";
import { buildGatewayRestartResumeText } from "../../gateway/session-restart-resume-prompt.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  captureSessionEventTarget,
  createSessionEventEnqueuer,
} from "../../plugins/runtime/runtime-session-events.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import * as dispatch from "../dispatch.js";
import {
  captureInboundRequesterOrigin,
  resolveInboundConversationToolPolicy,
} from "./reply-tool-authority-inbound.js";
import { buildSessionEventContext } from "./session-event-context.js";
import { enqueueSessionEventForHost } from "./session-event-handoff.js";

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

it("keeps the admitted channel requester on a policy retry and refuses revoked interactions", async () => {
  const channel = "slack";
  const accountId = "team";
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: channel }),
    groups: {
      resolveToolPolicy: (group) =>
        group.groupId?.toUpperCase() === "C1" &&
        group.groupSpace === "T1" &&
        group.accountId === accountId
          ? resolveToolsBySender({ ...group, toolsBySender: { "id:U1": { deny: ["edit"] } } })
          : undefined,
    },
  };
  await withTestChannelRegistry(plugin, () =>
    withOpenClawTestState({ label: "channel-interaction" }, async ({ env }) => {
      let config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        commands: { ownerAllowFrom: ["slack:U2"] },
        tools: { toolsBySender: { "id:U1": { deny: ["write"] } } },
      };
      setRuntimeConfigSnapshot(config);
      openOpenClawStateDatabase({ env });
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      const host = createHostIngressFixture(channel, config, { getRuntimeConfig: () => config });
      const scoped = <T>(run: () => T) =>
        withPluginRuntimeGatewayRequestScope(
          {
            isWebchatConnect: () => false,
            pluginId: channel,
            pluginOrigin: "bundled",
            assertSystemOwnerCurrent: () => {},
            resolveGatewayContext: host.owner.resolveGatewayContext,
          },
          run,
        );
      const enqueue = createSessionEventEnqueuer(enqueueSessionEventForHost);
      const main = "agent:main:main";
      const peer = "agent:main:slack:direct:u2";
      let allowed = true;
      const capture = async (
        sessionKey: string,
        senderId: string,
        authentication: "asserted" | "verified" = "verified",
      ) => {
        const scope = { agentId: "main", sessionKey };
        const direct = sessionKey === peer;
        const to = direct ? `user:${senderId}` : "channel:C1";
        const message = ingressMessage(channel, sessionKey, senderId, {
          accountId,
          from: direct ? `slack:${senderId}` : "slack:channel:C1",
          conversation: direct
            ? { kind: "direct", id: "D1" }
            : { kind: "channel", id: "C1", spaceId: "T1" },
          reply: { to },
        });
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, {
            identity: { authentication },
            groupPolicy: "open",
          }),
        );
        const context = host.buildContext({ ...message, channelIngress });
        const expectedTarget = await scoped(() =>
          captureSessionEventTarget("main", sessionKey, {
            context,
            reauthorize: async () => allowed,
          }),
        );
        return (destination = to) =>
          scoped(() =>
            enqueue("Interaction", {
              ...scope,
              expectedTarget,
              deliveryContext: { channel, accountId, to: destination },
            }),
          );
      };
      for (const sessionKey of [main, peer]) {
        writeSessionEntry(database, sessionKey, {
          lifecycleRevision: "original",
          sessionId: sessionKey === main ? "main-interactions" : "peer-interactions",
          updatedAt: Date.now(),
        });
      }
      const attempts: unknown[] = [];
      using boundary = vi
        .spyOn(dispatch, "dispatchInboundMessageWithRoutedChannelDispatcher")
        .mockImplementation(async ({ ctx, cfg, replyOptions }) => {
          const execution = replyOptions?.internalEventExecution;
          attempts.push({
            sender: ctx.SenderId,
            owner: getCommandOwnerAuthority(ctx)?.isCurrent() ?? false,
            principal: replyOptions?.sessionPrincipalTurn,
            senderPolicy: resolveSenderToolPolicy({
              ...captureInboundRequesterOrigin(ctx),
              config: cfg,
              agentId: "main",
            })?.deny,
            roomPolicy: resolveInboundConversationToolPolicy({ ctx, config: cfg })?.deny,
          });
          if (attempts.length === 1) {
            config = {
              ...config,
              agents: {
                ...config.agents,
                entries: {
                  main: {
                    ...config.agents?.entries?.main,
                    tools: { toolsBySender: { "channel:slack:U1": { deny: ["read"] } } },
                  },
                },
              },
            };
            setRuntimeConfigSnapshot(config);
            execution?.assertCurrent?.();
          }
          await execution?.beforeStart?.();
          execution?.onStarted?.("interaction-run");
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        });
      await expect(capture(main, "U1", "asserted")).rejects.toThrow("verified channel interaction");
      const send = await capture(main, "U1");
      const guest = send();
      const accepted = await guest.accepted;
      if (!accepted.ok) {
        throw accepted.cause ?? new Error(accepted.error);
      }
      await expect(guest.settled).resolves.toMatchObject({ status: "completed", delivered: false });
      const sendDirect = await capture(peer, "U2");
      const owner = sendDirect();
      await expect(owner.settled).resolves.toMatchObject({ status: "completed" });
      expect(attempts).toEqual([
        {
          sender: "U1",
          owner: false,
          principal: false,
          senderPolicy: ["write"],
          roomPolicy: ["edit"],
        },
        {
          sender: "U1",
          owner: false,
          principal: false,
          senderPolicy: ["read"],
          roomPolicy: ["edit"],
        },
        {
          sender: "U2",
          owner: true,
          principal: false,
          senderPolicy: undefined,
          roomPolicy: undefined,
        },
      ]);
      const stopped = { status: "failed", executionStarted: false };
      const routed = await capture(main, "U1");
      await expect(routed("channel:C2").settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("captured channel interaction"),
      });
      expect(boundary).toHaveBeenCalledTimes(3);

      const formerOwner = await capture(peer, "U2");
      config = { ...config, commands: { ownerAllowFrom: ["slack:U3"] } };
      setRuntimeConfigSnapshot(config);
      await expect(formerOwner().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("owner access ended"),
      });
      const revoked = await capture(main, "U1");
      allowed = false;
      await expect(revoked().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("interaction access ended"),
      });
      const stale = await capture(main, "U1");
      host.retire();
      await expect(stale().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("requester is no longer current"),
      });
    }),
  );
});
