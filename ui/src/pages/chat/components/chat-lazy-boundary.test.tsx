/* @vitest-environment jsdom */
import { createSignal, lazy } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { notifyBrowserAuthRestored } from "../../../app/browser-http.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

it.each([false, true])(
  "isolates a failed lazy region and retries it without replacing the composer (request: %s)",
  async (request) => {
    const retry = createDeferred<{ default: () => string }>();
    const load = vi
      .fn<() => Promise<{ default: () => string }>>()
      .mockRejectedValueOnce(new Error("Chat details could not load"))
      .mockReturnValueOnce(retry.promise);
    const Details = lazy(load);
    const view = mountSolid(() => {
      const [draft, setDraft] = createSignal("Keep this draft");
      return (
        <>
          <input
            aria-label="Message"
            value={draft()}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
          <ChatLazyBoundary
            requestError={
              request
                ? {
                    message: "Could not load the full prompt. Your draft is unchanged.",
                    detail: "Request detail with password=synthetic-request-secret",
                  }
                : undefined
            }
            fallback={<span>Loading details</span>}
          >
            <Details />
          </ChatLazyBoundary>
        </>
      );
    });
    onTestFinished(view.unmount);
    const composer = view.container.querySelector("input")!;
    await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(view.container.textContent).toContain("Chat details could not load");
    if (request) {
      expect(view.container.querySelector(".app-toast__message")?.textContent).toBe(
        "Couldn’t load this panel.",
      );
      expect(view.container.querySelector(".app-toast__message")?.textContent).not.toMatch(
        /prompt|ArrowUp|connection|offline/i,
      );
      expect(view.container.querySelector("details")?.textContent).toContain(
        "Could not load the full prompt. Your draft is unchanged.",
      );
      expect(view.container.querySelector("details")?.textContent).toContain("Request detail");
      expect(view.container.querySelector("details")?.textContent).not.toContain(
        "synthetic-request-secret",
      );
    }
    composer.value = "Still editable";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    view.container
      .querySelector<HTMLButtonElement>(
        request ? ".app-toast__action" : ".lazy-view-error__action",
      )!
      .click();
    await waitForSolid(() => expect(load).toHaveBeenCalledTimes(2));
    expect(view.container.querySelector("input")).toBe(composer);
    expect(composer.value).toBe("Still editable");
    retry.resolve({ default: () => "Recovered details" });
    await waitForSolid(() => expect(view.container.textContent).toContain("Recovered details"));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.querySelector("input")).toBe(composer);
  },
);

it.each([false, true])(
  "retries a failed chunk import in place when browser auth is restored (request: %s)",
  async (request) => {
    const load = vi
      .fn<() => Promise<{ default: () => string }>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValueOnce({ default: () => "Recovered after auth" });
    const Details = lazy(load);
    const view = mountSolid(() => (
      <ChatLazyBoundary
        requestError={
          request
            ? { message: "Could not load the full prompt. Your draft is unchanged." }
            : undefined
        }
        fallback={<span>Loading details</span>}
      >
        <Details />
      </ChatLazyBoundary>
    ));
    onTestFinished(view.unmount);
    await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(load).toHaveBeenCalledOnce();
    if (request) {
      expect(view.container.querySelector(".app-toast__message")?.textContent).toBe(
        "Some interface files could not be downloaded. Check your connection, then reload.",
      );
      expect(view.container.querySelector(".app-toast__message")?.textContent).not.toMatch(
        /prompt|ArrowUp/i,
      );
    }
    notifyBrowserAuthRestored();
    await waitForSolid(() => expect(view.container.textContent).toContain("Recovered after auth"));
    expect(load).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  },
);

it("does not retry non-chunk errors when browser auth is restored", async () => {
  const load = vi
    .fn<() => Promise<{ default: () => string }>>()
    .mockRejectedValueOnce(new Error("Unexpected render bug"));
  const Details = lazy(load);
  const view = mountSolid(() => (
    <ChatLazyBoundary fallback={<span>Loading details</span>}>
      <Details />
    </ChatLazyBoundary>
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  notifyBrowserAuthRestored();
  await Promise.resolve();
  expect(load).toHaveBeenCalledOnce();
  expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
});

it("retries ChatImportBoundary automatically when browser auth is restored", async () => {
  const load = vi
    .fn<() => Promise<{ default: () => string }>>()
    .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
    .mockResolvedValueOnce({ default: () => "Recovered tool card" });
  const ToolBody = lazy(load);
  const view = mountSolid(() => (
    <ChatImportBoundary
      identity={["session-1", "msg-1", "tool-1"]}
      fallback={() => <span>Loading tool</span>}
    >
      <ToolBody />
    </ChatImportBoundary>
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  expect(load).toHaveBeenCalledOnce();
  notifyBrowserAuthRestored();
  await waitForSolid(() => expect(view.container.textContent).toContain("Recovered tool card"));
  expect(load).toHaveBeenCalledTimes(2);
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});
