import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ChatRunFailureNotice } from "./chat-run-failure-notice.tsx";

afterEach(cleanup);

it.each([
  { title: "a".repeat(80), extra: "!" },
  { title: "a".repeat(79) + "👩🏽‍💻", extra: "é" },
])("moves an overlong card title into the body intact ($extra)", ({ title, extra }) => {
  const onRetry = vi.fn();
  const description = "Your earlier reply is still here.";
  const view = render(() => (
    <>
      <ChatRunFailureNotice title={title} description={description} actions={[]} />
      <ChatRunFailureNotice
        title={title + extra}
        description={description}
        actions={[{ id: "retry", run: onRetry }]}
      />
    </>
  ));
  const [atLimit, overLimit] = view.getAllByRole("status");
  expect(atLimit?.querySelector(".chat-run-failure__title")?.textContent).toBe(title);
  expect(atLimit?.querySelector(".chat-run-failure__description")?.textContent).toBe(description);
  expect(overLimit?.querySelector(".chat-run-failure__title")?.textContent).toBe(
    "Couldn’t finish this reply",
  );
  expect(view.getByText(title + extra, { exact: true }).tagName).toBe("P");
  expect(overLimit?.textContent).toContain(description);
  view.getByRole("button", { name: "Try again" }).click();
  expect(onRetry).toHaveBeenCalledOnce();
});

it("bounds a title-only failure without admitting card controls", () => {
  const title = "a".repeat(81);
  const view = render(() => (
    <ChatRunFailureNotice title={title} actions={[{ id: "retry", run: vi.fn() }]} />
  ));
  const notice = view.getByRole("status");
  expect(notice.querySelector(".chat-run-failure__title")?.textContent).toBe(
    "Couldn’t finish this reply",
  );
  expect(view.getByText(title, { exact: true }).tagName).toBe("P");
  expect(notice.matches(".chat-run-failure--card")).toBe(false);
  expect(view.queryByRole("button")).toBeNull();
});

it("tabs past inline failures and reaches only the admitted recovery in the card", async () => {
  const onRetry = vi.fn();
  const view = render(() => (
    <>
      <button type="button">Before</button>
      <ChatRunFailureNotice
        title="The session ended before the reply was saved."
        actions={[{ id: "retry", run: onRetry }]}
      />
      <ChatRunFailureNotice
        title="The reply stopped."
        description="Your earlier reply is still here."
        actions={[{ id: "retry", run: onRetry }]}
      />
      <button type="button">After</button>
    </>
  ));
  const before = view.getByRole("button", { name: "Before" });
  const retry = view.getByRole("button", { name: "Try again" });
  const after = view.getByRole("button", { name: "After" });
  const notices = view.getAllByRole("status");
  expect(notices).toHaveLength(2);
  for (const notice of notices) {
    const icons = notice.querySelectorAll('.chat-run-failure__heading > svg[aria-hidden="true"]');
    expect(icons).toHaveLength(1);
    for (const icon of icons) {
      await expect.element(page.elementLocator(icon)).toBeVisible();
    }
  }
  expect(retry.childElementCount).toBe(0);
  expect(view.container.textContent).not.toContain("Synthetic diagnostic");
  before.focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(retry);
  await userEvent.keyboard("{Enter}");
  expect(onRetry).toHaveBeenCalledOnce();
  await userEvent.tab();
  expect(document.activeElement).toBe(after);
});
