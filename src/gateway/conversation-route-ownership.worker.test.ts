import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, expect, it, vi, onTestFinished } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import type { ChannelMessagingAdapter } from "../channels/plugins/types.core.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { beginConversationDeliveryOperation } from "../config/sessions/conversation-delivery-store.js";
import { conversationIdentityFromMsgContext } from "../config/sessions/conversation-identity-inbound.js";
import {
  readConversation,
  registerConversationAddresses,
  withConversationAuthority,
} from "../config/sessions/conversation-registry.js";
import { resolveConversationRouteFingerprint } from "../config/sessions/conversation-route-fingerprint.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { createChannelHandler } from "../infra/outbound/deliver-channel.js";
import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
import type { SqliteWorkerOperations } from "../infra/sqlite-worker-contract.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import * as workerStore from "../infra/sqlite-worker-store.js";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { setActivePluginRegistry, resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { buildConversationRef } from "../routing/conversation-ref.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { runGatewayConversationList } from "./conversation-list.js";
import {
  prepareConversationDeliveryRouteAuthorization,
  prepareConversationRouteEligibilitiesForAgent,
  resolveConversationRouteEligibilitiesForAgent,
  withAuthorizedConversationDelivery,
  withAuthorizedQueuedConversationDelivery,
} from "./conversation-route-ownership.js";

let state: OpenClawTestState;
let storePath: string;
const config: OpenClawConfig = {
  agents: { entries: { main: {} } },
  bindings: [{ type: "route", agentId: "main", match: { channel: "reef" } }],
};

beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  storePath = state.statePath("conversation-authority.sqlite");
  openOpenClawAgentDatabase({ agentId: "main", path: storePath });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
});
afterAll(async () => state.cleanup());

function installReefPlugin(plugin: ChannelPlugin) {
  setActivePluginRegistry(createTestRegistry([{ pluginId: "reef", source: "test", plugin }]));
}

function seedConversation(peerId: string) {
  const scope = { agentId: "main", databaseAgentId: "main", storePath };
  const sessionKey = `agent:main:reef:channel:${peerId}`;
  replaceSessionEntrySync(
    { ...scope, sessionKey },
    {
      sessionId: `session-${peerId}`,
      updatedAt: 100,
      chatType: "channel",
      delivery: {
        kind: "external",
        route: {
          channel: "reef",
          accountId: "default",
          target: { to: `reef:${peerId}`, chatType: "channel" },
        },
        context: { channel: "reef", accountId: "default", to: `reef:${peerId}` },
        origin: { provider: "reef", accountId: "default", nativeChannelId: "native-original" },
      },
    },
  );
  const conversationRef = buildConversationRef({
    channel: "reef",
    accountId: "default",
    kind: "channel",
    peerId,
  });
  return { scope, sessionKey, conversationRef };
}

async function installTelegramManager(cfg: OpenClawConfig) {
  const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
    pluginId: "telegram",
    artifactBasename: "channel-plugin-api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
  );
  const runtime = await loadBundledPluginFacade<{
    setTelegramPluginStateRuntimeForTests(): void;
    clearTelegramRuntimeForTest(): void;
  }>({ pluginId: "telegram", artifactBasename: "test-api.ts" });
  onTestFinished(() => {
    runtime.clearTelegramRuntimeForTest();
    // The suite owns the database. Closing it here invalidates the agent worker used by later deliveries.
    resetPluginStateStoreForTests({ closeDatabase: false });
  });
  runtime.setTelegramPluginStateRuntimeForTests();
  const manager = await telegramPlugin.conversationBindings?.createManager?.({
    cfg,
    accountId: "default",
  });
  if (!manager) {
    throw new Error("Telegram did not register a conversation binding manager");
  }
  onTestFinished(() => manager.stop());
}

it("keeps a saved private reply with its owner when a Telegram topic shares the ID", async () => {
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, invoices: {} } },
    channels: { telegram: { botToken: "123456:topic-fixture" } },
    bindings: [
      { agentId: "main", match: { channel: "telegram", peer: { kind: "direct", id: "456" } } },
      {
        agentId: "invoices",
        match: { channel: "telegram", peer: { kind: "direct", id: "456:topic:77" } },
      },
    ],
  };
  await installTelegramManager(cfg);
  const scope = { storePath, agentId: "main" };
  const rows = ["456", "456:topic:77"].map((peerId) => {
    const identity = conversationIdentityFromMsgContext({
      ctx: {
        Body: "hello",
        From: "telegram:456",
        To: "telegram:456",
        ChatType: "direct",
        Provider: "telegram",
        AccountId: "default",
        OriginatingChannel: "telegram",
        OriginatingTo: `telegram:${peerId}`,
        ConversationRoutePeerId: peerId,
        // Only the native topic belongs to the bot, even when a private reply has the same ID.
        ConversationRouteThreadOwnerId: peerId === "456:topic:77" ? "123456" : undefined,
        MessageThreadId: 77,
      },
    });
    if (!identity) {
      throw new Error("Missing Telegram conversation identity");
    }
    return identity;
  });
  await registerConversationAddresses(scope, rows);
  const conversations = await Promise.all(
    rows.map(async ({ conversationRef, peerId }) => {
      const row = await readConversation(scope, conversationRef);
      if (!row) {
        throw new Error("Missing Telegram conversation");
      }
      expect(row).toMatchObject({ peerId, target: "telegram:456", threadId: "77" });
      return row;
    }),
  );
  expect(conversations.map((row) => row.threadOwnerId)).toEqual([undefined, "123456"]);
  const owners = (agentId: string) =>
    resolveConversationRouteEligibilitiesForAgent({ config: cfg, agentId, conversations });
  expect(await owners("main")).toEqual(["eligible", "denied"]);
  expect(await owners("invoices")).toEqual(["denied", "eligible"]);
});

it("keeps owned Telegram topics eligible beside an unassigned sibling", async () => {
  const topics = { "7": { agentId: "invoices" }, "8": {}, "9": { agentId: "main" } };
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, invoices: {} } },
    channels: {
      telegram: { botToken: "123456:topic-fixture", groups: { "-1001": { topics } } },
    },
  };
  await installTelegramManager(cfg);
  const eligibility = await resolveConversationRouteEligibilitiesForAgent({
    config: cfg,
    agentId: "invoices",
    conversations: ["8", "7", "9"].map((threadId) => ({
      accountId: "default",
      channel: "telegram",
      kind: "group" as const,
      peerId: "-1001",
      target: `-1001:topic:${threadId}`,
      threadId,
    })),
  });
  expect(eligibility).toEqual(["denied", "eligible", "denied"]);
});

it("expires plugin binding inspection when async route preparation settles", async () => {
  const conversation = {
    channel: "reef",
    accountId: "default",
    conversationId: "preparation-lifetime",
  };
  const targetSessionKey = "agent:main:reef:channel:prepared";
  let retainedInspector:
    | Parameters<NonNullable<ChannelMessagingAdapter["prepareConversationRouteOwnersAsync"]>>[1]
    | undefined;
  const messaging: ChannelMessagingAdapter = {
    async prepareConversationRouteOwnersAsync(inputs, inspectBindings) {
      retainedInspector = inspectBindings;
      const inspect = await inspectBindings(
        inputs.map((input) => ({
          channel: "reef",
          accountId: input.accountId,
          conversationId: input.conversation.peerId,
        })),
      );
      const inspections = inspect();
      expect(inspections).toMatchObject([{ status: "available", binding: { targetSessionKey } }]);
      return inspections.map(() => () => ({ kind: "agent", agentId: "main" }));
    },
  };
  installReefPlugin({
    ...createChannelTestPluginBase({ id: "reef" }),
    conversationBindings: { supportsCurrentConversationBinding: true },
    messaging,
  });
  await getSessionBindingService().bind({
    conversation,
    targetSessionKey,
    targetKind: "session",
  });
  expect(
    await resolveConversationRouteEligibilitiesForAgent({
      config,
      agentId: "main",
      conversations: [
        {
          ...conversation,
          kind: "channel",
          peerId: conversation.conversationId,
          target: `reef:${conversation.conversationId}`,
        },
      ],
    }),
  ).toEqual(["eligible"]);
  expect(() => retainedInspector?.([conversation])).toThrow(
    "Conversation route preparation is no longer active",
  );
});

it.each(["final", "queued"] as const)(
  "%s authority initiates current platform effects under its worker grant and joins accepted sends",
  async (phase) => {
    const { scope, sessionKey, conversationRef } = seedConversation(phase);
    const conversation = await readConversation(scope, conversationRef);
    expect(conversation).toMatchObject({ sessionKey, nativeChannelId: "native-original" });
    const routeFingerprint = resolveConversationRouteFingerprint(conversation!);
    const operationId = `operation-${phase}`;
    await beginConversationDeliveryOperation(scope, {
      operationId,
      conversationRef,
      operationKind: "send",
      message: "synthetic authority test",
    });
    const attempt = <T>(initiate: () => Promise<T>) =>
      phase === "final"
        ? withAuthorizedConversationDelivery(
            {
              config,
              agentId: scope.agentId,
              scope,
              conversationRef,
              expectedRouteFingerprint: routeFingerprint,
            },
            initiate,
          )
        : withAuthorizedQueuedConversationDelivery(
            { readCurrentConfig: () => config, operationId, routeFingerprint },
            scope,
            initiate,
          );
    const sql = observeHostDataSql();
    try {
      await expect(attempt(async () => undefined)).resolves.toBeUndefined();
    } finally {
      sql.restore();
      expect(
        sql.queries.filter((query) =>
          /\b(?:conversations|conversation_deliveries|session_conversations)\b/i.test(query),
        ),
      ).toEqual([]);
    }
    const initialForeign = new (requireNodeSqlite().DatabaseSync)(storePath);
    try {
      initialForeign.exec("PRAGMA busy_timeout = 0");
      const changeRoute = initialForeign.prepare(
        "UPDATE conversations SET native_channel_id = ? WHERE conversation_id = ?",
      );
      const held = createDeferred();
      const releaseAdmission = createDeferred();
      const blocker = runOpenClawAgentWriteAdmission(
        { agentId: "main", path: storePath },
        async () => {
          held.resolve();
          await releaseAdmission.promise;
        },
      );
      await held.promise;
      const waiting = attempt(async () => undefined);
      const observed = waiting.catch((error: unknown) => error);
      try {
        changeRoute.run("native-foreign", conversationRef);
        releaseAdmission.resolve();
        await blocker;
        await expect(waiting).rejects.toThrow("Conversation is no longer available");
      } finally {
        releaseAdmission.resolve();
        await blocker;
        await observed;
      }
      changeRoute.run("native-original", conversationRef);
      await withConversationAuthority(
        scope,
        phase === "final" ? { conversationRef } : { operationId },
        (facts) => () => {
          expect(facts.conversation?.nativeChannelId).toBe("native-original");
          expect(() => changeRoute.run("native-racing", conversationRef)).toThrow(/locked|busy/i);
        },
      );
      expect((await readConversation(scope, conversationRef))?.nativeChannelId).toBe(
        "native-original",
      );
    } finally {
      initialForeign.close();
    }

    const effect = createDeferred<{ channel: string; messageId: string }>();
    const sendText = vi.fn(() => effect.promise);
    installReefPlugin(
      createOutboundTestPlugin({ id: "reef", outbound: { deliveryMode: "direct", sendText } }),
    );
    const prepareEntered = createDeferred();
    const releasePreparation = createDeferred();
    const handler = await createChannelHandler({
      cfg: config,
      channel: "reef",
      to: `reef:${phase}`,
      withDirectAdapterHandoff: attempt,
      onDirectAdapterHandoff: async () => {
        prepareEntered.resolve();
        await releasePreparation.promise;
      },
    });
    const foreign = new (requireNodeSqlite().DatabaseSync)(storePath);
    const changeRoute = foreign.prepare(
      "UPDATE conversations SET native_channel_id = ? WHERE conversation_id = ?",
    );
    const revoked = handler.sendText("revoked during preparation");
    const revokedOutcome = revoked.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(
        prepareEntered.promise,
        revoked,
        "Platform preparation was not reached",
      );
      changeRoute.run("native-revoked", conversationRef);
      releasePreparation.resolve();
      await expect(revoked).rejects.toThrow("Conversation is no longer available");
      expect(sendText).not.toHaveBeenCalled();
      changeRoute.run("native-original", conversationRef);

      const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
      let refusedGrants = 0;
      const refusal = vi
        .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
        .mockImplementation((admit, attachment) => {
          const admission = createAdmission((request, grant) => {
            if (
              request.stage === "commit" &&
              isRecord(request.facts) &&
              isRecord(request.facts.publication) &&
              request.facts.publication.kind === "conversation-authority"
            ) {
              refusedGrants++;
              const finishing = admission.finish();
              onTestFinished(() => finishing);
            }
            admit(request, grant);
          }, attachment);
          return admission;
        });
      sendText.mockResolvedValueOnce({ channel: "reef", messageId: `refused-${phase}` });
      try {
        await expect(handler.sendText("refused before dispatch")).rejects.toThrow();
        expect(refusedGrants).toBe(1);
        expect(sendText).not.toHaveBeenCalled();
      } finally {
        refusal.mockRestore();
        sendText.mockReset();
        sendText.mockImplementation(() => effect.promise);
      }

      const entered = createDeferred();
      const release = createDeferred();
      const run = workerStore.runSqliteWorkerStoreOperation;
      vi.spyOn(workerStore, "runSqliteWorkerStoreOperation").mockImplementation(
        <Operations extends SqliteWorkerOperations, T>(
          ...[store, operation, ...runOptions]: Parameters<typeof run<Operations, T>>
        ) =>
          run(
            store,
            (owner) =>
              operation({
                execute: async (command, options) => {
                  const result = await owner.execute(command, options);
                  if (command.type === "conversation.authority") {
                    entered.resolve();
                    await release.promise;
                  }
                  return result;
                },
              }),
            ...runOptions,
          ),
      );
      const pending = handler.sendText("admitted before revocation");
      let settled = false;
      const outcome = pending
        .finally(() => {
          settled = true;
        })
        .catch((error: unknown) => error);
      try {
        await awaitGateBeforeSettlement(entered.promise, pending, "Authority reply was not held");
        expect(sendText).toHaveBeenCalledOnce();
        changeRoute.run("native-revoked", conversationRef);
        release.resolve();
        await runOpenClawAgentWriteAdmission({ agentId: "main", path: storePath }, async () => {});
        expect(settled).toBe(false);
        effect.resolve({ channel: "reef", messageId: `sent-${phase}` });
        await expect(pending).resolves.toMatchObject({ messageId: `sent-${phase}` });
        expect(sendText).toHaveBeenCalledOnce();
        await expect(handler.sendText("after revocation")).rejects.toThrow(
          "Conversation is no longer available",
        );
        expect(sendText).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        effect.resolve({ channel: "reef", messageId: `sent-${phase}` });
        await outcome;
      }
    } finally {
      releasePreparation.resolve();
      await revokedOutcome;
      foreign.close();
    }
  },
);

it("allows owned delivery, rejects another agent's conversation, and fences a retained grant after reassignment", async () => {
  const cfg: OpenClawConfig = {
    ...config,
    agents: { entries: { main: {}, other: {} } },
  };
  const peerId = "retained-binding-authority";
  const { scope, sessionKey, conversationRef } = seedConversation(peerId);
  const bindingRef = { channel: "reef", accountId: "default", conversationId: peerId };
  const sendText = vi.fn().mockResolvedValue({ channel: "reef", messageId: "allowed" });
  installReefPlugin({
    ...createOutboundTestPlugin({ id: "reef", outbound: { deliveryMode: "direct", sendText } }),
    conversationBindings: { supportsCurrentConversationBinding: true },
  });
  const conversation = await readConversation(scope, conversationRef);
  expect(conversation).toMatchObject({ sessionKey, nativeChannelId: "native-original" });
  const authority = {
    config: cfg,
    readCurrentConfig: () => cfg,
    agentId: "main",
    conversationRef,
    expectedRouteFingerprint: resolveConversationRouteFingerprint(conversation!),
  };
  const foreignPeer = "foreign-binding-authority";
  const foreignSeed = seedConversation(foreignPeer);
  const foreignConversation = await readConversation(
    foreignSeed.scope,
    foreignSeed.conversationRef,
  );
  expect(foreignConversation).toMatchObject({ nativeChannelId: "native-original" });
  const bindings = getSessionBindingService();
  await bindings.bind({
    conversation: bindingRef,
    targetSessionKey: sessionKey,
    targetKind: "session",
  });
  await bindings.bind({
    conversation: { channel: "reef", accountId: "default", conversationId: foreignPeer },
    targetSessionKey: "agent:other:reef:channel:foreign",
    targetKind: "session",
  });
  const routeAuthority = await prepareConversationDeliveryRouteAuthorization({
    ...authority,
    conversation: conversation!,
  });
  const prepared = await prepareConversationRouteEligibilitiesForAgent({
    config: cfg,
    agentId: "main",
    conversations: [conversation!, foreignConversation!],
  });
  try {
    expect(prepared.read()).toEqual(["eligible", "denied"]);
    const handler = await createChannelHandler({
      cfg,
      channel: "reef",
      to: `reef:${peerId}`,
      withDirectAdapterHandoff: (initiate) =>
        withAuthorizedConversationDelivery({ ...authority, scope, routeAuthority }, initiate),
    });
    const missingRef = { ...bindingRef, conversationId: "missing-retained-binding-authority" };
    expect(await bindings.resolveByConversationAsync(missingRef)).toBeNull();
    await expect(handler.sendText("allowed after no-op settlement")).resolves.toMatchObject({
      messageId: "allowed",
    });
    expect(sendText).toHaveBeenCalledTimes(1);

    const foreignHandler = await createChannelHandler({
      cfg,
      channel: "reef",
      to: `reef:${foreignPeer}`,
      withDirectAdapterHandoff: (initiate) =>
        withAuthorizedConversationDelivery(
          {
            config: cfg,
            readCurrentConfig: () => cfg,
            agentId: "main",
            scope,
            conversationRef: foreignSeed.conversationRef,
            expectedRouteFingerprint: resolveConversationRouteFingerprint(foreignConversation!),
          },
          initiate,
        ),
    });
    await expect(foreignHandler.sendText("rejected for the other agent")).rejects.toThrow(
      "Conversation is no longer available to this agent",
    );
    expect(sendText).toHaveBeenCalledTimes(1);

    const replacement = await bindings.bind({
      conversation: bindingRef,
      targetSessionKey: "agent:other:reef:channel:replacement",
      targetKind: "session",
    });
    expect(replacement).toMatchObject({
      targetSessionKey: "agent:other:reef:channel:replacement",
    });
    expect(await readConversation(scope, conversationRef)).toEqual(conversation);
    expect(() => prepared.read()).toThrow("Conversation binding ownership changed");
    await expect(handler.sendText("rejected after runtime reassignment")).rejects.toThrow(
      "Conversation binding ownership changed",
    );
    expect(sendText).toHaveBeenCalledTimes(1);
  } finally {
    prepared.dispose();
    routeAuthority.dispose();
  }
});

it("lists a runtime-bound Telegram topic without assigning its sibling or a saved reply", async () => {
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, invoices: {} } },
    channels: { telegram: { botToken: "123456:topic-fixture" } },
  };
  cfg.session = { store: state.statePath("topics", "{agentId}", "sessions.json") };
  await installTelegramManager(cfg);
  const scope = { channel: "telegram", accountId: "default" };
  const service = getSessionBindingService();
  const binding = await service.bind({
    conversation: { ...scope, conversationId: "456:topic:77" },
    targetSessionKey: "agent:invoices:acp:private-topic",
    targetKind: "session",
    placement: "current",
  });
  const conversations = ["456:topic:78", "456:topic:77", "456"].map((peerId) => ({
    channel: scope.channel,
    accountId: scope.accountId,
    kind: "direct" as const,
    peerId,
    target: "telegram:456",
    threadId: peerId.endsWith(":78") ? "78" : "77",
  }));
  const owners = (agentId: string) =>
    resolveConversationRouteEligibilitiesForAgent({ config: cfg, agentId, conversations });
  const list = (agentId: string) =>
    runGatewayConversationList({
      config: cfg,
      agentId,
      channel: scope.channel,
      threads: { accountId: scope.accountId, parent: "456" },
      limit: 10,
    });
  try {
    expect(await owners("invoices")).toEqual(["denied", "eligible", "denied"]);
    expect(await owners("main")).toEqual(["denied", "denied", "denied"]);
    expect((await list("invoices")).conversations).toMatchObject([
      { target: "456:topic:77", threadId: "77", thread: { source: "binding" } },
    ]);
    expect((await list("main")).conversations).toEqual([]);
  } finally {
    await service.unbind({ bindingId: binding.bindingId, scope, reason: "finished" });
  }
  expect(await owners("invoices")).toEqual(["denied", "denied", "denied"]);
  expect((await list("invoices")).conversations).toEqual([]);
});
