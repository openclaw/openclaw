import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { RequestFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { startConnect, useHandshakeHarness } from "../../api/gateway-handshake.test-support.ts";
import { HealthRespondingWebSocket, wsInstances } from "../../api/gateway-socket.test-support.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { getChatAttachmentBlob } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { switchChatHistoryBranch } from "./chat-history-actions.ts";
import { chatHistoryRequests, retireChatHistoryRead } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { reconcilePendingInputPage } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { patchChatSessionSettings } from "./chat-settings-patches.ts";
import { startupAdmissionResponse } from "./chat-startup-response.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();
const createClient = useHandshakeHarness({ randomUUID });

const resetScenarios = [
  "silent",
  "late",
  "native",
  "normal ticks",
  "lost ping",
  "lost",
  "refused",
  "failed refusal write",
  "failed claim",
  "new leaf",
  "new session",
  "branch switch to new leaf",
  "branch switch before retry to new leaf",
  "branch switch to same leaf",
  "branch switch rejected during storage failure",
  "deferred",
  "settings",
  "settings storage failure",
  "settings rejected during storage failure",
  "model rejected during history",
  "storage failure after model rejected during history",
  "other session model rejected during history",
  "settings and new leaf",
  "settings then branch switch to new leaf",
  "repair then branch switch to new leaf",
  "repair then branch switch to same leaf",
  "settings interrupted",
];
it.each(resetScenarios)(
  "settles one confirmed reset with its original submission key (%s)",
  async (scenario) => {
    const silent = scenario === "silent";
    const regular = scenario === "normal ticks";
    if (scenario === "native") {
      Object.assign(window, {
        __OPENCLAW_NATIVE_EMBED__: { platform: "android", formFactor: "phone" },
      });
    }
    if (!silent && scenario !== "lost ping") {
      vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
    }
    const client = createClient({ clientName: "openclaw-control-ui" });
    const confirmConversationReset = vi.fn(async () => true);
    const host = makeChatHost({ client, chatMessage: "/reset", confirmConversationReset });
    const { ws, connectFrame } = await startConnect(client);
    const auth = { ...host.hello?.auth, recoveryScope: "test" };
    ws.emitMessage(gatewaySuccessFrame(connectFrame.id, { ...host.hello, auth }));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.managesInitialHistoryTimeout).toBe(scenario !== "native");
    const tick = () => ws.emitMessage({ type: "event", event: "tick" });
    const timer = silent ? undefined : setInterval(tick, regular ? 30_000 : 4_000);
    if (regular) {
      await vi.advanceTimersByTimeAsync(16_000);
    }
    const changedSession = scenario === "new session";
    const switchFirst = scenario === "branch switch before retry to new leaf";
    const repair =
      scenario.startsWith("repair") || changedSession || switchFirst
        ? {
            key: host.sessionKey,
            kind: "direct" as const,
            sessionId: changedSession ? "replacement-chat" : "existing-chat",
            modelProvider: "openai",
            model: "sample-model",
            cyberAccessProgram: "standard" as const,
          }
        : undefined;
    const settings = scenario.startsWith("settings") ? Promise.withResolvers<void>() : undefined;
    const rejectedSettings = scenario === "settings rejected during storage failure";
    const rejectDuringHistory = scenario.endsWith("model rejected during history");
    const rejectedHere = rejectDuringHistory && !scenario.startsWith("other session");
    const unsaved = scenario === "storage failure after model rejected during history";
    const branch = scenario.includes("branch switch") ? Promise.withResolvers<object>() : undefined;
    const rejectedSwitch = scenario === "branch switch rejected during storage failure";
    const changedLeaf = scenario.endsWith("new leaf");
    const refresh =
      scenario === "deferred" || changedLeaf || rejectDuringHistory || Boolean(settings || branch);
    const deferred = refresh || changedSession;
    if (refresh) {
      host.currentSessionId = "existing-chat";
      host.chatDisplayedLeafEntryId = "confirmed-branch";
    }
    const sending = handleSendChat(host);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const frames = (method: string) =>
      ws.sent.map((s) => JSON.parse(s)).filter((f) => f.method === method);
    const sends = () => frames("chat.send");
    const [{ id, params }] = sends();
    expect(params.message).toBe("/reset");
    const runId = params.idempotencyKey;
    const failedWrite =
      scenario === "failed claim"
        ? '"sendAttempts":2'
        : scenario === "failed refusal write"
          ? '"sendState":"waiting-reconnect"'
          : undefined;
    const refused = scenario === "refused" || deferred || Boolean(failedWrite);
    let rejected = 0;
    const write = sessionStorage.setItem.bind(sessionStorage);
    const blockWrite = (match = "") =>
      vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
        if (value.includes(runId) && value.includes(match)) {
          rejected++;
          throw new DOMException("quota exceeded", "QuotaExceededError");
        }
        write(key, value);
      });
    const blocked = failedWrite && blockWrite(failedWrite);
    if (deferred) {
      chatHistoryRequests(host).subscriptionReady = Promise.resolve(false);
    }
    if (refused) {
      const refusal = startupAdmissionResponse(sends()[0], false);
      refusal.error!.retryAfterMs = GATEWAY_STARTUP_ADMISSION_WAIT_MS + 1_000;
      ws.emitMessage(refusal);
    }
    const wait =
      scenario === "lost" || refused
        ? GATEWAY_STARTUP_ADMISSION_WAIT_MS + 1_000
        : silent
          ? 40_000
          : 80_000;
    await vi.advanceTimersByTimeAsync(wait);
    if (scenario === "lost ping" || scenario === "late") {
      expect(ws.sent.filter((s) => JSON.parse(s).method === "health.ping")).toHaveLength(1);
    }
    const resumeAfterFailure = async (failure: ReturnType<typeof blockWrite>) => {
      failure.mockRestore();
      expect(rejected).toBe(1);
      expect(sends()).toHaveLength(1);
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
        sendRunId: runId,
        sendAttempts: 1,
        sendState: "waiting-reconnect",
      });
      void resumeStoredChatOutboxes(host);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    };
    if (blocked) {
      await resumeAfterFailure(blocked);
    }
    if (deferred) {
      expect(sends()).toHaveLength(1);
      expect(host.chatQueue[0]).toMatchObject({
        sendRunId: runId,
        sendAttempts: 1,
        sendState: "waiting-reconnect",
      });
      const requests = chatHistoryRequests(host);
      const ready = Promise.withResolvers<boolean>();
      requests.subscriptionReady = ready.promise;
      if (repair) {
        host.sessionsResult = sessionListResult(0, [
          { ...repair, cyberAccessProgram: "daybreak_blue" },
        ]);
        host.chatModelCatalog = [
          {
            id: repair.model,
            provider: repair.modelProvider,
            name: "Sample model",
            availableAccessPrograms: { cyber: ["standard"] },
          },
        ];
      }
      if (settings) {
        vi.spyOn(host.sessions, "patch").mockImplementationOnce(async () => {
          await settings.promise;
          if (rejectedSettings) {
            return null;
          }
          return {
            ok: true,
            path: "",
            key: host.sessionKey,
            entry: { sessionId: "existing-chat" },
          };
        });
        void patchChatSessionSettings(host, host.sessionKey, { model: "next" });
      }
      const refreshHistory = () => {
        if (!branch) {
          return loadChatHistory(host, { deferBranches: true });
        }
        vi.spyOn(host.sessions, "switchBranch").mockReturnValueOnce(branch.promise);
        return switchChatHistoryBranch(
          host,
          changedLeaf || rejectedSwitch ? "another-branch" : "confirmed-branch",
        );
      };
      let history = refresh && !settings && (!repair || switchFirst) ? refreshHistory() : undefined;
      if (!switchFirst) {
        requests.resumeOutboxOnSubscription?.();
      }
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
      expect(sends()).toHaveLength(1);
      if (changedSession) {
        expect(params.sessionId).toBeUndefined();
        host.currentSessionId = "replacement-chat";
      }
      ready.resolve(true);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
      if (changedSession) {
        expect(frames("sessions.patch")).toHaveLength(0);
      } else if (repair && !switchFirst) {
        const [patch] = frames("sessions.patch");
        expect(patch?.params).toMatchObject({
          key: host.sessionKey,
          cyberAccessProgram: "standard",
        });
        history = refreshHistory();
        ws.emitMessage(
          gatewaySuccessFrame(patch.id, {
            ok: true,
            path: "",
            key: host.sessionKey,
            entry: repair,
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        const [list] = frames("sessions.list");
        ws.emitMessage(gatewaySuccessFrame(list.id, sessionListResult(1, [repair])));
        await vi.advanceTimersByTimeAsync(0);
        expect(sends()).toHaveLength(1);
        expect(host.chatQueue[0]).toMatchObject({
          sendRunId: runId,
          sendAttempts: 1,
          sendState: "waiting-reconnect",
        });
      } else if (settings && (scenario === "settings storage failure" || rejectedSettings)) {
        const failure = blockWrite();
        settings.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await resumeAfterFailure(failure);
      } else if (settings) {
        expect(host.chatQueue[0]?.sendState).toBe("waiting-reconnect");
        history = refreshHistory();
        settings.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      if (branch) {
        expect(host.chatLoading).toBe(false);
        expect(host.chatDisplayedLeafEntryId).toBe("confirmed-branch");
        expect(sends()).toHaveLength(1);
        if (rejectedSwitch) {
          const failure = blockWrite('"sendState":"failed"');
          branch.reject(new Error("Switch declined"));
          expect(await history).toBe(false);
          history = undefined;
          await vi.advanceTimersByTimeAsync(0);
          await resumeAfterFailure(failure);
        } else {
          branch.resolve({});
          await vi.advanceTimersByTimeAsync(0);
        }
      }
      if (history) {
        expect(params).toMatchObject({
          sessionId: "existing-chat",
          expectedLeafEntryId: "confirmed-branch",
        });
        expect(host.chatLoading).toBe(true);
        expect(sends()).toHaveLength(1);
        expect(host.chatQueue[0]?.sendState).toBe("waiting-reconnect");
        if (rejectDuringHistory) {
          vi.spyOn(host.sessions, "patch").mockResolvedValueOnce(null);
          const key = rejectedHere ? host.sessionKey : "agent:main:other";
          await patchChatSessionSettings(host, key, { model: "next" });
          await vi.advanceTimersByTimeAsync(0);
          expect(host.chatLoading).toBe(true);
        }
        if (scenario === "settings interrupted") {
          retireChatHistoryRead(host);
          await history;
          await vi.advanceTimersByTimeAsync(0);
          expect(host.chatQueue[0]).toMatchObject({
            sendState: "waiting-reconnect",
            sendRunId: runId,
            sendAttempts: 1,
          });
          history = loadChatHistory(host, { deferBranches: true });
          void resumeStoredChatOutboxes(host);
          await vi.dynamicImportSettled();
          await vi.advanceTimersByTimeAsync(0);
          expect(sends()).toHaveLength(1);
        }
        const failedState = unsaved && blockWrite('"sendState":"failed"');
        const activeLeafEntryId = changedLeaf ? "another-branch" : "confirmed-branch";
        ws.emitMessage(
          gatewaySuccessFrame(frames("chat.history").at(-1).id, {
            sessionId: params.sessionId,
            sessionInfo: {
              key: host.sessionKey,
              kind: "direct",
              sessionId: params.sessionId,
              activeLeafEntryId,
            },
            messages: [],
          }),
        );
        await history;
        await vi.advanceTimersByTimeAsync(0);
        expect(host.chatDisplayedLeafEntryId).toBe(activeLeafEntryId);
        if (failedState) {
          await resumeAfterFailure(failedState);
        }
      }
      if (switchFirst) {
        requests.resumeOutboxOnSubscription?.();
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(0);
      }
    }
    if (repair && !changedSession) {
      expect(frames("sessions.patch")).toHaveLength(switchFirst ? 0 : 1);
    }
    const blockedRetry =
      changedLeaf || changedSession || rejectedSettings || rejectedSwitch || rejectedHere;
    if (blockedRetry) {
      expect(sends().map((frame) => frame.params)).toEqual([params]);
      expect(host.chatQueue[0]).toMatchObject({
        sendRunId: runId,
        sendAttempts: 1,
        sendState: rejectedHere && !unsaved ? "failed" : "held",
      });
      if (rejectedHere) {
        await resumeStoredChatOutboxes(host);
      }
    } else if (refused) {
      expect(sends()).toHaveLength(2);
      const retry = sends()[1];
      expect(retry.id).not.toBe(id);
      expect(retry.params).toEqual(params);
      if (scenario === "deferred") {
        await vi.advanceTimersByTimeAsync(wait);
      } else {
        ws.emitMessage(gatewaySuccessFrame(retry.id, { runId, status: "started" }));
        await vi.advanceTimersByTimeAsync(0);
      }
    } else if (scenario !== "lost") {
      ws.emitMessage(gatewaySuccessFrame(id, { runId, status: silent ? "ok" : "started" }));
    }
    clearInterval(timer);
    if (scenario === "lost" || scenario === "deferred") {
      expect(host.chatQueue[0]).toMatchObject({ sendRunId: runId, sendState: "held" });
      reconcilePendingInputPage(host, undefined, [
        { runId, state: "consumed", consumedByEventId: "saved" },
      ]);
    }
    await sending;
    expect(host.chatQueue).toHaveLength(blockedRetry ? 1 : 0);
    expect(confirmConversationReset).toHaveBeenCalledOnce();
    expect(sends()).toHaveLength(refused && !blockedRetry ? 2 : 1);
    expect(wsInstances).toHaveLength(1);
  },
);

it.each(["legacy audio", "unchanged", "newer input", "navigation", "account"])(
  "settles a detached approval without replay after %s",
  async (change) => {
    vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
    const legacy = change === "legacy audio";
    const message = "/approve approval-123 allow-once";
    const attachment = legacy
      ? { id: "voice", mimeType: "audio/wav", dataUrl: "data:audio/wav;base64,YQ==" }
      : createStagedAttachment("approved-document");
    const bytes = getChatAttachmentBlob(attachment);
    const host = makeChatHost({
      chatMessage: message,
      chatAttachments: [attachment],
      chatRunId: "active-run",
      chatStream: "Waiting for approval",
    });
    const connect = async (recoveryScope: string) => {
      const client = createClient({
        onHello: (hello) => {
          host.hello = hello;
        },
      });
      host.client = client;
      const { ws, connectFrame } = await startConnect(client);
      ws.emitMessage(
        gatewaySuccessFrame(connectFrame.id, {
          type: "hello-ok",
          protocol: 4,
          auth: { role: "operator", scopes: ["operator.admin"], recoveryScope },
          policy: { tickIntervalMs: 1_000 },
          features: { capabilities: legacy ? [] : ["long-operation-receipts-v1"] },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      return ws;
    };
    const ws = await connect("account-a");
    const sends = () =>
      wsInstances.flatMap((socket) =>
        socket.sent
          .map((frame) => JSON.parse(frame) as RequestFrame)
          .filter((frame) => frame.method === "chat.send"),
      );
    const settled = vi.fn();
    const sending = handleSendChat(host).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toHaveLength(1);
    const first = sends()[0]!;
    expect(first.params).not.toHaveProperty("detachedCommand");
    expect(host.chatMessage).toBe("");
    const newer = !legacy && change !== "unchanged";
    const replacement = createStagedAttachment("replacement");
    if (newer) {
      host.chatMessage = "New draft";
      host.chatAttachments = [replacement];
      host.chatError = "Current notice";
    }
    if (change === "navigation") {
      host.sessionKey = "agent:main:other";
    } else if (change === "account") {
      host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
      await connect("account-b");
    }
    const deadline = legacy ? GATEWAY_STARTUP_ADMISSION_WAIT_MS : 60_000;
    for (let seq = 1; seq < deadline / 1_000; seq++) {
      await vi.advanceTimersByTimeAsync(1_000);
      for (const socket of wsInstances) {
        socket.emitMessage({ type: "event", event: "tick", seq, payload: {} });
      }
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    await sending;
    expect(ws.lastClose).toBeNull();
    expect(host.chatSubmitGuards?.size).toBe(0);
    expect(host.chatMessage).toBe(newer ? "New draft" : message);
    expect(host.chatAttachments[0]?.id).toBe(newer ? replacement.id : attachment.id);
    if (change === "navigation" || change === "account") {
      expect(host.chatError).toBe("Current notice");
    }
    const saved = Object.values(host.chatComposerFallbackByScope);
    if (change === "navigation") {
      expect(saved).toHaveLength(1);
      expect(saved[0]?.message).toBe(message);
      expect(getChatAttachmentBlob(saved[0]!.attachments[0]!)).toBe(bytes);
    } else {
      expect(saved).toHaveLength(0);
    }
    if (change === "unchanged") {
      expect(getChatAttachmentBlob(host.chatAttachments[0]!)).toBe(bytes);
    }
    ws.emitMessage(gatewaySuccessFrame(first.id, { status: "started", runId: "late" }));
    await vi.advanceTimersByTimeAsync(0);
    await resumeStoredChatOutboxes(host);
    expect(host.chatMessage).toBe(newer ? "New draft" : message);
    expect(sends()).toHaveLength(1);
  },
);
