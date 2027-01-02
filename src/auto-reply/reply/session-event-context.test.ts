import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { prepareConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../../agents/conversation-tool-policy-pipeline.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { resolveEffectiveCurrentChannelContextForRequest } from "../../agents/tools/message-tool-discovery.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
  withTestChannelRegistry,
} from "../../channels/message-access/host-ingress.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { mergeSessionOrigin } from "../../config/sessions/metadata-projection.js";
import { deriveSessionOrigin } from "../../config/sessions/metadata.js";
import {
  readSessionEntryRow,
  writeSessionEntry,
} from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.js";
import { buildGatewayRestartResumeText } from "../../gateway/session-restart-resume-prompt.js";
import { shouldUseInternalSourceReplySink } from "../../infra/outbound/internal-source-reply.js";
import { resolveImplicitMessageActionTarget } from "../../infra/outbound/message-action-normalization.js";
import { runMessageAction } from "../../infra/outbound/message-action-runner.js";
import {
  addChannelAllowFromStoreEntry,
  removeChannelAllowFromStoreEntry,
} from "../../pairing/pairing-store.js";
import { readChannelAllowFromStore } from "../../pairing/pairing-store.read.js";
import { getSessionBindingService } from "../../plugin-sdk/conversation-binding-runtime.js";
import {
  getGlobalPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../plugins/legacy-sdk-resource-host.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { markPluginRegistryActive } from "../../plugins/registry-lifecycle.js";
import { createOwnershipRecord } from "../../plugins/registry-ownership.test-support.js";
import { createRuntimeTestRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import {
  disposePluginRegistryInstances,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import * as sessionEvents from "../../plugins/runtime/runtime-session-events.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  changeCanonicalUserChannelIdentity,
  publishCanonicalUserChannelPolicy,
} from "../../state/user-channel-identity-operations.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import * as dispatch from "../dispatch.js";
import { runAgentTurnWithOutcome } from "./agent-runner-execution-outcome.js";
import { buildThreadingToolContext } from "./agent-runner-utils.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import { resolveElevatedPermissions } from "./reply-elevated.js";
import {
  captureInboundRequesterOrigin,
  resolveInboundConversationToolPolicy,
  resolveInboundReplyToolAuthorityOverlay,
} from "./reply-tool-authority-inbound.js";
import { createQuietTypingSignaler } from "./reply.test-helpers.js";
import * as routedReplies from "./route-reply.js";
import { buildSessionEventContext } from "./session-event-context.js";
import { resolveSourceReplyDeliveryMode } from "./source-reply-delivery-mode.js";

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

it.each([
  ["a helper's", [], "subagent"],
  ["a command's", undefined, undefined],
] as const)("%s result names its source", (_name, subagentCompletions, sourceRole) => {
  const ctx = buildSessionEventContext({
    cfg: {},
    agentId: "main",
    sessionKey: "agent:main:main",
    text: "result",
    options: {
      source: "exec",
      subagentCompletions: subagentCompletions && [...subagentCompletions],
    },
    occurrenceId: "result",
    target: { sessionId: "existing", generation: "current" },
    assertCurrent() {},
  });
  expect(ctx.InputProvenance?.sourceTool).toBe("exec");
  expect(ctx.InputProvenance?.sourceRole).toBe(sourceRole);
});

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
  type ShortcutProfile = {
    senderId: string;
    initialName?: string;
    profileFailure?: "once" | "ongoing" | "nameless" | "deactivated";
    global?: boolean;
    threadTs?: string;
  };
  const { createSlackShortcut } = await loadBundledPluginFacade<{
    createSlackShortcut: (
      params: {
        runtime: ReturnType<typeof createPluginRuntime>;
        cfg: OpenClawConfig;
        stateDir: string;
        actionTs: string;
        modal?: { channelId?: string; sessionKey: string };
      } & ShortcutProfile,
    ) => {
      receive: () => Promise<void>;
      stop: () => void;
      replace: () => void;
      close: () => Promise<void>;
    };
  }>({ pluginId: channel, artifactBasename: "interaction.test-api.js" });
  const { slackPlugin: plugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
    pluginId: channel,
    artifactBasename: "channel-plugin-api.ts",
  });
  await withTestChannelRegistry(plugin, () =>
    withOpenClawTestState({ label: "channel-interaction" }, async ({ env, stateDir }) => {
      let config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        channels: {
          slack: {
            groupPolicy: "open",
            accounts: { team: {} },
            dmPolicy: "pairing",
            channels: {
              "team:T1:channel:C1": {
                toolsBySender: {
                  "id:U1": { deny: ["edit"] },
                  "id:U12345678": { deny: ["edit"] },
                  "channel:slack:U12345678": { deny: ["edit", "write"] },
                  "id:U87654321": { deny: ["edit", "write"] },
                  "channel:slack:U87654321": { deny: ["edit"] },
                  "channel:slack:U22222222": { deny: [] },
                  "channel:slack:U33333333": { deny: ["web_search", "write"] },
                  "name:ada": { deny: ["web_search"] },
                  "*": { deny: ["write"] },
                },
              },
              "team:T1:channel:C99": {
                tools: { deny: ["exec"] },
                toolsBySender: { "name:Cedar": { deny: ["read"] } },
              },
            },
          },
        },
        tools: {
          toolsBySender: {
            "id:U1": { deny: ["write"] },
            "id:U12345678": { deny: ["process"] },
            "channel:slack:U12345678": { deny: ["exec"] },
            "id:U87654321": { deny: ["exec"] },
            "channel:slack:U87654321": { deny: ["process"] },
          },
          elevated: { allowFrom: { slack: ["name:Cedar", "name:Willow"] } },
        },
      };
      openOpenClawStateDatabase({ env });
      const publishOwners = async (owners: string[]) => {
        config = { ...config, commands: { ownerAllowFrom: owners } };
        setRuntimeConfigSnapshot(config);
        await publishCanonicalUserChannelPolicy(config.gateway, owners);
      };
      await publishOwners(["slack:U2"]);
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      const host = createHostIngressFixture(channel, config, { getRuntimeConfig: () => config });
      const runtime = createPluginRuntime();
      const sdkResources = new LegacyPluginSdkResourceHost();
      onTestFinished(() => sdkResources.close());
      bindLegacyPluginSdkResourceHost(host.owner.resolveGatewayContext, sdkResources);
      bindGatewayContextResolver(runtime, host.owner.resolveGatewayContext);
      const resolveChannelGateway = () => (host.owner.isLive() ? host.gateway : undefined);
      bindGatewayContextResolver(resolveChannelGateway, host.owner.resolveGatewayContext);
      bindGatewayContextResolver(runtime.subagent, resolveChannelGateway);
      const builder = createRuntimeTestRegistry(runtime);
      onTestFinished(async () => void (await disposePluginRegistryInstances(builder.registry)));
      const record = createOwnershipRecord(channel, { origin: "bundled" });
      const api = builder.createApi(record, { config });
      api.registerChannel({ plugin });
      markPluginRegistryActive(builder.registry);
      const {
        system,
        channel: { inbound },
      } = api.runtime;
      const registered: typeof system & Partial<sessionEvents.ChannelInteractionBindingV1> = system;
      const captureInteraction = registered.captureChannelInteractionTargetV1;
      if (!captureInteraction) {
        throw new Error("Registered channel is missing its interaction binding");
      }
      const profiles = new Map([["U4", "Ada"]]);
      const main = "agent:main:main";
      const unopened = "agent:main:slack:channel:c1:thread:1712345678.222222";
      const peer = "agent:main:slack:direct:u2";
      const modal = "agent:main:slack:channel:c99";
      const wrappedModal = "agent:main:subagent:slack:channel:c99";
      const wrappedGroup = "agent:main:subagent:slack:group:c99";
      const modalThread = "1712345678.123456";
      const threadedModal = `${modal}:thread:${modalThread}`;
      const fork = "agent:main:fork:556fdd5d-4e49-4099-8fa4-33527b988d57";
      let allowed = true;
      const capture = async (
        sessionKey: string,
        senderId: string,
        authentication: "asserted" | "verified" = "verified",
      ) => {
        const scope = { agentId: "main", sessionKey };
        const direct = sessionKey === peer;
        const channelId = sessionKey === modal ? "C99" : "C1";
        const to = direct ? `user:${senderId}` : sessionKey === modal ? undefined : "channel:C1";
        const message = ingressMessage(channel, sessionKey, senderId, {
          accountId,
          sender: { id: senderId, name: profiles.get(senderId) },
          from: direct ? `slack:${senderId}` : `slack:channel:${channelId}`,
          conversation: direct
            ? { kind: "direct", id: "D1" }
            : { kind: "channel", id: channelId, spaceId: "T1" },
          reply: { to: to ?? "" },
        });
        const channelIngress = await inbound.ingress.resolveStable(
          ingressInput(message, {
            identity: { authentication },
            groupPolicy: "open",
          }),
        );
        const context = inbound.buildContext({ ...message, channelIngress });
        const expectedTarget = await captureInteraction("main", sessionKey, {
          context,
          reauthorize: async () => {
            if (!allowed) {
              return false;
            }
            return context.SenderName && !profiles.has(senderId)
              ? { unavailableProfile: { conversationSenderKeys: [] } }
              : { senderName: profiles.get(senderId) };
          },
        });
        return (destination = to) =>
          system.enqueueSessionEvent("Interaction", {
            ...scope,
            createIfMissing: sessionKey === unopened ? true : undefined,
            expectedTarget,
            deliveryContext: { channel, accountId, to: destination },
          });
      };
      for (const sessionKey of [
        main,
        peer,
        modal,
        wrappedModal,
        wrappedGroup,
        threadedModal,
        fork,
        "agent:main:slack:channel:c1",
      ]) {
        writeSessionEntry(database, sessionKey, {
          lifecycleRevision: "original",
          sessionId: `interactions-${sessionKey.replaceAll(":", "-")}`,
          updatedAt: Date.now(),
        });
      }
      const attempts: unknown[] = [];
      const starts: unknown[] = [];
      let beforeShortcutStart: (() => void | Promise<void>) | undefined;
      using boundary = vi
        .spyOn(dispatch, "dispatchInboundMessageWithRoutedChannelDispatcher")
        .mockImplementation(async ({ ctx, cfg, replyOptions, dispatcherOptions }) => {
          const execution = replyOptions?.internalEventExecution;
          expect(execution?.requesterOrigin).toBeUndefined();
          const sessionCtx = { ...ctx };
          const elevated = resolveElevatedPermissions({
            cfg: cfg ?? config,
            ctx,
            agentId: "main",
            provider: channel,
          });
          const followupRun = createTestFollowupRun({
            config: cfg ?? config,
            internalEventExecution: execution,
            sessionKey: ctx.SessionKey,
            messageProvider: ctx.OriginatingChannel,
            agentAccountId: ctx.AccountId,
            senderId: ctx.SenderId,
            senderName: ctx.SenderName,
            requesterOrigin: captureInboundRequesterOrigin(ctx),
            bashElevated: {
              enabled: elevated.enabled,
              allowed: elevated.allowed,
              defaultLevel: "off",
            },
          });
          const capabilityProfile = await prepareConversationCapabilityProfile({
            requesterOrigin: followupRun.run.requesterOrigin,
            config: cfg,
            agentId: "main",
            sessionKey: ctx.SessionKey,
            messageProvider: ctx.OriginatingChannel,
            agentAccountId: ctx.AccountId,
          });
          const attempt = {
            sender: ctx.SenderId,
            owner: getCommandOwnerAuthority(ctx)?.isCurrent() ?? false,
            principal: replyOptions?.sessionPrincipalTurn,
            senderPolicy: capabilityProfile.policy.senderPolicy?.deny,
            roomPolicy: capabilityProfile.policy.groupPolicy?.deny,
          };
          attempts.push(attempt);
          if (attempts.length === 1) {
            config = {
              ...config,
              agents: {
                ...config.agents,
                entries: {
                  main: {
                    ...config.agents?.entries?.main,
                    tools: {
                      toolsBySender: { "channel:slack:U1": { deny: ["read"] } },
                      elevated: { allowFrom: { slack: ["name:Cedar"] } },
                    },
                  },
                },
              },
            };
            setRuntimeConfigSnapshot(config);
            execution?.assertCurrent?.();
          }
          await beforeShortcutStart?.();
          const runId = `interaction-run-${attempts.length}`;
          await runAgentTurnWithOutcome(
            {
              commandBody: ctx.Body ?? "",
              sessionKey: ctx.SessionKey,
              sessionCtx,
              followupRun,
              blockStreamingEnabled: false,
              resolvedBlockStreamingBreak: "message_end",
              resolvedVerboseLevel: "off",
              typingSignals: createQuietTypingSignaler(),
              blockReplyPipeline: null,
              applyReplyToMode: (payload) => payload,
              shouldEmitToolResult: () => false,
              shouldEmitToolOutput: () => false,
              pendingToolTasks: new Set(),
              getActiveSessionEntry: () => undefined,
            },
            runId,
            async () => {
              execution?.onStarted(runId);
              const { run } = followupRun;
              starts.push({
                ...attempt,
                name: run.senderName,
                requester: run.requesterOrigin?.senderName,
                requesterAccount: run.requesterOrigin?.accountId,
                sessionName: sessionCtx.SenderName,
                elevated: run.bashElevated?.allowed,
                tools: projectConversationToolNames({
                  capabilityProfile,
                  toolNames: ["read", "write", "edit", "web_search"],
                  warn: (message) => {
                    throw new Error(message);
                  },
                }),
              });
              return {
                runId,
                outcome: {
                  kind: "settled",
                  status: "ok",
                  result: { payloads: [], meta: { durationMs: 0 } },
                  resolved: { provider: "fixture", model: "fixture" },
                  fallback: { exhausted: false, attempts: [] },
                  autoCompactionCount: 0,
                },
              };
            },
          );
          if (
            ctx.ChatId === "C99" &&
            (ctx.MessageThreadId === modalThread || ctx.OriginatingTo === "channel:C99")
          ) {
            await dispatcherOptions.deliver({ text: "Received" }, { kind: "final" });
            return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
          }
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        });
      await expect(capture(main, "U1", "asserted")).rejects.toThrow("verified channel interaction");
      const send = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: main,
          operatorAuthority: createTestOperatorAuthority({
            profileId: "other",
            scopes: ["operator.admin"],
          }),
          requesterOrigin: {
            sessionKey: main,
            messageProvider: channel,
            accountId,
            conversationId: "channel:C1",
            senderId: "U2",
          },
          gatewayContextResolver: resolveChannelGateway,
        },
        () => capture(main, "U1"),
      );
      const guest = send();
      const accepted = await guest.accepted;
      if (!accepted.ok) {
        throw accepted.cause ?? new Error(accepted.error);
      }
      await expect(guest.settled).resolves.toMatchObject({ status: "completed", delivered: false });
      const sendDirect = await capture(peer, "U2");
      await publishOwners(["slack:U2", "slack:U3"]);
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

      const [first, second] = await Promise.all([capture(main, "U1"), capture(main, "U4")]);
      for (const sendInteraction of [second, first, await capture(modal, "U900")]) {
        await expect(sendInteraction().settled).resolves.toMatchObject({ status: "completed" });
      }
      expect(attempts.slice(3)).toMatchObject([
        { sender: "U4", roomPolicy: ["web_search"] },
        { sender: "U1", roomPolicy: ["edit"] },
        { sender: "U900", roomPolicy: ["exec"] },
      ]);

      const queue = await capture(main, "U4");
      const pending = Array.from({ length: 20 }, () => queue());
      try {
        expect(() => queue()).toThrow(
          expect.objectContaining({ name: "SystemEventQueueFullError" }),
        );
      } finally {
        for (const receipt of pending) {
          receipt.cancel();
        }
        const outcomes = await Promise.all(pending.map((receipt) => receipt.settled));
        expect(outcomes.every((outcome) => !outcome.executionStarted)).toBe(true);
      }
      const instance = getPluginInstance(record);
      if (!instance) {
        throw new Error("Missing registered Slack instance");
      }
      using enqueue = vi.spyOn(runtime.system, "enqueueSessionEvent");
      const bindings = getSessionBindingService();
      for (const [senderId, sessionKey] of [
        ["U12345678", "agent:main:discord:channel:123"],
        ["U87654321", "agent:main:telegram:group:456:thread:789"],
        ["U12345678", "agent:main:subagent:discord:channel:123"],
        ["U87654321", "agent:main:subagent:discord:channel:123"],
        ["U12345678", "agent:main:subagent:telegram:group:456:thread:789"],
        ["U87654321", "agent:main:subagent:telegram:group:456:thread:789"],
      ] as const) {
        enqueue.mockClear();
        const dispatched = attempts.length;
        const shortcut = instance.run(() =>
          createSlackShortcut({
            runtime: api.runtime,
            cfg: config,
            stateDir,
            senderId,
            initialName: "Ada",
            actionTs: "1700000003.000001",
          }),
        );
        const binding = await bindings.bind({
          targetKind: "session",
          targetSessionKey: sessionKey,
          placement: "current",
          conversation: { channel, accountId, conversationId: "C1" },
        });
        try {
          using captured = vi.spyOn(sessionEvents, "captureChannelInteractionTargetV1");
          await instance.run(shortcut.receive);
          expect(captured).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            "main",
            sessionKey,
            expect.objectContaining({
              context: expect.objectContaining({ SenderId: senderId, OriginatingChannel: channel }),
            }),
          );
          await expect(captured.mock.results[0]?.value).rejects.toThrow(
            "verified channel interaction",
          );
          expect(enqueue).not.toHaveBeenCalled();
          expect(attempts).toHaveLength(dispatched);
        } finally {
          await bindings.unbind({ bindingId: binding.bindingId, reason: "test cleanup" });
          await shortcut.close();
        }
      }
      const expectModal = async (
        sessionKey: string,
        {
          requested = sessionKey,
          sessionOnly,
          parent,
          retry,
        }: {
          requested?: string;
          sessionOnly?: boolean;
          parent?: "plugin" | "inactive" | "unassigned";
          retry?: boolean;
        } = {},
      ) => {
        const channelId = sessionOnly ? undefined : "C99";
        const expectedThread = parent === "inactive" ? undefined : modalThread;
        enqueue.mockClear();
        const previous = config;
        const dispatched = attempts.length;
        const started = starts.length;
        if (sessionOnly) {
          config = {
            ...config,
            channels: { slack: { ...config.channels?.slack, dm: { enabled: false } } },
          };
        }
        if (parent === "unassigned") {
          config = {
            ...config,
            agents: {
              ...config.agents,
              ownership: "explicit",
              entries: { ...config.agents?.entries, ops: {} },
            },
          };
        }
        if (config !== previous) {
          setRuntimeConfigSnapshot(config);
        }
        const form = instance.run(() =>
          createSlackShortcut({
            runtime: api.runtime,
            cfg: config,
            stateDir,
            actionTs: "1700000000.000001",
            senderId: "U900",
            initialName: "Ada",
            modal: { channelId, sessionKey: requested },
          }),
        );
        const bindingIds: string[] = [];
        try {
          if (parent === "plugin" || parent === "inactive") {
            const room = await bindings.bind({
              targetKind: "session",
              targetSessionKey: "agent:main:plugin:room",
              placement: "current",
              conversation: { channel, accountId, conversationId: "C99" },
              metadata: {
                pluginBindingOwner: "plugin",
                pluginId: "room-owner",
                pluginRoot: stateDir,
              },
            });
            bindingIds.push(room.bindingId);
          }
          if (sessionKey !== threadedModal) {
            const binding = await bindings.bind({
              targetKind: "session",
              targetSessionKey: sessionKey,
              placement: "current",
              conversation: {
                channel,
                accountId,
                conversationId: modalThread,
                parentConversationId: "C99",
              },
            });
            bindingIds.push(binding.bindingId);
          }
          using captured = vi.spyOn(sessionEvents, "captureChannelInteractionTargetV1");
          using finalReply = vi
            .spyOn(routedReplies, "routePreparedReply")
            .mockResolvedValue({ ok: true, delivered: true });
          if (retry) {
            beforeShortcutStart = () => {
              if (attempts.length !== dispatched + 1) {
                return;
              }
              const updated = structuredClone(config);
              const room = updated.channels?.slack?.channels?.["team:T1:channel:C99"];
              if (!room?.toolsBySender) {
                throw new Error("Missing Slack room sender policy");
              }
              room.toolsBySender["channel:slack:U900"] = { deny: ["write"] };
              setRuntimeConfigSnapshot(updated);
            };
          }
          await instance.run(form.receive);
          expect(captured).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            "main",
            sessionKey,
            expect.objectContaining({
              context: expect.objectContaining({
                SenderId: "U900",
                AccountId: accountId,
                OriginatingChannel: channel,
                ChatId: "C99",
                ChatType: "channel",
                GroupSpace: "T1",
                SessionKey: sessionKey,
                MessageThreadId: expectedThread,
              }),
            }),
          );
          const destination = {
            channel,
            accountId,
            to: channelId ? "channel:C99" : undefined,
            threadId: expectedThread,
          };
          expect(enqueue.mock.calls[0]?.[1].expectedTarget).toBe(
            await captured.mock.results[0]?.value,
          );
          expect(enqueue).toHaveBeenCalledExactlyOnceWith(
            expect.any(String),
            expect.objectContaining({
              sessionKey,
              deliveryContext: destination,
            }),
          );
          const receipt = enqueue.mock.results[0];
          if (receipt?.type !== "return") {
            throw new Error("Missing Slack modal receipt");
          }
          await expect(receipt.value.accepted).resolves.toMatchObject({ ok: true });
          await expect(receipt.value.settled).resolves.toMatchObject({
            status: "completed",
            executionStarted: true,
            deliveryAttempted: Boolean(channelId),
            delivered: Boolean(channelId),
            summary: "Received",
          });
          expect(starts).toHaveLength(started + 1);
          if (retry) {
            expect(attempts.slice(dispatched)).toMatchObject([
              { sender: "U900", roomPolicy: ["exec"] },
              { sender: "U900", roomPolicy: ["write"] },
            ]);
            expect(starts.at(-1)).toMatchObject({
              sender: "U900",
              roomPolicy: ["write"],
              tools: ["read", "edit", "web_search"],
            });
          } else {
            expect(starts.at(-1)).toMatchObject({ sender: "U900", roomPolicy: ["exec"] });
          }
          const turn = boundary.mock.calls.at(-1)?.[0].ctx;
          if (turn?.SessionKey !== sessionKey) {
            throw new Error("Missing dispatched Slack modal");
          }
          const cfg: OpenClawConfig = {
            ...config,
            messages: { groupChat: { visibleReplies: "message_tool" } },
            channels: {
              slack: {
                ...config.channels?.slack,
                accounts: { team: { botToken: "xoxb-fixture", appToken: "xapp-fixture" } },
              },
            },
          };
          const mode = resolveSourceReplyDeliveryMode({ cfg, ctx: turn });
          expect(mode).toBe("message_tool_only");
          const stored = normalizeSessionDeliveryState({
            context: { channel, accountId, to: "channel:C88" },
          });
          for (const delivery of [undefined, stored]) {
            const route = resolveEffectiveReplyRoute({ ctx: turn, entry: { delivery } });
            const threading = buildThreadingToolContext({
              config: cfg,
              sessionCtx: { ...turn, OriginatingTo: route.to },
              hasRepliedRef: undefined,
            });
            const toolContext = {
              ...threading,
              ...(await resolveEffectiveCurrentChannelContextForRequest(
                { ...threading, agentSessionKey: sessionKey },
                { config: cfg, action: "send", params: {}, accountId },
              )),
            };
            expect(toolContext.currentChannelProvider).toBe(channel);
            expect(toolContext.currentThreadTs).toBe(expectedThread);
            expect
              .soft(resolveImplicitMessageActionTarget(toolContext, "send"))
              .toBe(destination.to);
            const input = {
              cfg,
              action: "send" as const,
              sessionKey,
              sourceReplyDeliveryMode: mode,
              toolContext,
            };
            const internal = await shouldUseInternalSourceReplySink(input, {});
            expect.soft(internal).toBe(!channelId);
            if (!channelId && internal) {
              await expect(
                runMessageAction({
                  ...input,
                  params: { message: "Received" },
                  dryRun: true,
                }),
              ).resolves.toMatchObject({
                handledBy: "internal-source",
                to: "current-run",
                dryRun: true,
              });
            }
          }
          if (channelId) {
            expect(finalReply).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ ...destination, sessionKey }),
            );
          } else {
            expect(finalReply).not.toHaveBeenCalled();
          }
        } finally {
          beforeShortcutStart = undefined;
          if (config !== previous || retry) {
            config = previous;
            setRuntimeConfigSnapshot(config);
          }
          for (const bindingId of bindingIds.toReversed()) {
            await bindings.unbind({ bindingId, reason: "test cleanup" });
          }
          await form.close();
        }
      };
      await expectModal(threadedModal);
      await expectModal(threadedModal, { sessionOnly: true });
      await expectModal(threadedModal, {
        requested: `agent:main:slack:channel:team:t1:channel:c99:thread:${modalThread}`,
      });
      await expectModal(fork);
      await expectModal(wrappedModal);
      await expectModal(wrappedModal, { sessionOnly: true });
      await expectModal(wrappedGroup, {
        sessionOnly: true,
        requested: "agent:main:subagent:slack:group:team:T1:channel:C99",
      });
      await expectModal(main);
      await expectModal(main, { parent: "plugin" });
      await expectModal(main, { parent: "unassigned" });
      await expectModal(modal, {
        requested: "agent:main:slack:channel:team:T1:channel:C99",
        parent: "unassigned",
      });
      await expectModal(modal, { parent: "inactive" });
      const expectCompleted = async (
        receipt: ReturnType<typeof system.enqueueSessionEvent>,
        scenario: string,
      ) => {
        const acceptance = await receipt.accepted;
        if (!acceptance.ok) {
          throw new Error(`${scenario}: ${acceptance.error}`, { cause: acceptance.cause });
        }
        await expect(receipt.settled, scenario).resolves.toMatchObject({
          status: "completed",
          executionStarted: true,
        });
      };
      const previousHooks = getGlobalPluginRegistry();
      const claim = vi.fn();
      const pluginId = "room-owner";
      try {
        initializeGlobalHookRunner(
          createMockPluginRegistry([{ hookName: "inbound_claim", pluginId, handler: claim }]),
        );
        await expectModal(modal, { parent: "plugin" });
        await expectModal(wrappedGroup, { parent: "plugin", retry: true });
        for (const stage of ["capture", "thread", "unclaimed", "start", "retry"]) {
          const threadTs = stage === "thread" ? "1712345678.222222" : undefined;
          const before = starts.length;
          const dispatched = attempts.length;
          const shortcut = instance.run(() =>
            createSlackShortcut({
              runtime: api.runtime,
              cfg: config,
              stateDir,
              actionTs: `1700000002.${String(dispatched).padStart(6, "0")}`,
              senderId: "U5",
              initialName: "Ada",
              threadTs,
            }),
          );
          let bindingId: string | undefined;
          const bind = async (ownerId: string) => {
            const binding = await bindings.bind({
              targetKind: "session",
              targetSessionKey: "agent:main:plugin:room",
              placement: "current",
              conversation: {
                channel,
                accountId,
                conversationId: threadTs ?? "C1",
                parentConversationId: threadTs ? "C1" : undefined,
              },
              metadata: { pluginBindingOwner: "plugin", pluginId: ownerId, pluginRoot: stateDir },
            });
            bindingId = binding.bindingId;
          };
          try {
            enqueue.mockClear();
            if (stage === "start" || stage === "retry") {
              beforeShortcutStart = async () => {
                if (stage === "retry" && attempts.length === dispatched + 1) {
                  setRuntimeConfigSnapshot({
                    ...config,
                    tools: {
                      ...config.tools,
                      toolsBySender: {
                        ...config.tools?.toolsBySender,
                        "id:U5": { deny: ["edit"] },
                      },
                    },
                  });
                  return;
                }
                await bind(pluginId);
              };
            } else {
              await bind(stage === "unclaimed" ? "other-plugin" : pluginId);
            }
            await instance.run(shortcut.receive);
            const receipt = enqueue.mock.results[0];
            if (stage === "capture" || stage === "thread") {
              expect(enqueue, stage).not.toHaveBeenCalled();
              expect(attempts, stage).toHaveLength(dispatched);
            } else {
              expect(enqueue, stage).toHaveBeenCalledOnce();
              if (receipt?.type !== "return") {
                throw new Error("Missing ownership check receipt");
              }
              if (stage === "unclaimed") {
                await expectCompleted(receipt.value, stage);
              } else {
                const error = expect.stringContaining("plugin handles this conversation");
                await expect(receipt.value.accepted, stage).resolves.toMatchObject({
                  ok: false,
                  error,
                });
                await expect(receipt.value.settled, stage).resolves.toMatchObject({
                  ...stopped,
                  error,
                });
                expect.soft(attempts.length - dispatched, stage).toBe(stage === "retry" ? 2 : 1);
              }
            }
            expect.soft(starts.length - before, stage).toBe(stage === "unclaimed" ? 1 : 0);
          } finally {
            beforeShortcutStart = undefined;
            if (bindingId) {
              await bindings.unbind({ bindingId, reason: "test cleanup" });
            }
            setRuntimeConfigSnapshot(config);
            await shortcut.close();
          }
        }
        expect(claim).not.toHaveBeenCalled();
      } finally {
        if (previousHooks) {
          initializeGlobalHookRunner(previousHooks);
        } else {
          resetGlobalHookRunner();
        }
      }
      const beforeRecovery = starts.length;
      const retired = { ...stopped, error: expect.stringContaining("interaction access ended") };
      const pairing = { channel, accountId, entry: "U9", env };
      await expect(addChannelAllowFromStoreEntry(pairing)).resolves.toMatchObject({
        changed: true,
      });
      const scenarios: (ShortcutProfile & {
        retire?: "stop" | "replace" | "reassign" | "bind";
        refuse?: boolean;
      })[] = [
        { senderId: "U12345678", initialName: "Ada" },
        { senderId: "U87654321", initialName: "Ada" },
        { senderId: "U22222222", profileFailure: "nameless" },
        { senderId: "U33333333", initialName: "Ada" },
        { senderId: "U5" },
        { senderId: "U5", initialName: "Grace" },
        { senderId: "U5", initialName: "Grace", retire: "stop" },
        { senderId: "U5", initialName: "Grace", retire: "replace" },
        { senderId: "U5", initialName: "Ada", retire: "reassign" },
        { senderId: "U5", initialName: "Ada", retire: "bind" },
        { senderId: "U1", initialName: "Ada", profileFailure: "deactivated", refuse: true },
        { senderId: "U1", initialName: "Ada", profileFailure: "ongoing" },
        { senderId: "U5", initialName: "Ada", profileFailure: "once" },
        { senderId: "U5", initialName: "Ada", profileFailure: "ongoing", refuse: true },
        { senderId: "U6", profileFailure: "ongoing", refuse: true },
        { senderId: "U7", profileFailure: "nameless" },
        { senderId: "U9", global: true, initialName: "Ada" },
        { senderId: "U9", global: true, initialName: "Ada", refuse: true },
        { senderId: "U1", initialName: "Cedar" },
        { senderId: "U1", initialName: "Cedar", profileFailure: "ongoing", refuse: true },
      ];
      for (const { retire, refuse, ...profile } of scenarios) {
        const shortcut = instance.run(() =>
          createSlackShortcut({
            runtime: api.runtime,
            cfg: config,
            stateDir,
            actionTs: `1700000000.${String(attempts.length).padStart(6, "0")}`,
            ...profile,
          }),
        );
        try {
          enqueue.mockClear();
          const before = attempts.length;
          if (profile.global) {
            beforeShortcutStart = async () => {
              await expect(
                readChannelAllowFromStore(channel, process.env, accountId),
              ).resolves.toHaveLength(1);
              if (refuse) {
                const revoked = await removeChannelAllowFromStoreEntry(pairing);
                expect(revoked).toMatchObject({ changed: true, allowFrom: [] });
              }
            };
          } else if (retire === "reassign" || retire === "bind") {
            const reassigned: OpenClawConfig = {
              ...config,
              agents: {
                ...config.agents,
                ownership: "explicit",
                entries: { ...config.agents?.entries, reception: {} },
              },
              bindings: [
                {
                  type: retire === "bind" ? "acp" : "route",
                  agentId: "reception",
                  match: { channel, accountId, peer: { kind: "channel", id: "C1" } },
                },
                { agentId: "main", match: { channel, accountId } },
              ],
            };
            beforeShortcutStart = async () => setRuntimeConfigSnapshot(reassigned);
          } else if (retire) {
            beforeShortcutStart = shortcut[retire];
          }
          await instance.run(shortcut.receive);
          expect(enqueue).toHaveBeenCalledOnce();
          const receipt = enqueue.mock.results[0];
          if (receipt?.type !== "return") {
            throw new Error("Missing Slack shortcut receipt");
          }
          if (retire || refuse) {
            const outcome = await receipt.value.settled;
            expect
              .soft(outcome, `${profile.senderId} ${retire ?? profile.profileFailure ?? "revoked"}`)
              .toMatchObject(
                retire || profile.global || profile.profileFailure === "deactivated"
                  ? retired
                  : stopped,
              );
          } else {
            await expectCompleted(
              receipt.value,
              `${profile.senderId} ${profile.profileFailure ?? profile.initialName ?? "recovered"}`,
            );
            if (profile.senderId === "U1") {
              expect
                .soft(attempts.length - before, "dispatch only with the refreshed profile")
                .toBe(1);
            }
          }
        } finally {
          beforeShortcutStart = undefined;
          if (retire === "reassign" || retire === "bind") {
            setRuntimeConfigSnapshot(config);
          }
          await shortcut.close();
        }
      }
      const beforeRename = attempts.length;
      const byId = await capture(main, "U1");
      profiles.set("U1", "Grace");
      await expectCompleted(byId(), "ID policy after rename");
      expect.soft(attempts.length - beforeRename).toBe(1);
      expect.soft(starts.slice(beforeRecovery)).toMatchObject([
        {
          sender: "U12345678",
          senderPolicy: ["exec"],
          roomPolicy: ["edit", "write"],
          tools: ["read", "web_search"],
        },
        {
          sender: "U87654321",
          senderPolicy: ["process"],
          roomPolicy: ["edit"],
          tools: ["read", "write", "web_search"],
        },
        { sender: "U22222222", roomPolicy: [], tools: ["read", "write", "edit", "web_search"] },
        { sender: "U33333333", roomPolicy: ["web_search", "write"], tools: ["read", "edit"] },
        { sender: "U5", roomPolicy: ["web_search"] },
        { sender: "U5", roomPolicy: ["web_search"] },
        {
          sender: "U1",
          name: undefined,
          requester: undefined,
          sessionName: undefined,
          tools: ["write", "web_search"],
        },
        { sender: "U5", name: "Ada", tools: ["read", "write", "edit"] },
        { sender: "U7", name: undefined, tools: ["read", "edit", "web_search"] },
        { sender: "U9", roomPolicy: undefined },
        { sender: "U1", name: "Ada", requester: "Ada", elevated: false },
        {
          sender: "U1",
          name: "Grace",
          requester: "Grace",
          requesterAccount: accountId,
          sessionName: "Grace",
          tools: ["write", "web_search"],
        },
      ]);
      const missing = await capture(main, "U4");
      profiles.delete("U4");
      await expect(missing().settled).resolves.toMatchObject(stopped);

      config = {
        ...config,
        tools: {
          ...config.tools,
          toolsBySender: { ...config.tools?.toolsBySender, "name:Cedar": { deny: ["read"] } },
        },
      };
      setRuntimeConfigSnapshot(config);
      const idOnly = await capture(main, "U1");
      profiles.delete("U1");
      await expectCompleted(idOnly(), "ID rules mask a hypothetical name during a profile outage");
      expect(starts.at(-1)).toMatchObject({
        sender: "U1",
        name: undefined,
        elevated: false,
        tools: ["write", "web_search"],
      });

      profiles.set("U1", "Cedar");
      const elevated = await capture(main, "U1");
      await expectCompleted(elevated(), "global and agent name rules match");
      expect(starts.at(-1)).toMatchObject({ sender: "U1", name: "Cedar", elevated: true });
      const narrowed = await capture(main, "U1");
      profiles.set("U1", "Willow");
      await expectCompleted(narrowed(), "only the global name rule matches after refresh");
      expect(starts.at(-1)).toMatchObject({ sender: "U1", name: "Willow", elevated: false });

      config = {
        ...config,
        gateway: {
          roles: {
            default: "member",
            definitions: {
              member: {
                scopes: ["operator.read", "operator.write"],
                agents: "*",
                sessions: { others: "view" },
              },
              blocked: { scopes: [], agents: "*", sessions: { others: "none" } },
            },
          },
        },
      };
      await publishOwners(["slack:U2"]);
      const blockedSender = "U77777777";
      const blockedProfile = ensureProfileForEmail("pending@example.test");
      setUserProfileRole(blockedProfile.id, "blocked");
      const pendingButton = await capture(unopened, blockedSender);
      await changeCanonicalUserChannelIdentity("link", blockedProfile.id, {
        channelId: channel,
        accountId,
        senderId: blockedSender,
      });
      const beforeDispatch = boundary.mock.calls.length;
      const refused = pendingButton();
      await expect(refused.accepted).resolves.toMatchObject({ ok: false });
      await expect(refused.settled).resolves.toMatchObject(stopped);
      expect
        .soft(boundary, "refuse before session initialization or adoption")
        .toHaveBeenCalledTimes(beforeDispatch);
      expect(readSessionEntryRow(database, unopened)).toBeUndefined();
      await publishOwners(["slack:U2", "slack:U77777777"]);
      const unchangedOwner = await capture(main, blockedSender);
      const ownerReceipt = unchangedOwner();
      await expect
        .soft(ownerReceipt.settled, "unchanged configured owner with denied role")
        .resolves.toMatchObject({ status: "completed", executionStarted: true });
      expect.soft(starts.at(-1)).toMatchObject({ sender: blockedSender, owner: true });
      const removedOwner = await capture(main, blockedSender);
      await publishOwners(["slack:U2"]);
      await expect(removedOwner().settled).resolves.toMatchObject(stopped);
      await expect(capture(main, blockedSender)).rejects.toThrow("verified channel interaction");
      for (const [senderId, role, retry] of [
        ["U11111111", "blocked", false],
        ["U44444444", "member", false],
        ["U55555555", "blocked", true],
      ] as const) {
        const profile = ensureProfileForEmail(`${senderId}@example.test`);
        setUserProfileRole(profile.id, role);
        const before = starts.length;
        const firstAttempt = attempts.length;
        const identity = { channelId: channel, accountId, senderId };
        beforeShortcutStart = async () => {
          if (retry && attempts.length === firstAttempt + 1) {
            profiles.set(senderId, "Grace");
            return;
          }
          await changeCanonicalUserChannelIdentity("link", profile.id, identity);
        };
        try {
          if (retry) {
            profiles.set(senderId, "Ada");
            const queued = await capture(main, senderId);
            await expect
              .soft(queued().settled, "linked during retry")
              .resolves.toMatchObject(stopped);
            expect(attempts).toHaveLength(firstAttempt + 2);
          } else {
            const shortcut = instance.run(() =>
              createSlackShortcut({
                runtime: api.runtime,
                cfg: config,
                stateDir,
                actionTs: `1700000001.${String(firstAttempt).padStart(6, "0")}`,
                senderId,
                initialName: "Ada",
              }),
            );
            try {
              enqueue.mockClear();
              await instance.run(shortcut.receive);
              expect(enqueue).toHaveBeenCalledOnce();
              const receipt = enqueue.mock.results[0];
              if (receipt?.type !== "return") {
                throw new Error("Missing queued shortcut receipt");
              }
              await expect.soft(receipt.value.settled, role).resolves.toMatchObject(stopped);
            } finally {
              await shortcut.close();
            }
          }
          expect.soft(starts, senderId).toHaveLength(before);
        } finally {
          beforeShortcutStart = undefined;
        }
        if (role === "member") {
          const linked = await capture(main, senderId);
          await expectCompleted(linked(), "unchanged linked sender");
        } else {
          await expect(capture(main, senderId)).rejects.toThrow("verified channel interaction");
        }
      }

      const changedGrant = await capture(main, "U44444444");
      config = {
        ...config,
        gateway: {
          roles: {
            default: "member",
            definitions: {
              member: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
            },
          },
        },
      };
      await publishOwners(["slack:U2"]);
      await expect(changedGrant().settled).resolves.toMatchObject(stopped);

      const policy = { sourceAgent: "main", allow: ["fixture/*"], deny: ["restricted"] };
      const setAlias = async (model: string) => {
        config = {
          ...config,
          agents: {
            entries: {
              main: { model: "fixture/primary", models: { [model]: { alias: "restricted" } } },
            },
          },
          gateway: {
            roles: {
              default: "member",
              definitions: {
                member: {
                  scopes: ["operator.read", "operator.write"],
                  agents: "*",
                  sessions: { others: "view" },
                  modelPolicy: policy,
                },
              },
            },
          },
        };
        await publishOwners(["slack:U2"]);
        return prepareOperatorModelPolicy({ cfg: config, policy, manifestPlugins: [] });
      };
      const firstPolicy = await setAlias("fixture/one");
      const aliasChange = await capture(main, "U44444444");
      const secondPolicy = await setAlias("fixture/two");
      expect(firstPolicy?.models).toEqual(secondPolicy?.models);
      expect(firstPolicy?.allows({ provider: "fixture", model: "one" })).toBe(false);
      expect(secondPolicy?.allows({ provider: "fixture", model: "one" })).toBe(true);
      await expect
        .soft(aliasChange().settled, "changed alias membership")
        .resolves.toMatchObject(stopped);
      const sameAlias = await capture(main, "U44444444");
      await expectCompleted(sameAlias(), "unchanged model membership");

      const promoted = await capture(main, "U3");
      const formerOwner = await capture(peer, "U2");
      await publishOwners(["slack:U3"]);
      await expect(promoted().settled).resolves.toMatchObject(stopped);
      await expect(formerOwner().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("owner access ended"),
      });
      const revoked = await capture(main, "U1");
      const beforeRevocation = boundary.mock.calls.length;
      allowed = false;
      await expect(revoked().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("interaction access ended"),
      });
      expect
        .soft(boundary, "Slack access ended before dispatch")
        .toHaveBeenCalledTimes(beforeRevocation);
      const stale = await capture(main, "U1");
      host.retire();
      await expect(stale().settled).resolves.toMatchObject({
        ...stopped,
        error: expect.stringContaining("requester is no longer current"),
      });
    }),
  );
});

it.each([
  { place: "a channel", groupParentId: undefined, threadId: undefined },
  { place: "a thread", groupParentId: "246", threadId: "357" },
])("keeps the displayed and the rule's channel name apart in $place", (row) => {
  const ctx = buildSessionEventContext({
    cfg: {},
    agentId: "main",
    sessionKey: "agent:main:discord:channel:246",
    text: "Someone came online.",
    options: {
      source: "plugin",
      groupSpace: "145",
      groupParentId: row.groupParentId,
      groupChannel: "#caf",
      groupPolicyChannel: "café",
    },
    occurrenceId: "wake",
    deliveryContext: { channel: "discord", to: "channel:246", threadId: row.threadId },
    target: { sessionId: "existing", generation: "current" },
    assertCurrent() {},
  });
  expect(ctx.GroupChannel).toBe("#caf");
  const saved = { provider: "discord", threadId: row.threadId, policyChannel: "caf" };
  expect(mergeSessionOrigin(saved, deriveSessionOrigin(ctx))?.policyChannel).toBe("café");
  const turn = resolveInboundReplyToolAuthorityOverlay({
    ctx,
    senderIsOwner: false,
    disableTools: false,
  });
  expect(turn).toMatchObject({ groupChannel: "café", groupParentId: row.groupParentId });
});
