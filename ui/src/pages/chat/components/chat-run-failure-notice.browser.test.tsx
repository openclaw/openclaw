import { cleanup, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  CLAUDE_CODE_HOST_LOGIN_PRESENTATION,
  CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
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

it.each([
  ["Run claude auth login on this computer.", "claude auth login"],
  ["Run `openclaw configure` to continue.", "openclaw configure"],
])("renders only the command as code in %s", (description, command) => {
  const { container } = render(() => (
    <ChatRunFailureNotice title="Sign-in failed" description={description} actions={[]} />
  ));
  const body = container.querySelector(".chat-run-failure__description");
  expect(body?.textContent).toBe(description.replaceAll("`", ""));
  expect(body?.querySelector("code")?.textContent).toBe(command);
});

it.each([CLAUDE_CODE_HOST_LOGIN_PRESENTATION, CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION])(
  "offers setup as a button, never an inline hyperlink, in $description",
  ({ title, description }) => {
    const view = render(() => (
      <ChatRunFailureNotice title={title} description={description} actions={[]} />
    ));
    expect(view.queryByRole("link")).toBeNull();
    const guide = view.getByRole("button", { name: "View setup instructions" });
    expect(guide.closest(".chat-run-failure__actions")).not.toBeNull();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      guide.click();
      expect(open.mock.calls[0]?.[0]).toBe(
        "https://docs.openclaw.ai/gateway/cli-backends#separate-claude-configuration",
      );
    } finally {
      open.mockRestore();
    }
    expect(view.getByRole("status").querySelector("code")?.textContent).toBe("claude auth login");
    expect(view.getByRole("status").textContent).toContain(description);
  },
);

it.each([CLAUDE_CODE_HOST_LOGIN_PRESENTATION, CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION])(
  "starts Claude sign-in once and restores manual instructions if launch fails: $description",
  async ({ title, description }) => {
    const launch = Promise.withResolvers<void>();
    const signIn = vi.fn(() => launch.promise);
    const view = render(() => (
      <ChatRunFailureNotice
        title={title}
        description={description}
        onClaudeSignIn={signIn}
        actions={[]}
      />
    ));
    const button = view.getByRole("button", { name: "Sign in to Claude Code" });
    expect(view.queryByRole("link")).toBeNull();
    expect(view.getByRole("status").textContent).not.toContain("claude auth login");
    expect(signIn).not.toHaveBeenCalled();
    button.click();
    button.click();
    expect(signIn).toHaveBeenCalledTimes(1);
    flush();
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.textContent).toBe("Opening sign-in…");
    launch.reject(new Error("private diagnostic"));
    await launch.promise.catch(() => {});
    flush();
    expect(
      view.getByRole("status").querySelector(".chat-run-failure__description")?.textContent,
    ).toBe(`Couldn’t open the sign-in terminal. ${description}`);
    expect(view.getByRole("status").textContent).not.toContain("private diagnostic");
    expect(view.getByRole("status").querySelector("code")?.textContent).toBe("claude auth login");
    expect(
      view.getByRole("button", { name: "View setup instructions" }).hasAttribute("disabled"),
    ).toBe(false);
  },
);

it("keeps sign-in on the paired device instead of starting it on the Gateway", () => {
  const view = render(() => (
    <ChatRunFailureNotice
      {...CLAUDE_CODE_HOST_LOGIN_PRESENTATION}
      remoteClaudeHost={true}
      actions={[]}
    />
  ));
  expect(view.getByRole("status").textContent).toContain("on the paired device");
  expect(view.getByRole("status").querySelector("code")?.textContent).toBe("claude auth login");
  expect(view.queryByRole("button", { name: "Sign in to Claude Code" })).toBeNull();
  expect(view.queryByRole("link")).toBeNull();
});

it("leaves unrelated configuration advice as plain text", () => {
  const description = "Check the Claude configuration before changing your API key.";
  const view = render(() => (
    <ChatRunFailureNotice title="API key rejected" description={description} actions={[]} />
  ));
  expect(view.queryByRole("link")).toBeNull();
  expect(view.getByRole("status").textContent).toContain(description);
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
