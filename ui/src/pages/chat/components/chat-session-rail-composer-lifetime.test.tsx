/* @vitest-environment jsdom */

import { createRoot, createSignal, onSettled } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import * as toast from "../../../lib/toast.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { SessionRailComposer } from "./chat-session-rail-composer.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

function fixture() {
  const observations = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect = vi.fn();
      observe = (element: Element) => observations.set(element, this.disconnect);
      unobserve() {}
    },
  );
  const request = vi.fn(async (method: string) =>
    method === "talk.catalog" ? { transcription: { ready: true }, realtime: { ready: true } } : {},
  );
  const props = {
    sessionKey: "agent:test:main",
    client: createTestGatewayClient(request),
    presented: true,
    textareaRef: () => {},
    companion: { draft: "A follow-up", turns: [], loading: false },
    connected: true,
    pending: false,
    sendShortcut: "enter",
    attachmentProps: {},
    submit: vi.fn(),
  } satisfies Parameters<typeof SessionRailComposer>[0];
  return { props, request, observations };
}

it("does not acquire textarea or dictation resources before the rail settles", () => {
  const { props, request, observations } = fixture();
  let settled = false;
  const view = mountSolid(() => {
    createRoot((dispose) => {
      onSettled(() => {
        settled = true;
      });
      const content = <SessionRailComposer {...props} />;
      dispose();
      return content;
    });
    return null;
  });
  try {
    expect(settled).toBe(false);
    expect({
      requests: request.mock.calls.length,
      textareaObservers: [...observations.keys()].filter(
        (element) => element.tagName === "TEXTAREA",
      ).length,
    }).toEqual({ requests: 0, textareaObservers: 0 });
  } finally {
    view.unmount();
  }
});

it("observes the mounted textarea and retires dictation focus refresh with the rail", async () => {
  const { props, request, observations } = fixture();
  const view = mountSolid(() => <SessionRailComposer {...props} />);
  try {
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(2));
    const textarea = view.container.querySelector("textarea")!;
    const disconnect = observations.get(textarea);
    expect(disconnect).toBeDefined();
    expect(view.container.querySelector(".chat-send-btn--voice")).not.toBeNull();
    window.dispatchEvent(new Event("focus"));
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(4));
    view.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("focus"));
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    view.unmount();
  }
});

it("admits one Stop per pending request and lets another question stop independently", async () => {
  const { props, request } = fixture();
  const first = Promise.withResolvers<object>();
  const second = Promise.withResolvers<object>();
  const retry = Promise.withResolvers<object>();
  const cancellations = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(retry.promise);
  request.mockImplementation((method) =>
    method === "sessions.companion.reset" ? cancellations() : Promise.resolve({}),
  );
  const showToast = vi.spyOn(toast, "showToast");
  const [askId, setAskId] = createSignal("first");
  const mount = () =>
    mountSolid(() => (
      <SessionRailComposer
        {...props}
        companion={{
          ...props.companion,
          turns: [{ status: "pending", askId: askId(), question: "Question", startedAt: 0 }],
        }}
      />
    ));
  let view = mount();
  const stop = () => view.getByRole<HTMLButtonElement>("button", { name: "Stop side chat answer" });
  try {
    stop().click();
    stop().click();
    expect(cancellations).toHaveBeenCalledOnce();
    await waitForSolid(() => expect(stop().disabled).toBe(true));
    expect(stop().getAttribute("aria-busy")).toBe("true");
    expect(stop().querySelector(".btn__spinner")).not.toBeNull();

    view.unmount();
    view = mount();
    expect(stop().disabled).toBe(true);
    stop().click();
    expect(cancellations).toHaveBeenCalledOnce();

    setAskId("second");
    await waitForSolid(() => expect(stop().disabled).toBe(false));
    stop().click();
    expect(cancellations).toHaveBeenCalledTimes(2);
    await waitForSolid(() => expect(stop().disabled).toBe(true));

    first.reject(new Error("Old cancellation failed"));
    await first.promise.catch(() => undefined);
    expect(stop().disabled).toBe(true);
    expect(showToast).not.toHaveBeenCalled();

    second.reject(new Error("Current cancellation failed"));
    await waitForSolid(() => expect(stop().disabled).toBe(false));
    expect(showToast).toHaveBeenCalledOnce();
    stop().click();
    expect(cancellations).toHaveBeenCalledTimes(3);
    await waitForSolid(() => expect(stop().disabled).toBe(true));
    retry.resolve({});
    await waitForSolid(() => expect(stop().disabled).toBe(false));
  } finally {
    first.resolve({});
    second.resolve({});
    retry.resolve({});
    showToast.mockRestore();
    view.unmount();
  }
});
