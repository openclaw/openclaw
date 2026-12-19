/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../../app/context-types.ts";
import { webPushReadChecks } from "../../../app/web-push-delivery.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { rememberLiveTerminalRun } from "../terminal-message-identity.ts";
import { createChatCompletionReadRef } from "./chat-completion-read.ts";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import { TranscriptReadPresentation } from "./chat-transcript-read-presentation.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["provider-labelled", "live-terminal"])("requires a visible %s final", (kind) => {
  const callbacks: Array<(visible: boolean) => void> = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        callbacks.push((visible) =>
          this.callback(
            [
              {
                target,
                isIntersecting: visible,
                intersectionRect: { width: 10, height: 10 },
              } as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const viewed = vi.fn();
  const application = { webPush: { viewed } } as unknown as ApplicationContext;
  let setPresented!: (value: boolean) => void;
  let setOptions!: (value: Partial<GroupedMessageOptions>) => void;
  let setMessage!: (value: unknown) => void;
  const final = {
    role: "assistant",
    ...(kind === "provider-labelled" ? { stopReason: "stop" } : {}),
    content: [{ type: "text", text: "Done" }],
    __openclaw: { runId: "run", idempotencyKey: "final" },
  };
  if (kind === "live-terminal") {
    rememberLiveTerminalRun(final, "run");
  }
  const Bubble = () => {
    const [message, updateMessage] = createSignal<unknown>(final);
    const [restrictions, updateOptions] = createSignal<Partial<GroupedMessageOptions>>({});
    setMessage = updateMessage;
    setOptions = updateOptions;
    const ref = createChatCompletionReadRef(message, () => ({
      agentId: "main",
      sessionKey: "agent:main:a",
      presented: true,
      transcriptVisible: true,
      isStreaming: false,
      showReasoning: false,
      ...restrictions(),
    }));
    return <div ref={ref}>Done</div>;
  };
  const view = mountSolid(() => {
    const [presented, update] = createSignal(false);
    setPresented = update;
    return (
      <ApplicationProvider value={application}>
        <TranscriptReadPresentation value={presented}>
          <Bubble />
        </TranscriptReadPresentation>
      </ApplicationProvider>
    );
  });
  try {
    flush();
    expect(callbacks).toHaveLength(0);
    setPresented(true);
    flush();
    callbacks.at(-1)?.(true);
    expect(viewed).toHaveBeenCalledWith(
      { agentId: "main", sessionKey: "agent:main:a", runId: "run", messageId: "key:final" },
      expect.any(Function),
    );
    const stillPresented = expectDefined(viewed.mock.calls[0], "read admission callback")[1];
    expect(stillPresented()).toBe(true);
    const observed = callbacks.length;
    webPushReadChecks.publish();
    flush();
    expect(callbacks).toHaveLength(observed + 1);
    expect(stillPresented()).toBe(false);
    callbacks.at(-1)!(true);
    expect(stillPresented()).toBe(true);

    const layers = (document.openClawModalLayers ??= new Set());
    const modal = document.createElement("dialog");
    layers.add(modal);
    try {
      expect(stillPresented()).toBe(false);
      webPushReadChecks.publish();
      flush();
      expect(callbacks).toHaveLength(observed + 1);
    } finally {
      layers.delete(modal);
    }
    webPushReadChecks.publish();
    flush();
    expect(callbacks).toHaveLength(observed + 2);
    callbacks.at(-1)!(true);
    expect(stillPresented()).toBe(true);

    setOptions({ completionReadAllowed: () => false });
    flush();
    expect(stillPresented()).toBe(false);
    setOptions({});
    flush();
    callbacks.at(-1)!(false);
    expect(stillPresented()).toBe(false);
    viewed.mockClear();
    for (const restrictions of [
      { isStreaming: true },
      { isForwarded: true },
      { searchResult: true },
      { transcriptVisible: false },
      { completionReadAllowed: () => false },
    ]) {
      setOptions(restrictions);
      flush();
      callbacks.forEach((callback) => callback(true));
      expect(viewed).not.toHaveBeenCalled();
    }
    setOptions({});
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    flush();
    callbacks.forEach((callback) => callback(true));
    expect(viewed).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    const unlabelled = { ...final, stopReason: undefined };
    for (const rejected of [
      unlabelled,
      rememberLiveTerminalRun({ ...unlabelled }, "other-run"),
      rememberLiveTerminalRun({ ...unlabelled, phase: "commentary" }, "run"),
      rememberLiveTerminalRun({ ...unlabelled, stopReason: "toolUse" }, "run"),
      rememberLiveTerminalRun({ ...unlabelled }, "run", "aborted"),
      rememberLiveTerminalRun({ ...unlabelled }, "run", "error"),
      rememberLiveTerminalRun({ ...unlabelled }, "run", "timeout"),
    ]) {
      setMessage(rejected);
      flush();
      callbacks.forEach((callback) => callback(true));
      expect(viewed).not.toHaveBeenCalled();
    }
    setMessage(final);
    setPresented(false);
    flush();
    callbacks.forEach((callback) => callback(true));
    expect(viewed).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
  const retired = callbacks.length;
  webPushReadChecks.publish();
  flush();
  expect(callbacks).toHaveLength(retired);
});
