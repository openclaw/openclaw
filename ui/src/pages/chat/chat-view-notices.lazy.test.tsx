/* @vitest-environment jsdom */

import { createMemo, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { notifyBrowserAuthRestored } from "../../app/browser-http.ts";
import {
  dispatchPreloadError,
  stubDocumentNavigation,
} from "../../app/stale-chunk-reload.test-support.ts";
import { installStaleChunkReloadListener } from "../../app/stale-chunk-reload.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  renderChatTopbarNotices as ChatTopbarNotices,
  type ChatViewNoticesProps,
} from "./chat-view-notices.tsx";

const content = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string>>(),
}));

// mock-isolation: Fail the optional renderer without loading its rich UI; keep the production topbar fallback.
vi.mock("./chat-view-notices-content.tsx", () => ({
  ChatTopbarNoticesContent: () => {
    const value = createMemo(() => content.read());
    return <>{value()}</>;
  },
}));

beforeEach(() => {
  content.read.mockReset();
});
afterEach(() => {
  cleanupSolid();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mountNotices(initial: ChatViewNoticesProps) {
  let publish!: (props: ChatViewNoticesProps) => void;
  const view = mountSolid(() => {
    const [props, setProps] = createSignal(initial);
    publish = setProps;
    return <ChatTopbarNotices {...props()} />;
  });
  return { ...view, publish };
}

it("keeps request guidance visible and loading diagnostics separate during recovery", async () => {
  content.read
    .mockRejectedValueOnce(
      new Error("Chat details could not load\npassword=synthetic-renderer-secret"),
    )
    .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
    .mockResolvedValueOnce("Recovered notice");
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const message =
    "Couldn’t load the full prompt. Your draft is unchanged. Press the up arrow to try again.";
  const view = mountNotices({
    error: `${message} password=synthetic-summary-secret\nHidden request detail`,
    errorDetail: "Request detail with password=synthetic-request-secret",
  });
  await waitForSolid(() => expect(view.getByText("Couldn’t load this notice.")).not.toBeNull());
  const expected = "Chat details could not load\npassword=[redacted]";
  expect(view.getByLabelText("Error details").textContent).toBe(expected);
  expect(view.getByText(`${message} password=[redacted]`)).not.toBeNull();
  expect(view.container.textContent).not.toMatch(/synthetic-|Hidden request detail/);
  view.container.querySelector("summary")!.click();
  view.getByRole("button", { name: "Copy error" }).click();
  await waitForSolid(() => expect(writeText).toHaveBeenCalledWith(expected));

  view.getByRole("button", { name: "Retry loading notice" }).click();
  await waitForSolid(() =>
    expect(view.getByText("Check your connection, then reload.")).not.toBeNull(),
  );
  expect(view.getByRole("button", { name: "Reload" })).not.toBeNull();
  notifyBrowserAuthRestored();
  await waitForSolid(() => expect(view.getByText("Recovered notice")).not.toBeNull());
  expect(view.queryByRole("alert")).toBeNull();
});

it.each(["automatic", "manual"])(
  "cancels a pending %s reload when the notice closes",
  async (trigger) => {
    const error = new TypeError("Failed to fetch dynamically imported module");
    content.read.mockRejectedValue(error);
    const view = mountNotices({ error: "Request failed", onDismissError: () => view.publish({}) });
    const reload = await waitForSolid(() => view.getByRole("button", { name: "Reload" }));
    const dismiss = view.getByRole("button", { name: "Dismiss error" });
    const replace = stubDocumentNavigation();
    const response = Promise.withResolvers<Response>();
    const probe = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", probe);
    if (trigger === "automatic") {
      onTestFinished(installStaleChunkReloadListener());
      dispatchPreloadError(error);
    } else {
      reload.click();
    }
    expect(probe).toHaveBeenCalledOnce();
    dismiss.click();
    flush();
    expect(reload.isConnected).toBe(false);
    response.resolve(
      new Response(
        '<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO={"buildId":"new-build"};</script>',
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(replace).not.toHaveBeenCalled();
  },
);

it("retains the recovery card across changed requests and dismisses same-copy successors with live callbacks", async () => {
  content.read.mockRejectedValue(new Error("Independent renderer failure"));
  const first = vi.fn();
  const second = vi.fn();
  const diskSpace: NonNullable<ChatViewNoticesProps["diskSpace"]> = {
    status: "warning",
    availableBytes: 400,
    totalBytes: 1_000,
    observedAtMs: 1,
  };
  const view = mountNotices({
    error: "First request failed.",
    errorDetail: "Original request detail",
    diskSpace,
    onDismissError: first,
  });
  const card = await waitForSolid(() => view.getByRole("alert"));
  const action = view.getByRole("button", { name: "Retry loading notice" });
  action.focus();
  const next: ChatViewNoticesProps = {
    error: "Second request failed.",
    errorDetail: "Replacement request detail",
    diskSpace,
    onDismissError: second,
  };
  view.publish(next);
  flush();
  expect(view.getByLabelText("Error details").textContent).toBe("Independent renderer failure");
  expect(view.getByRole("alert")).toBe(card);
  expect(view.getByRole("button", { name: "Retry loading notice" })).toBe(action);
  expect(document.activeElement).toBe(action);
  card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const details = view.container.querySelector<HTMLDetailsElement>(
    "details.lazy-view-error__details",
  )!;
  details.querySelector("summary")!.click();
  expect(details.open).toBe(true);

  const successor = vi.fn(() => view.publish({ diskSpace, onDismissError: first }));
  view.publish({ ...next, onDismissError: successor });
  flush();
  expect(view.getByRole("alert")).toBe(card);
  expect(view.container.querySelector("details.lazy-view-error__details")).toBe(details);
  expect(details.open).toBe(true);
  view.getByRole("button", { name: "Dismiss error" }).click();
  flush();
  expect(view.getByRole("alert")).toBe(card);
  expect(view.queryByRole("button", { name: "Dismiss error" })).toBeNull();
  expect(card.textContent).not.toContain(next.error);
  expect(view.getByText("Couldn’t load this notice.")).not.toBeNull();
  expect(details.open).toBe(true);
  card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  view.publish({ ...next, onDismissError: successor });
  flush();
  card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  expect(successor).toHaveBeenCalledTimes(2);
  expect(content.read).toHaveBeenCalledOnce();
});
