import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { JSDOM } from "jsdom";
import { onTestFinished, vi } from "vitest";
import type { ChatEvent } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayClientRequestOptions } from "../../../src/gateway/client.ts";

export type ChatDisplayFrame =
  | { event: "chat"; payload: ChatEvent }
  | { event: "session.message" | "sessions.changed"; payload: unknown };

export async function createChatDisplay(
  sessionKey: string,
  runId: string,
  requestHistory: (params: unknown, options?: GatewayClientRequestOptions) => Promise<unknown>,
) {
  const dom = new JSDOM("", { url: "http://localhost" });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    "window",
    "document",
    "HTMLElement",
    "customElements",
    "Element",
    "Node",
    "Text",
    "Document",
    "DocumentFragment",
    "MutationObserver",
    "Event",
    "CustomEvent",
    "EventTarget",
    "navigator",
    "location",
    "localStorage",
  ] as const) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "window" ? dom.window : dom.window[name],
    });
  }
  const restoreDom = () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) {
        Object.defineProperty(globalThis, name, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    }
    dom.window.close();
  };
  try {
    const [
      { getChatHistoryLoadState, retireChatHistoryRead },
      { makeChatHost, registerChatHostCleanup },
      { createChatPageStateContext },
      { createPageState },
      { handlePageGatewayEvent },
    ] = await Promise.all([
      import("../../../ui/src/pages/chat/chat-history-state.ts"),
      import("../../../ui/src/pages/chat/chat-host.test-support.ts"),
      import("../../../ui/src/pages/chat/chat-state-context.test-support.ts"),
      import("../../../ui/src/pages/chat/chat-state-page.ts"),
      import("../../../ui/src/pages/chat/chat-state-events.test-support.ts"),
    ]);
    const host = makeChatHost({
      sessionKey,
      chatRunId: runId,
      connectionEpoch: 1,
      hasPendingInitialTurn: () => false,
      requestHandlers: {},
    });
    const defaultRequest = host.request.getMockImplementation();
    host.request.mockImplementation((method, params, options) =>
      method === "chat.history"
        ? requestHistory(params, options)
        : defaultRequest?.(method, params, options),
    );
    const context = createChatPageStateContext();
    const state = Object.assign(
      createPageState(
        { ...context, sessions: host.sessions, chatSubmissions: host.chatSubmissions },
        { afterCommit: () => () => {} },
        { sessionKey, dispatchEvent: () => true },
      ),
      host,
    );
    registerChatHostCleanup(state);
    vi.spyOn(state.sessions, "reconcileMutation").mockResolvedValue({ status: "refreshed" });
    vi.spyOn(state.sessions, "reconcileRunTerminal").mockReturnValue(false);
    vi.spyOn(state.sessions, "listBranches").mockResolvedValue([]);
    let closed = false;
    let dispatchFailed = false;
    let dispatchError: unknown;
    const dispatchFailure = Promise.withResolvers<void>();
    const terminal = Promise.withResolvers<ChatEvent>();
    const withDispatchFailure = async <T>(work: Promise<T>): Promise<T> => {
      if (dispatchFailed) {
        throw dispatchError;
      }
      return Promise.race([
        work,
        dispatchFailure.promise.then(() => {
          throw dispatchError;
        }),
      ]);
    };
    const close = async () => {
      if (closed) {
        return;
      }
      closed = true;
      const load = getChatHistoryLoadState(state);
      state.connected = false;
      state.connectionEpoch += 1;
      retireChatHistoryRead(state);
      if (load.phase === "in-flight") {
        await Promise.allSettled([load.promise]);
      }
      restoreDom();
    };
    onTestFinished(close);
    const settleHistory = async () => {
      for (;;) {
        if (dispatchFailed) {
          throw dispatchError;
        }
        const load = getChatHistoryLoadState(state);
        if (load.phase === "failed") {
          throw new Error(`Chat display history reload failed: ${load.message}`);
        }
        if (load.phase !== "in-flight") {
          return state;
        }
        await withDispatchFailure(load.promise);
      }
    };

    return {
      consume(frame: ChatDisplayFrame) {
        if (closed || dispatchFailed) {
          return;
        }
        const { payload } = frame;
        if (!isRecord(payload) || payload.sessionKey !== sessionKey) {
          return;
        }
        if (frame.event === "chat" && frame.payload.runId !== runId) {
          return;
        }
        try {
          handlePageGatewayEvent(state, { type: "event", ...frame }, () => false);
        } catch (error) {
          dispatchFailed = true;
          dispatchError = error;
          dispatchFailure.resolve();
          return;
        }
        if (frame.event === "chat" && ["final", "error", "aborted"].includes(frame.payload.state)) {
          terminal.resolve(frame.payload);
        }
      },
      waitFor<T>(work: Promise<T>) {
        return withDispatchFailure(
          Promise.race([
            work,
            terminal.promise.then((event) => {
              throw new Error(
                event.state === "error"
                  ? (event.errorMessage ?? "Run failed before reaching the provider")
                  : `Run ended before reaching the provider (${event.state})`,
              );
            }),
          ]),
        );
      },
      settleHistory,
      async settled() {
        await withDispatchFailure(terminal.promise);
        return settleHistory();
      },
      close,
    };
  } catch (error) {
    restoreDom();
    throw error;
  }
}
