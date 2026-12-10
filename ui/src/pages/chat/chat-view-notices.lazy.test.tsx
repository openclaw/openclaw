/* @vitest-environment jsdom */

import { createMemo, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyBrowserAuthRestored } from "../../app/browser-http.ts";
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

it("copies complete redacted diagnostics, retries the notice and recovers a stale failure after auth", async () => {
  content.read
    .mockRejectedValueOnce(
      new Error("Chat details could not load\npassword=synthetic-renderer-secret"),
    )
    .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
    .mockResolvedValueOnce("Recovered notice");
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const message = "Could not load the full prompt. Your draft is unchanged.";
  const view = mountNotices({
    error: message,
    errorDetail: "Request detail with password=synthetic-request-secret",
  });
  await waitForSolid(() =>
    expect(view.container.querySelector(".app-toast__message")?.textContent).toBe(
      "Couldn’t load this panel.",
    ),
  );
  const expected =
    message +
    "\n\nRequest detail with password=[redacted]" +
    "\n\nChat details could not load\npassword=[redacted]";
  expect(view.getByLabelText("Error details").textContent).toBe(expected);
  expect(view.container.textContent).not.toMatch(
    /synthetic-request-secret|synthetic-renderer-secret/,
  );
  view.container.querySelector("summary")!.click();
  view.getByRole("button", { name: "Copy error", exact: true }).click();
  await waitForSolid(() => expect(writeText).toHaveBeenCalledWith(expected));

  view.getByRole("button", { name: "Retry", exact: true }).click();
  await waitForSolid(() =>
    expect(view.container.querySelector(".app-toast__message")?.textContent).toBe(
      "Some interface files could not be downloaded. Check your connection, then reload.",
    ),
  );
  expect(view.getByRole("button", { name: "Reload", exact: true })).not.toBeNull();
  notifyBrowserAuthRestored();
  await waitForSolid(() => expect(view.getByText("Recovered notice")).not.toBeNull());
  expect(view.queryByRole("alert")).toBeNull();
});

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
  await waitForSolid(() => expect(view.container.querySelector(".app-toast")).not.toBeNull());
  const card = view.container.querySelector<HTMLElement>(".app-toast")!;
  const action = view.getByRole("button", { name: "Retry", exact: true });
  action.focus();
  const next: ChatViewNoticesProps = {
    error: "Second request failed.",
    errorDetail: "Replacement request detail",
    diskSpace,
    onDismissError: second,
  };
  view.publish(next);
  await waitForSolid(() => {
    expect(view.getByLabelText("Error details").textContent).toBe(
      "Second request failed.\n\nReplacement request detail\n\nIndependent renderer failure",
    );
    expect(view.container.querySelector(".app-toast")).toBe(card);
    expect(view.getByRole("button", { name: "Retry", exact: true })).toBe(action);
    expect(document.activeElement).toBe(action);
  });
  card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const details = view.container.querySelector<HTMLDetailsElement>(
    "details.lazy-view-error__details",
  )!;
  details.querySelector("summary")!.click();
  expect(details.open).toBe(true);

  const successor = vi.fn(() => view.publish({ diskSpace }));
  view.publish({ ...next, onDismissError: successor });
  flush();
  expect(view.container.querySelector(".app-toast")).toBe(card);
  expect(view.container.querySelector("details.lazy-view-error__details")).toBe(details);
  expect(details.open).toBe(true);
  view.getByRole("button", { name: "Dismiss error", exact: true }).click();
  await waitForSolid(() => {
    expect(view.container.querySelector(".app-toast")).toBeNull();
    expect(view.container.querySelector(".lazy-view-error")).not.toBeNull();
    expect(view.container.querySelector(".lazy-view-error__detail")?.textContent).toBe(
      "Independent renderer failure",
    );
  });

  view.publish({ ...next, onDismissError: successor });
  await waitForSolid(() => expect(view.container.querySelector(".app-toast")).not.toBeNull());
  view.container
    .querySelector<HTMLElement>(".app-toast")!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitForSolid(() => expect(view.container.querySelector(".app-toast")).toBeNull());
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  expect(successor).toHaveBeenCalledTimes(2);
  expect(content.read).toHaveBeenCalledOnce();
});
