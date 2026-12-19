/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { dispatchChatSlashCommand } from "./chat-commands.ts";
import { makeChatHost, requireRecord } from "./chat-host.test-support.ts";
import { resumeStoredChatOutboxes, scheduleStoredChatOutboxDrain } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  admitHostQueueItems,
  createQueuedLocalCommand,
  idleChatHistory,
} from "./chat-outbox-recovery.test-support.ts";
import * as chatQueue from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit } from "./queued-message-edit.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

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

it.each(
  [first, second].flatMap((destination) =>
    (["steer", "redirect"] as const).flatMap((command) =>
      [false, true].map((sameRoute) => ({ destination, command, sameRoute })),
    ),
  ),
)(
  "Stop during /$command loading cancels only its live route ($destination, same: $sameRoute)",
  async ({ destination, command, sameRoute }) => {
    const loading = holdCommandRuntime();
    const host = makeChatHost({
      sessionKey: destination,
      requestHandlers: { "chat.send": { status: "ok" } },
    });
    const peer = makeChatHost({
      client: host.client,
      sessionKey: sameRoute ? destination : destination === first ? second : first,
    });
    const sending = dispatchChatSlashCommand(host, command, "Keep this correction");
    await loading.started.promise;
    await handleAbortChat(peer, { scope: "session" });
    loading.ready.resolve();
    expect(await sending).toBe(sameRoute ? "cancelled" : "completed");
    const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(sends).toHaveLength(sameRoute ? 0 : 1);
    if (!sameRoute) {
      expect(sends[0]?.[1]).toMatchObject({
        sessionKey: destination,
        message: "Keep this correction",
        queueMode: command === "steer" ? "steer" : "interrupt",
      });
    }
  },
);

it.each([undefined, "target-run"])(
  "discard cancels only the row's exact live request (run: %s)",
  (sendRunId) => {
    const host = makeChatHost({
      sessionKey: first,
      requestHandlers: {},
      chatQueue: [
        queued("discarded", "Discard this input", 1, "waiting-reconnect", {
          routingSessionKey: first,
          sendRunId,
        }),
      ],
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const requests = [
      owner.admissions.beginRequest(host, { sessionKey: first }, "target-run"),
      owner.admissions.beginRequest(host, { sessionKey: second }, "target-run"),
      owner.admissions.beginRequest(host, { sessionKey: first }, "another-run"),
    ];
    onTestFinished(() => requests.forEach((request) => request.release()));
    expect(chatQueue.removeQueuedMessage(host, "discarded", { discard: true })).toBe("removed");
    expect(requests.map((request) => request.signal.aborted)).toEqual([
      sendRunId !== undefined,
      false,
      false,
    ]);
  },
);

it.each(
  [
    { destination: first, sibling: second },
    { destination: second, sibling: first },
  ].flatMap((scope) =>
    (["none", "busy", "ready"] as const).flatMap((peerCommand) =>
      [false, true].map((siblingFirst) => Object.assign({}, scope, { peerCommand, siblingFirst })),
    ),
  ),
)(
  "wakes commands from one shared frame for $destination (peer: $peerCommand, sibling first: $siblingFirst)",
  async ({ destination, sibling, peerCommand, siblingFirst }) => {
    const confirm = vi.fn(async () => true);
    const host = makeChatHost({
      sessionKey: destination,
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      confirmConversationReset: confirm,
      requestHandlers: {},
      chatQueue: [
        {
          ...createQueuedLocalCommand("waiting-command", "/reset", { sessionKey: destination }),
          routingSessionKey: destination,
          sendState: "waiting-idle",
        },
        ...(peerCommand !== "none"
          ? [
              {
                ...createQueuedLocalCommand("peer-command", "/reset", { sessionKey: sibling }),
                routingSessionKey: sibling,
                sendState: "waiting-idle" as const,
              },
            ]
          : []),
      ],
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const peer = makeChatHost({
      client: host.client,
      sessionKey: sibling,
      agentsList: host.agentsList,
      confirmConversationReset: confirm,
      chatRunId: peerCommand === "busy" ? "busy-run" : null,
    });
    onTestFinished(owner.subscribe(peer));
    const send = vi.fn(async (currentHost: ChatHost, id: string) => {
      expect(currentHost).toBe(id === "waiting-command" ? host : peer);
      expect(owner.remove(currentHost, id)).toMatchObject({ id });
      return "sent" as const;
    });
    const dependencies = { sendQueuedChatMessage: send };
    const frame = {
      type: "event" as const,
      event: "sessions.changed",
      payload: { key: destination, reason: "agent.run.ended" },
    };
    // Gateway subscribers see the same frame before the first drain's microtask settles.
    const observers = siblingFirst ? [peer, host] : [host, peer];
    await Promise.all(
      observers.map((observer) => resumeStoredChatOutboxes(observer, dependencies, frame)),
    );
    const sentIds = send.mock.calls.map(([, id]) => id).toSorted();
    expect(sentIds).toEqual(
      peerCommand === "ready" ? ["peer-command", "waiting-command"] : ["waiting-command"],
    );
    expect(confirm).toHaveBeenCalledTimes(sentIds.length);
    expect(owner.locate(host, "waiting-command")).toBeUndefined();
    if (peerCommand === "busy") {
      expect(owner.locate(host, "peer-command")?.item.sendState).toBe("waiting-idle");
    } else {
      expect(owner.locate(host, "peer-command")).toBeUndefined();
    }
  },
);

it("wakes commands from one shared frame received during an explicit retry", async () => {
  const started = createDeferred();
  const ready = createDeferred();
  onTestFinished(() => ready.resolve());
  const host = makeChatHost({
    sessionKey: first,
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    requestHandlers: {},
    chatQueue: [
      {
        id: "retry",
        text: "Retry me",
        createdAt: 1,
        routingSessionKey: first,
        sendState: "failed",
      },
      {
        ...createQueuedLocalCommand("peer-command", "/reset", { sessionKey: second }),
        routingSessionKey: second,
        sendState: "waiting-idle",
      },
    ],
  });
  admitHostQueueItems(host);
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const confirm = vi.fn(async () => true);
  const peer = makeChatHost({
    client: host.client,
    sessionKey: second,
    agentsList: host.agentsList,
    confirmConversationReset: confirm,
  });
  onTestFinished(owner.subscribe(peer));
  const send = vi.fn(async (currentHost: ChatHost, id: string) => {
    expect(currentHost).toBe(id === "retry" ? host : peer);
    if (id === "retry") {
      started.resolve();
      await ready.promise;
    }
    expect(owner.remove(currentHost, id)).toMatchObject({ id });
    return "sent" as const;
  });
  const dependencies = { sendQueuedChatMessage: send };
  const outbox = expectDefined(listStoredChatOutboxes(host)[0], "retry outbox");
  const draining = scheduleStoredChatOutboxDrain(host, outbox, dependencies, "retry", {});
  try {
    await awaitGateBeforeSettlement(started.promise, draining, "retry did not start");
    const frame = { type: "event" as const, event: "sessions.changed", payload: { key: second } };
    // These callbacks must return while Retry is outstanding; waiting here would deadlock it.
    await Promise.all([
      resumeStoredChatOutboxes(peer, dependencies, frame),
      resumeStoredChatOutboxes(host, dependencies, frame),
      resumeStoredChatOutboxes(peer, dependencies, frame),
    ]);
    expect(send).toHaveBeenCalledOnce();
    ready.resolve();
    await draining;
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, id]) => id)).toEqual(["retry", "peer-command"]);
    expect(confirm).toHaveBeenCalledOnce();
    expect(owner.locate(host, "peer-command")).toBeUndefined();
  } finally {
    ready.resolve();
    await draining;
  }
});

it.each(["route", "client", "epoch", "gateway"] as const)(
  "wakes commands from one shared frame after another route defers its confirmation (%s)",
  async (change) => {
    const started = createDeferred();
    const ready = createDeferred<boolean>();
    onTestFinished(() => ready.resolve(true));
    const host = makeChatHost({
      sessionKey: first,
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      requestHandlers: {},
      confirmConversationReset: async () => {
        started.resolve();
        return ready.promise;
      },
      chatQueue: [first, second].map((sessionKey, index) =>
        Object.assign(createQueuedLocalCommand(`command-${index}`, "/reset", { sessionKey }), {
          routingSessionKey: sessionKey,
          sendState: "waiting-idle" as const,
        }),
      ),
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const confirm = vi.fn(async () => true);
    const peer = makeChatHost({
      client: host.client,
      sessionKey: second,
      agentsList: host.agentsList,
      confirmConversationReset: confirm,
    });
    onTestFinished(owner.subscribe(peer));
    const send = vi.fn(async (currentHost: ChatHost, id: string) => {
      expect(currentHost).toBe(peer);
      expect(id).toBe("command-1");
      expect(owner.remove(currentHost, id)).toMatchObject({ id });
      return "sent" as const;
    });
    const dependencies = { sendQueuedChatMessage: send };
    const frame = { type: "event" as const, event: "sessions.changed", payload: { key: first } };
    const draining = resumeStoredChatOutboxes(host, dependencies, frame);
    const joining = resumeStoredChatOutboxes(peer, dependencies, frame);
    const settings = host.settings;
    try {
      await awaitGateBeforeSettlement(started.promise, draining, "confirmation did not start");
      if (change === "route") {
        host.sessionKey = "agent:main:another";
      } else if (change === "client") {
        host.client = makeChatHost({ requestHandlers: {} }).client;
      } else if (change === "epoch") {
        host.connectionEpoch += 1;
      } else {
        host.settings = { ...settings, gatewayUrl: "ws://replacement-command.test" };
      }
      ready.resolve(true);
      await Promise.all([draining, joining]);
      host.settings = settings;
      expect(confirm).toHaveBeenCalledTimes(change === "route" ? 1 : 0);
      expect(send).toHaveBeenCalledTimes(change === "route" ? 1 : 0);
      expect(owner.locate(host, "command-0")?.item.sendState).toBe("waiting-idle");
      if (change === "route") {
        expect(owner.locate(host, "command-1")).toBeUndefined();
      } else {
        expect(owner.locate(host, "command-1")?.item.sendState).toBe("waiting-idle");
      }
    } finally {
      host.settings = settings;
      ready.resolve(true);
      await Promise.all([draining, joining]);
    }
  },
);

it.each([false, true])(
  "wakes commands from one shared frame only after a deferred state is saved (peer first: %s)",
  async (peerFirst) => {
    const started = createDeferred();
    const ready = createDeferred<boolean>();
    onTestFinished(() => ready.resolve(true));
    const host = makeChatHost({
      sessionKey: first,
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      requestHandlers: {},
      confirmConversationReset: async () => {
        started.resolve();
        return ready.promise;
      },
      chatQueue: (peerFirst ? [second, first] : [first, second]).map((sessionKey) =>
        Object.assign(
          createQueuedLocalCommand(
            sessionKey === first ? "deferred-clear" : "peer-command",
            sessionKey === first ? "/clear" : "/reset",
            { sessionKey },
          ),
          {
            routingSessionKey: sessionKey,
            sendState: "waiting-idle" as const,
          },
        ),
      ),
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const peer = makeChatHost({
      client: host.client,
      sessionKey: second,
      agentsList: host.agentsList,
      confirmConversationReset: async () => true,
    });
    onTestFinished(owner.subscribe(peer));
    const send = vi.fn(async (currentHost: ChatHost, id: string) => {
      // A successful sender consumes its row; otherwise an unexpected send
      // spins the drain instead of reaching the assertion below.
      expect(owner.remove(currentHost, id)).toMatchObject({ id });
      return "sent" as const;
    });
    const dependencies = { sendQueuedChatMessage: send };
    const outbox = expectDefined(listStoredChatOutboxes(host)[0], "clear outbox");
    const draining = scheduleStoredChatOutboxDrain(
      host,
      outbox,
      dependencies,
      "deferred-clear",
      {},
    );
    let joining: Promise<void> | undefined;
    let restoreWrite: (() => void) | undefined;
    try {
      await awaitGateBeforeSettlement(
        started.promise,
        draining,
        "clear confirmation did not start",
      );
      expect(owner.locate(host, "deferred-clear")?.item.sendState).toBe("executing-command");
      const update = chatQueue.updateQueuedMessage;
      const refused = vi
        .spyOn(chatQueue, "updateQueuedMessage")
        .mockImplementation((current, id, mutate) =>
          id === "deferred-clear" ? null : update(current, id, mutate),
        );
      restoreWrite = () => refused.mockRestore();
      const frame = { type: "event" as const, event: "sessions.changed", payload: { key: second } };
      joining = resumeStoredChatOutboxes(peer, dependencies, frame);
      host.chatRunId = "became-busy";
      ready.resolve(true);
      await Promise.all([draining, joining]);
      expect(send).not.toHaveBeenCalled();
      expect(owner.locate(host, "deferred-clear")?.item.sendState).toBe("executing-command");
      expect(owner.locate(host, "peer-command")?.item.sendState).toBe("waiting-idle");
      expect(host.chatError).toBe(chatOfflineQueueStorageError());
    } finally {
      ready.resolve(true);
      await Promise.allSettled([draining, joining]);
      restoreWrite?.();
    }
  },
);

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
          chatQueue.updateQueuedMessage(host, item.id, (current) => ({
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
          chatQueue.updateQueuedMessage(host, item.id, (current) => ({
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
    ].map((scenario) => Object.assign({}, scenario, { fail })),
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

it.each([false, true])(
  "continues an ordinary sibling after a saved command import failure (write refused: %s)",
  async (refuseWrite) => {
    const loading = holdCommandRuntime(true);
    const host = makeChatHost({
      sessionKey: first,
      requestHandlers: {
        "chat.history": (params: unknown) =>
          idleChatHistory(String(requireRecord(params, "history").sessionKey)),
      },
      chatQueue: [
        {
          ...createQueuedLocalCommand("failed-command", "/reset", { sessionKey: first }),
          routingSessionKey: first,
          sendState: "waiting-idle",
        },
        { ...queued("ordinary-peer", "Other input", 2, "waiting-idle"), routingSessionKey: second },
      ],
    });
    admitHostQueueItems(host);
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const peer = makeChatHost({ client: host.client, sessionKey: second });
    onTestFinished(owner.subscribe(peer));
    const send = vi.fn(async (currentHost: ChatHost, id: string) => {
      expect(id).toBe("ordinary-peer");
      expect(owner.remove(currentHost, id)).not.toBeNull();
      return "sent" as const;
    });
    const dependencies = { sendQueuedChatMessage: send };
    const outbox = expectDefined(listStoredChatOutboxes(host)[0], "import failure outbox");
    const draining = scheduleStoredChatOutboxDrain(
      host,
      outbox,
      dependencies,
      "failed-command",
      {},
    );
    let joining: Promise<void> | undefined;
    let restoreWrite: (() => void) | undefined;
    try {
      await awaitGateBeforeSettlement(
        loading.started.promise,
        draining,
        "command load did not start",
      );
      if (refuseWrite) {
        const key = storageTargetForComposer(host).key;
        const original = sessionStorage.setItem.bind(sessionStorage);
        let refused = false;
        const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
          if (!refused && target === key) {
            refused = true;
            throw new DOMException("Storage unavailable", "QuotaExceededError");
          }
          original(target, value);
        });
        restoreWrite = () => writer.mockRestore();
      }
      joining = resumeStoredChatOutboxes(peer, dependencies, {
        type: "event",
        event: "sessions.changed",
        payload: { key: second },
      });
      loading.ready.resolve();
      await Promise.all([draining, joining]);
      expect(loading.load).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(refuseWrite ? 0 : 1);
      expect(owner.locate(host, "failed-command")?.item.sendState).toBe(
        refuseWrite ? "waiting-idle" : "failed",
      );
      if (refuseWrite) {
        expect(host.chatError).toBe(chatOfflineQueueStorageError());
      } else {
        const failure = owner.locate(host, "failed-command")?.item.sendError;
        expect(failure).toContain("Synthetic command runtime unavailable");
        expect(host.chatError).toBe(failure);
      }
    } finally {
      loading.ready.resolve();
      await Promise.allSettled([draining, joining]);
      restoreWrite?.();
    }
  },
);
