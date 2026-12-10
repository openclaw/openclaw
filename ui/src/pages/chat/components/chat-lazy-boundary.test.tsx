/* @vitest-environment jsdom */
import { createSignal, lazy } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { notifyBrowserAuthRestored } from "../../../app/browser-http.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

function renderFailure(error: () => unknown, stale: () => boolean, retry: () => void) {
  return (
    <section role="alert">
      <p>{String(error())}</p>
      <button type="button" onClick={retry}>
        {stale() ? "Reload slot" : "Retry slot"}
      </button>
    </section>
  );
}

it.each([false, true])(
  "isolates a failed lazy region and retries it without replacing the composer (custom presentation: %s)",
  async (custom) => {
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
            renderError={custom ? renderFailure : undefined}
            errorContent={<span>Independent status context</span>}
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
    expect(view.container.textContent).toContain("Independent status context");
    composer.value = "Still editable";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    if (custom) {
      view.getByRole("button", { name: "Retry slot" }).click();
    } else {
      view.container.querySelector<HTMLButtonElement>(".lazy-view-error__action")!.click();
    }
    await waitForSolid(() => expect(load).toHaveBeenCalledTimes(2));
    expect(view.container.querySelector("input")).toBe(composer);
    expect(composer.value).toBe("Still editable");
    retry.resolve({ default: () => "Recovered details" });
    await waitForSolid(() => expect(view.container.textContent).toContain("Recovered details"));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.textContent).not.toContain("Independent status context");
    expect(view.container.querySelector("input")).toBe(composer);
  },
);

it.each([false, true])(
  "retries a failed chunk import in place when browser auth is restored (custom presentation: %s)",
  async (custom) => {
    const load = vi
      .fn<() => Promise<{ default: () => string }>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValueOnce({ default: () => "Recovered after auth" });
    const Details = lazy(load);
    const view = mountSolid(() => (
      <ChatLazyBoundary
        renderError={custom ? renderFailure : undefined}
        fallback={<span>Loading details</span>}
      >
        <Details />
      </ChatLazyBoundary>
    ));
    onTestFinished(view.unmount);
    await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(load).toHaveBeenCalledOnce();
    if (custom) {
      expect(view.getByRole("button", { name: "Reload slot" })).not.toBeNull();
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
