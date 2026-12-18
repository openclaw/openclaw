/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { scheduleStoredChatOutboxDrain } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  admitHostQueueItems,
  createQueuedLocalCommand,
} from "./chat-outbox-recovery.test-support.ts";
import { updateQueuedMessage } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit } from "./queued-message-edit.ts";

useChatSendBrowserFixture();
afterEach(() => {
  vi.doUnmock("./chat-command-dispatch.runtime.ts");
});

function holdCommandRuntime(fail = false) {
  const started = createDeferred();
  const ready = createDeferred();
  const load = vi.fn();
  onTestFinished(() => ready.resolve());
  vi.doMock("./chat-command-dispatch.runtime.ts", async (importOriginal) => {
    load();
    started.resolve();
    await ready.promise;
    if (fail) {
      throw new Error("Synthetic command runtime unavailable");
    }
    return importOriginal<typeof import("./chat-command-dispatch.runtime.ts")>();
  });
  return { started, ready, load };
}

const first = "agent:main:main:thread:$Ab";
const second = "agent:main:main:thread:$ab";

it.each([
  "current",
  "route",
  "legacy route",
  "client",
  "epoch",
  "account",
  "gateway",
  "replacement",
  "removed",
  "hold",
  "provider hold",
  "edit",
  "load failure",
  "stale load failure",
] as const)(
  "keeps queued command admission owned while its runtime loads (%s)",
  async (scenario) => {
    const held = holdCommandRuntime(
      scenario === "load failure" || scenario === "stale load failure",
    );
    const confirm = vi.fn(async () => true);
    const initialKey = scenario === "legacy route" ? second : first;
    const host = makeChatHost({
      sessionKey: initialKey,
      confirmConversationReset: confirm,
      chatQueue: [
        {
          ...createQueuedLocalCommand("held-command", "/reset", { sessionKey: initialKey }),
          ...(scenario === "legacy route" ? {} : { routingSessionKey: first }),
          sendState: "waiting-idle",
        },
      ],
      requestHandlers: {},
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const outbox = expectDefined(listStoredChatOutboxes(host)[0], "command outbox");
    const item = expectDefined(outbox.queue[0], "command item");
    const send = vi.fn(async () => {
      expect(owner.remove(host, item.id)).toMatchObject({ id: item.id });
      return "sent" as const;
    });
    const draining = scheduleStoredChatOutboxDrain(
      host,
      outbox,
      {
        sendQueuedChatMessage: send,
      },
      item.id,
      {},
    );
    try {
      await awaitGateBeforeSettlement(
        held.started.promise,
        draining,
        "command runtime did not load",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(owner.locate(host, item.id)?.item).toMatchObject({ sendState: "waiting-idle" });
      if (
        scenario === "route" ||
        scenario === "legacy route" ||
        scenario === "stale load failure"
      ) {
        host.sessionKey = scenario === "legacy route" ? first : second;
        host.chatError = "Sibling error";
      } else if (scenario === "client") {
        host.client = makeChatHost({ requestHandlers: {} }).client;
      } else if (scenario === "epoch") {
        host.connectionEpoch += 1;
      } else if (scenario === "account") {
        vi.spyOn(
          expectDefined(host.client, "command client"),
          "recoveryScope",
          "get",
        ).mockReturnValue("replacement-account");
      } else if (scenario === "gateway") {
        host.settings.gatewayUrl = "ws://replacement-command.test";
      } else if (scenario === "replacement") {
        expect(
          updateQueuedMessage(host, item.id, (current) => ({
            ...current,
            text: "/reset replacement",
          })),
        ).not.toBeNull();
      } else if (scenario === "removed") {
        expect(owner.remove(host, item.id)).toMatchObject({ id: item.id });
      } else if (scenario === "hold") {
        host.gatewayWorkPaused = true;
      } else if (scenario === "provider hold") {
        host.sessionsResult = sessionsResult([
          {
            key: first,
            kind: "direct",
            updatedAt: 1,
            providerReview: {
              id: "load-review",
              runId: "load-run",
              explanation: "Review this queued command.",
              continuationMessage: "Continue after review.",
              canContinue: true,
            },
          },
        ]);
      } else if (scenario === "edit") {
        expect(
          updateQueuedMessage(host, item.id, (current) => ({
            ...current,
            localCommandName: undefined,
            localCommandArgs: undefined,
            text: "Replacement input",
          })),
        ).not.toBeNull();
        expect(beginQueuedMessageEdit(host, item.id)).toBe("started");
      }
      held.ready.resolve();
      await draining;
      if (scenario === "current") {
        expect(confirm).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledOnce();
        expect(owner.locate(host, item.id)).toBeUndefined();
      } else {
        expect(confirm).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        if (scenario === "load failure") {
          const failed = expectDefined(owner.locate(host, item.id)?.item, "failed command");
          expect(failed.sendState).toBe("failed");
          const error = expectDefined(failed.sendError, "command failure reason");
          expect(error).toEqual(expect.stringContaining("Synthetic command runtime unavailable"));
          expect(host.chatError).toBe(error);
        }
        if (
          scenario === "route" ||
          scenario === "legacy route" ||
          scenario === "stale load failure"
        ) {
          expect(host.chatError).toBe("Sibling error");
        }
        if (scenario === "removed") {
          expect(owner.locate(host, item.id)).toBeUndefined();
        }
        if (scenario === "replacement") {
          expect(owner.locate(host, item.id)?.item).toMatchObject({
            text: "/reset replacement",
            sendState: "waiting-idle",
          });
        }
      }
    } finally {
      held.ready.resolve();
      await draining;
    }
  },
);

it.each(
  [false, true].flatMap((fail) =>
    [
      { movedTo: "agent:main:other", peerKey: first, peerChange: "none" },
      { movedTo: second, peerKey: first, peerChange: "none" },
      { movedTo: first, peerKey: second, peerChange: "none" },
      { movedTo: second, peerKey: first, peerChange: "route" },
      { movedTo: second, peerKey: first, peerChange: "epoch" },
    ].map((scenario) => ({ ...scenario, fail })),
  ),
)(
  "settles command loading for $movedTo with peer $peerKey/$peerChange (failure: $fail)",
  async ({ fail, movedTo, peerKey, peerChange }) => {
    const held = holdCommandRuntime(fail);
    const confirm = vi.fn(async () => true);
    const host = makeChatHost({
      sessionKey: first,
      confirmConversationReset: confirm,
      chatQueue: [
        {
          ...createQueuedLocalCommand("handoff-command", "/reset", { sessionKey: first }),
          routingSessionKey: first,
          sendState: "waiting-idle",
        },
      ],
      requestHandlers: {},
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const outbox = expectDefined(listStoredChatOutboxes(host)[0], "handoff outbox");
    const item = expectDefined(outbox.queue[0], "handoff item");
    const send = vi.fn(async (currentHost: ChatHost) => {
      expect(owner.remove(currentHost, item.id)).toMatchObject({ id: item.id });
      return "sent" as const;
    });
    const dependencies = { sendQueuedChatMessage: send };
    const draining = scheduleStoredChatOutboxDrain(host, outbox, dependencies, item.id, {});
    try {
      await awaitGateBeforeSettlement(
        held.started.promise,
        draining,
        "handoff runtime did not load",
      );
      host.sessionKey = movedTo;
      host.chatError = "Other pane error";
      const peer = makeChatHost({
        client: host.client,
        sessionKey: peerKey,
        connectionEpoch: 17,
        confirmConversationReset: confirm,
      });
      peer.chatError = "Peer pane error";
      onTestFinished(owner.subscribe(peer));
      // A plain presentation resume transfers the existing lane without a fresh item or event.
      const resumed = scheduleStoredChatOutboxDrain(peer, outbox, dependencies);
      if (peerChange === "route") {
        peer.sessionKey = second;
      } else if (peerChange === "epoch") {
        peer.connectionEpoch += 1;
      }
      held.ready.resolve();
      await Promise.all([draining, resumed]);
      expect(held.load).toHaveBeenCalledOnce();
      const expectedHost = movedTo === first ? host : peer;
      if (expectedHost !== host) {
        expect(host.chatError).toBe("Other pane error");
      } else {
        expect(peer.chatError).toBe("Peer pane error");
      }
      if (peerChange !== "none") {
        expect(confirm).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(owner.locate(peer, item.id)?.item.sendState).toBe("waiting-idle");
        expect(peer.chatError).toBe("Peer pane error");
      } else if (fail) {
        expect(confirm).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        const failed = expectDefined(owner.locate(expectedHost, item.id)?.item, "failed command");
        expect(failed.sendState).toBe("failed");
        const error = expectDefined(failed.sendError, "peer command failure reason");
        expect(error).toEqual(expect.stringContaining("Synthetic command runtime unavailable"));
        expect(expectedHost.chatError).toBe(error);
      } else {
        expect(confirm).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0]).toBe(expectedHost);
        expect(owner.locate(expectedHost, item.id)).toBeUndefined();
      }
    } finally {
      held.ready.resolve();
      await draining;
    }
  },
);

it("sends an ordinary queued message without loading the command runtime", async () => {
  const held = holdCommandRuntime();
  const host = makeChatHost({
    sessionKey: first,
    chatQueue: [{ id: "ordinary", text: "Ordinary input", createdAt: 1, routingSessionKey: first }],
    requestHandlers: {},
  });
  admitHostQueueItems(host);
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const outbox = expectDefined(listStoredChatOutboxes(host)[0], "ordinary outbox");
  const send = vi.fn(async () => {
    expect(owner.remove(host, "ordinary")).toMatchObject({ id: "ordinary" });
    return "sent" as const;
  });
  await scheduleStoredChatOutboxDrain(
    host,
    outbox,
    { sendQueuedChatMessage: send },
    "ordinary",
    {},
  );
  expect(send).toHaveBeenCalledOnce();
  expect(held.load).not.toHaveBeenCalled();
});
