import assert from "node:assert/strict";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import * as protocol from "../../../packages/gateway-protocol/src/index.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import * as historyBudget from "../chat-history-budget.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { serializeGatewayFrame, SerializedJsonArray } from "../serialized-json.js";
import { createSessionMessageSubscriberRegistry } from "../server-chat-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { seedHistoryTranscript } from "./chat-history-fixture.test-support.js";
import { requestHistory } from "./chat-history-fixtures.test-support.js";
import * as historyPages from "./chat-history-pages.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { captureRpcTargetForTest } from "./rpc-source-fixtures.test-support.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import { prepareSubscriptionFixture } from "./sessions.messages-subscribe-wait.test-support.js";
import type { RespondFn } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

it.each(["ready", "busy", "failed"] as const)(
  "admits the observer before initial history and retains its receipt when history is %s",
  async (outcome) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const client = {
        ...sharingPolicyClient({ scopes: ["operator.admin"] }),
        connId: "history-reader",
      };
      const subscribers = createSessionMessageSubscriberRegistry();
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:subscription-history",
        sessionId: "subscription-history",
      };
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: Date.now(),
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: "history-owner" },
      });
      await seedHistoryTranscript(scope, [["answer", { role: "assistant", content: "Ready" }]]);
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        subscribeSessionMessageEvents: subscribers.subscribe,
        unsubscribeSessionMessageEvents: subscribers.unsubscribe,
        readChatStartupProjection: async () => ({
          commandsRevision: "current",
          metadata: {
            commands: [{ name: "fixture" }],
            swarmEnabled: false,
            requiredWorkerInferenceProfileId: "coding",
          },
        }),
      });
      if (outcome === "ready") {
        const direct = await requestHistory(
          "chat.startup",
          { sessionKey: scope.sessionKey },
          context,
          client,
        );
        expect(direct.mock.calls[0]?.[0], JSON.stringify(direct.mock.calls)).toBe(true);
        expect(direct.mock.calls[0]?.[1]).toMatchObject({
          metadata: { commands: [{ name: "fixture" }], requiredWorkerInferenceProfileId: "coding" },
        });
        client.connect.caps = [GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL];
      }
      const readHistory = historyPages.readChatHistoryPage;
      let observedDuringRead = false;
      const read = vi.spyOn(historyPages, "readChatHistoryPage").mockImplementation((...args) => {
        observedDuringRead = subscribers.getLiveToolOutput(scope.sessionKey).has(client.connId);
        if (outcome !== "ready") {
          throw new WorkerTaskError(
            "synthetic history failure",
            outcome === "busy" ? "overloaded" : "failed",
          );
        }
        return readHistory(...args);
      });
      const respond = vi.fn<RespondFn>();
      const historyValidation = vi.spyOn(protocol, "validateChatHistoryParams");
      try {
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "subscribe-with-history",
            method: "sessions.messages.subscribe",
            params: {
              key: scope.sessionKey,
              subscriptionId: "foreground",
              includeLiveToolOutput: true,
              initialHistory: {
                limit: 80,
                maxBytes: 256 * 1024,
                toolResultMaxChars: 2_000,
                knownState: {},
              },
            },
          },
          client,
          context,
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionSubscriptionHandlers,
        });
        expect(read, JSON.stringify(respond.mock.calls)).toHaveBeenCalledOnce();
        expect(historyValidation).not.toHaveBeenCalled();
        expect(observedDuringRead).toBe(true);
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          true,
          {
            subscribed: true,
            key: scope.sessionKey,
            agentId: scope.agentId,
            initialHistory:
              outcome === "ready"
                ? {
                    ok: true,
                    payload: expect.objectContaining({
                      metadata: { swarmEnabled: false, requiredWorkerInferenceProfileId: "coding" },
                      stateRevision: expect.not.objectContaining({ commands: expect.anything() }),
                      messages: expect.arrayContaining([
                        expect.objectContaining({ role: "assistant", content: "Ready" }),
                      ]),
                    }),
                  }
                : {
                    ok: false,
                    error: expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
                  },
          },
          undefined,
        );
        expect(subscribers.get(scope.sessionKey)).toEqual(new Set([client.connId]));
        expect(subscribers.getLiveToolOutput(scope.sessionKey)).toEqual(new Set([client.connId]));
        subscribers.unsubscribe(client.connId, scope.sessionKey, "foreground");
        expect(subscribers.get(scope.sessionKey).size).toBe(0);
        expect(subscribers.getLiveToolOutput(scope.sessionKey).size).toBe(0);
      } finally {
        read.mockRestore();
        await disposeSessionReadContexts();
      }
    });
  },
);

it.each([
  { compact: false, tail: false, commands: undefined },
  { compact: true, tail: false, commands: undefined },
  { compact: true, tail: true, commands: "current" },
  { compact: true, tail: true, commands: "stale" },
])(
  "retains approval replay with compact delta=$compact, subscription tail=$tail and commands=$commands",
  async ({ compact, tail, commands }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { cfg, client, subscribers, runtime } = await prepareSubscriptionFixture(
        state,
        `compact-history-${compact}`,
        "operator.read",
      );
      cfg.agents = { entries: { main: {} } };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      client.connect.caps = compact ? [GATEWAY_CLIENT_CAPS.CHAT_HISTORY_COMPACT_DELTA] : [];
      if (tail) {
        client.connect.caps.push(GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL);
      }
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:compact-subscription",
        sessionId: "compact-subscription",
      };
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: "history-owner" },
      });
      await seedHistoryTranscript(scope, [["first", { role: "user", content: "First" }]]);
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        subscribeSessionMessageEvents: subscribers.subscribe,
        listSessionPendingApprovals: runtime.replay,
        readChatStartupProjection: async () => ({
          commandsRevision: "current",
          metadata: { swarmEnabled: false, commands: [] },
        }),
      });
      prepareGatewayRecipientProfile(client);
      try {
        const initial = await requestHistory(
          "chat.history",
          { sessionKey: scope.sessionKey },
          context,
          client,
        );
        const cursor = asOptionalRecord(initial.mock.calls[0]?.[1])?.deltaCursor;
        assert(typeof cursor === "string");
        await appendTranscriptMessage(scope, {
          eventId: "second",
          message: { role: "assistant", content: "Second" },
        });
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "compact-subscription",
            method: "sessions.messages.subscribe",
            params: {
              key: scope.sessionKey,
              subscriptionId: "foreground",
              includeApprovals: true,
              initialHistory: {
                cursor,
                limit: 80,
                maxBytes: tail ? 6_144 : 256 * 1024,
                ...(tail ? { knownState: { commands } } : {}),
              },
            },
          },
          client,
          context,
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionSubscriptionHandlers,
        });
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          true,
          expect.objectContaining({
            approvalReplay: expect.objectContaining({ sessionKey: scope.sessionKey }),
            initialHistory: expect.objectContaining({
              ok: true,
              payload: expect.objectContaining({
                kind: "delta",
                messages: [expect.objectContaining({ messageId: "second" })],
              }),
            }),
          }),
          undefined,
        );
        const response = asOptionalRecord(respond.mock.calls[0]?.[1]);
        const history = asOptionalRecord(asOptionalRecord(response?.initialHistory)?.payload);
        if (tail) {
          expect(history?.metadata).toEqual({ swarmEnabled: false });
          expect(asOptionalRecord(history?.stateRevision)?.commands).toBe(
            commands === "current" ? commands : undefined,
          );
        } else {
          expect(history?.metadata).toMatchObject({ commands: [] });
        }
        const rows = history?.messages;
        assert(Array.isArray(rows));
        expect(asOptionalRecord(rows[0])?.session !== undefined).toBe(!compact);
        expect(subscribers.getApprovals(scope.sessionKey).has(client.connId)).toBe(true);
      } finally {
        subscribers.unsubscribeAll(client.connId);
        await disposeSessionReadContexts();
      }
    });
  },
);

it.each([
  { scope: "operator.read", savedBytes: 0 },
  { scope: "operator.sessions.read", savedBytes: 5_500 },
])(
  "keeps an unsaved tool-paused reply on a cold subscription for $scope",
  async ({ scope: readScope, savedBytes }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { cfg, client, subscribers } = await prepareSubscriptionFixture(
        state,
        "live-tail",
        readScope,
      );
      cfg.agents = { entries: { main: {} } };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      client.connect.scopes = [readScope];
      client.connect.caps = [GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL];
      const scope = { agentId: "main", sessionKey: "agent:main:live-tail", sessionId: "live-tail" };
      await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: "history-owner" },
      });
      const prompt = "P".repeat(savedBytes);
      await seedHistoryTranscript(
        scope,
        savedBytes ? [["question", { role: "user", content: prompt }]] : [],
      );
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        subscribeSessionMessageEvents: subscribers.subscribe,
        readChatStartupProjection: async () => ({
          commandsRevision: "current",
          metadata: { commands: [{ name: "fixture" }], swarmEnabled: false },
        }),
      });
      prepareGatewayRecipientProfile(client);
      const initial = await requestHistory(
        "chat.startup",
        { sessionKey: scope.sessionKey, maxBytes: 6144 },
        context,
        client,
      );
      expect(initial.mock.calls[0]?.[0], JSON.stringify(initial.mock.calls[0]?.[2])).toBe(true);
      const runId = "live-reply";
      const registration = registerChatAbortController({
        ...scope,
        target: captureRpcTargetForTest(scope),
        runId,
        timeoutMs: 60_000,
      });
      assert(registration.entry);
      const release = await claimRpcSourceForTest(registration.entry);
      try {
        const text = "Orchard notes. ".repeat(500);
        expect(Buffer.byteLength(text)).toBe(7_500);
        context.chatRunState.updateBuffer(runId, { itemId: "answer", text });
        context.chatRunState.recordProgressEvent(runId, {
          runId,
          seq: 1,
          ts: Date.now(),
          stream: "tool",
          data: {
            phase: "start",
            name: "Read",
            toolCallId: "read-notes",
            textLengthBeforeTool: text.length,
          },
        });
        const subscribe = async (maxBytes: number, cursor?: string) => {
          const respond = vi.fn<RespondFn>();
          await handleGatewayRequest({
            req: {
              type: "req",
              id: "live-tail",
              method: "sessions.messages.subscribe",
              params: {
                key: scope.sessionKey,
                subscriptionId: "foreground",
                initialHistory: { limit: 80, maxBytes, knownState: {}, cursor },
              },
            },
            client,
            context,
            respond,
            isWebchatConnect: () => false,
            extraHandlers: sessionSubscriptionHandlers,
            acceptsSerializedJson: true,
          });
          expect(respond).toHaveBeenCalledOnce();
          const [reply] = respond.mock.calls;
          assert(reply);
          const [ok, payload, error] = reply;
          expect(ok, JSON.stringify(error)).toBe(true);
          const wire = serializeGatewayFrame({
            type: "res",
            id: "live-tail",
            ok,
            payload,
            error,
          }).toString();
          const frame = asOptionalRecord(JSON.parse(wire));
          const initialHistory = asOptionalRecord(asOptionalRecord(frame?.payload)?.initialHistory);
          expect(initialHistory?.ok, JSON.stringify(initialHistory?.error)).toBe(true);
          const page = asOptionalRecord(initialHistory?.payload);
          assert(page);
          return page;
        };
        const ordinary = await requestHistory(
          "chat.startup",
          { sessionKey: scope.sessionKey, maxBytes: 256 * 1024 },
          context,
          client,
        );
        expect(ordinary.mock.calls[0]?.[0], JSON.stringify(ordinary.mock.calls[0]?.[2])).toBe(true);
        expect(
          asOptionalRecord(asOptionalRecord(ordinary.mock.calls[0]?.[1])?.inFlightRun)?.text,
        ).toBe(text);
        const page = await subscribe(6_144);
        const inline = readScope === "operator.sessions.read";
        expect(asOptionalRecord(page.metadata)?.commands).toEqual(
          inline ? [{ name: "fixture" }] : undefined,
        );
        expect(asOptionalRecord(page.stateRevision)?.commands).toBe(inline ? "current" : undefined);
        expect(page.messages).toEqual(
          savedBytes ? [expect.objectContaining({ role: "user", content: prompt })] : [],
        );
        expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(6_144);
        const snapshot = asOptionalRecord(page.inFlightRun);
        expect(snapshot).toMatchObject({
          runId,
          events: [
            expect.objectContaining({
              stream: "tool",
              data: expect.objectContaining({
                phase: "start",
                toolCallId: "read-notes",
                textLengthBeforeTool: text.length,
              }),
            }),
          ],
        });
        expect(snapshot).not.toHaveProperty("textFromMessage");
        if (savedBytes) {
          assert(typeof page.deltaCursor === "string");
          const warm = await subscribe(6_144, page.deltaCursor);
          expect(warm).toMatchObject({
            kind: "delta",
            messages: [],
            inFlightRun: { runId, text: "" },
          });
          for (const method of ["chat.history", "chat.startup"]) {
            const direct = await requestHistory(
              method,
              { sessionKey: scope.sessionKey, maxBytes: 6_144 },
              context,
              client,
            );
            expect(direct.mock.calls[0]?.[1]).toMatchObject({ inFlightRun: { runId, text: "" } });
          }
          const setText = (next: string) =>
            context.chatRunState.updateBuffer(runId, { itemId: "answer", text: next });
          const large = "L".repeat(260_000);
          setText(large);
          const independent = await subscribe(6_144);
          expect(asOptionalRecord(independent.inFlightRun)?.text).toBe(large);
          expect(independent.messages).toEqual(page.messages);
          setText("L".repeat(262_144));
          const bounded = await subscribe(6_144);
          expect(asOptionalRecord(bounded.inFlightRun)?.text).toBe("");
          setText(text);
          const ceiling = vi
            .spyOn(historyBudget, "getMaxChatHistoryMessagesBytes")
            .mockReturnValue(8_000);
          try {
            const limited = await subscribe(6_144);
            expect(limited.messages).toEqual(page.messages);
            expect(asOptionalRecord(limited.inFlightRun)?.text).toBe("");
            expect(
              Buffer.byteLength(JSON.stringify(limited.messages)) +
                Buffer.byteLength(JSON.stringify(limited.inFlightRun)),
            ).toBeLessThanOrEqual(8_000);
          } finally {
            ceiling.mockRestore();
          }
          client.connect.caps = [];
          expect((await subscribe(6_144)).inFlightRun).toMatchObject({ runId, text: "" });
        }
        expect(snapshot?.text).toHaveLength(7_500);
        expect(snapshot?.text).toBe(text);
      } finally {
        release();
        registration.cleanup();
        context.chatRunState.clearRun(runId);
        subscribers.unsubscribeAll(client.connId);
        await disposeSessionReadContexts();
      }
    });
  },
);

it("keeps session command completions when a subscriber cannot load the catalog", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { cfg, client, subscribers } = await prepareSubscriptionFixture(
      state,
      "session-commands",
    );
    cfg.agents = { entries: { main: {} } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    client.connect.scopes = ["operator.sessions.read"];
    client.connect.caps = [
      GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL,
      GATEWAY_CLIENT_CAPS.CHAT_CURSOR_COMMANDS_ON_DEMAND,
    ];
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:scoped-history",
      sessionId: "scoped-history",
    };
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "history-owner" },
    });
    await seedHistoryTranscript(scope, [["answer", { role: "assistant", content: "Ready" }]]);
    const context = await createHistoryReadContext({
      getRuntimeConfig: () => cfg,
      subscribeSessionMessageEvents: subscribers.subscribe,
      readChatStartupProjection: async () => ({
        commandsRevision: "current",
        metadata: {
          commands: [{ name: "fixture" }],
          swarmEnabled: false,
          requiredWorkerInferenceProfileId: "coding",
        },
      }),
    });
    prepareGatewayRecipientProfile(client);
    const subscribe = async (cursor?: string, commands?: string) => {
      const respond = vi.fn<RespondFn>();
      await handleGatewayRequest({
        req: {
          type: "req",
          id: "session-commands",
          method: "sessions.messages.subscribe",
          params: {
            key: scope.sessionKey,
            subscriptionId: "foreground",
            initialHistory: { cursor, knownState: commands ? { commands } : {} },
          },
        },
        client,
        context,
        respond,
        isWebchatConnect: () => false,
        extraHandlers: sessionSubscriptionHandlers,
      });
      const [reply] = respond.mock.calls;
      assert(reply);
      const [ok, response, error] = reply;
      expect(ok, JSON.stringify(error)).toBe(true);
      const history = asOptionalRecord(asOptionalRecord(response)?.initialHistory);
      expect(history?.ok).toBe(true);
      return asOptionalRecord(history?.payload);
    };
    try {
      const first = await subscribe();
      const cursor = first?.deltaCursor;
      assert(typeof cursor === "string");
      const delta = await subscribe(cursor);
      expect(delta?.kind).toBe("delta");
      for (const page of [first, delta, await subscribe(cursor, "stale")]) {
        expect(page, page?.kind === "delta" ? "cursor" : "opening").toMatchObject({
          metadata: {
            commands: [{ name: "fixture" }],
            swarmEnabled: false,
            requiredWorkerInferenceProfileId: "coding",
          },
          stateRevision: { commands: "current" },
        });
      }
      const cached = await subscribe(cursor, "current");
      expect(cached?.stateRevision).toMatchObject({ commands: "current" });
      expect(asOptionalRecord(cached?.metadata)?.commands).toBeUndefined();
    } finally {
      subscribers.unsubscribeAll(client.connId);
      await disposeSessionReadContexts();
    }
  });
});

it.each(["unchanged", "sharing", "replay"] as const)(
  "retains approval disclosure authority through initial history (%s)",
  async (change) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { cfg, client, subscribers, runtime } = await prepareSubscriptionFixture(
        state,
        `history-approval-${change}`,
        "operator.read",
      );
      cfg.agents = { entries: { main: {} } };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:history-approval",
        sessionId: "history-approval",
      };
      const entry = {
        sessionId: scope.sessionId,
        updatedAt: 1,
        visibility: "shared" as const,
        createdActor: { type: "human" as const, source: "profile" as const, id: "history-owner" },
      };
      await upsertSessionEntryCore(scope, entry);
      await seedHistoryTranscript(scope, [["answer", { role: "assistant", content: "Ready" }]]);
      let replayCurrent = true;
      const released = vi.fn();
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        subscribeSessionMessageEvents: subscribers.subscribe,
        listSessionPendingApprovals: async (...args) => {
          const prepared = await runtime.replay(...args);
          return {
            replay: prepared.replay,
            isCurrent: () => replayCurrent && prepared.isCurrent(),
            release: () => {
              released();
              prepared.release();
            },
          };
        },
        readChatStartupProjection: async () => ({ metadata: { swarmEnabled: false } }),
      });
      prepareGatewayRecipientProfile(client);
      expect(client.preparedSessionProfile?.role).toBe("view");
      const readHistory = historyPages.readChatHistoryPage;
      let observedDuringRead = false;
      let releasedDuringRead = false;
      const read = vi
        .spyOn(historyPages, "readChatHistoryPage")
        .mockImplementation(async (...args) => {
          observedDuringRead = subscribers.get(scope.sessionKey).has(client.connId);
          releasedDuringRead = released.mock.calls.length > 0;
          const result = await readHistory(...args);
          if (change === "sharing") {
            await upsertSessionEntryCore(scope, { ...entry, visibility: "draft" });
          } else if (change === "replay") {
            replayCurrent = false;
          }
          return result;
        });
      const releasedAtResponse: boolean[] = [];
      const respond = vi.fn<RespondFn>(() => {
        releasedAtResponse.push(released.mock.calls.length > 0);
      });
      try {
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "subscribe-with-approval-history",
            method: "sessions.messages.subscribe",
            params: {
              key: scope.sessionKey,
              subscriptionId: "foreground",
              includeApprovals: true,
              initialHistory: { limit: 80, maxBytes: 256 * 1024 },
            },
          },
          client,
          context,
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionSubscriptionHandlers,
          acceptsSerializedJson: true,
        });
        expect(read, JSON.stringify(respond.mock.calls)).toHaveBeenCalledOnce();
        expect(observedDuringRead).toBe(true);
        if (change === "unchanged") {
          expect(respond).toHaveBeenCalledExactlyOnceWith(
            true,
            expect.objectContaining({
              approvalReplay: expect.objectContaining({ sessionKey: scope.sessionKey }),
              initialHistory: expect.objectContaining({
                ok: true,
                payload: expect.objectContaining({ messages: expect.any(SerializedJsonArray) }),
              }),
            }),
            undefined,
          );
        } else {
          expect(respond).toHaveBeenCalledExactlyOnceWith(
            false,
            undefined,
            expect.objectContaining({
              code: expect.stringMatching(/^(INVALID_REQUEST|UNAVAILABLE)$/),
            }),
          );
          expect(subscribers.get(scope.sessionKey).size).toBe(0);
          expect(subscribers.getApprovals(scope.sessionKey).size).toBe(0);
        }
        expect(releasedDuringRead).toBe(false);
        expect(releasedAtResponse).toEqual([false]);
        expect(released).toHaveBeenCalledOnce();
      } finally {
        read.mockRestore();
        subscribers.unsubscribeAll(client.connId);
        await disposeSessionReadContexts();
      }
    });
  },
);
