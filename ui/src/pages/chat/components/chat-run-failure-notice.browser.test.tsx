import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { ChatRunFailureNotice } from "./chat-run-failure-notice.tsx";

afterEach(cleanup);

it("tabs past inline failures and reaches only the admitted recovery in the card", async () => {
  const onRetry = vi.fn();
  const view = render(() => (
    <>
      <button type="button">Before</button>
      <ChatRunFailureNotice curatedTitle="The session ended before the reply was saved." />
      <ChatRunFailureNotice
        presentation={{
          title: "The reply stopped.",
          details: "Synthetic diagnostic that must not be mounted",
          recoveries: ["retry"],
        }}
        onRetry={onRetry}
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
    await expect.element(icons[0]!).toBeVisible();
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
