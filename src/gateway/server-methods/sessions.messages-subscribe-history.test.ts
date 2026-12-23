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
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { SerializedJsonArray } from "../serialized-json.js";
import { createSessionMessageSubscriberRegistry } from "../server-chat-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { seedHistoryTranscript } from "./chat-history-fixture.test-support.js";
import { requestHistory } from "./chat-history-fixtures.test-support.js";
import * as historyPages from "./chat-history-pages.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import { prepareSubscriptionFixture } from "./sessions.messages-subscribe-wait.test-support.js";
import type { RespondFn } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

it("reuses only the same connection's matching history tail and keeps startup facts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const client = { ...sharingPolicyClient({ scopes: ["operator.admin"] }), connId: "reader" };
    const scope = { agentId: "main", sessionKey: "agent:main:overlap", sessionId: "overlap" };
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: Date.now(),
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "history-owner" },
    });
    await seedHistoryTranscript(
      scope,
      Array.from({ length: 12 }, (_, i) => [
        `item-${i}`,
        { role: "assistant", content: `Answer ${i}` },
      ]),
    );
    const context = await createHistoryReadContext({
      getRuntimeConfig: () => cfg,
      subscribeSessionMessageEvents: createSessionMessageSubscriberRegistry().subscribe,
    });
    try {
      const prefetch = () =>
        requestHistory(
          "chat.history",
          {
            sessionKey: scope.sessionKey,
            limit: 80,
            prefetchTail: 8,
            knownState: {},
          },
          context,
          client,
          undefined,
          false,
          undefined,
          true,
        );
      const materialize = vi.spyOn(SerializedJsonArray.prototype, "materialize");
      try {
        const [ok, page] = (await prefetch()).mock.calls[0]!;
        expect(ok).toBe(true);
        expect(page).toMatchObject({ messages: expect.any(SerializedJsonArray) });
        expect(materialize).not.toHaveBeenCalled();
      } finally {
        materialize.mockRestore();
      }
      const open = async (reader: typeof client, limit: number) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "open",
            method: "sessions.messages.subscribe",
            params: {
              key: scope.sessionKey,
              initialHistory: { limit, knownState: {}, prefetchedRequestId: "history-test" },
            },
          },
          client: reader,
          context,
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionSubscriptionHandlers,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1];
      };
      for (const result of [await open({ ...client, connId: "other" }, 8), await open(client, 4)]) {
        expect(result).toMatchObject({
          initialHistory: { ok: true, payload: { messages: expect.any(Array) } },
        });
      }
      const result = await open(client, 8);
      expect(result).toMatchObject({
        subscribed: true,
        initialHistory: {
          ok: true,
          payload: {
            prefetchedMessages: 8,
            sessionInfo: { sessionId: scope.sessionId },
            pendingInputs: expect.anything(),
          },
        },
      });
      expect(result).not.toHaveProperty("initialHistory.payload.messages");
      expect((await prefetch()).mock.calls[0]?.[0]).toBe(true);
      await seedHistoryTranscript(scope, [
        ["replacement", { role: "assistant", content: "New answer" }],
      ]);
      expect(await open(client, 8)).toMatchObject({
        initialHistory: { ok: true, payload: { messages: [{ content: "New answer" }] } },
      });
    } finally {
      await disposeSessionReadContexts();
    }
  });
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
      });
      if (outcome === "ready") {
        const direct = await requestHistory(
          "chat.startup",
          { sessionKey: scope.sessionKey },
          context,
          client,
        );
        expect(direct.mock.calls[0]?.[0], JSON.stringify(direct.mock.calls)).toBe(true);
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
              initialHistory: { limit: 80, maxBytes: 256 * 1024, toolResultMaxChars: 2_000 },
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

it.each([false, true])(
  "retains approval replay with compact delta capability=%s",
  async (compact) => {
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
        readChatStartupProjection: async () => ({ metadata: { swarmEnabled: false } }),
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
              initialHistory: { cursor, limit: 80, maxBytes: 256 * 1024 },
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
