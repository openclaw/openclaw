import { cleanup, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  CLAUDE_CODE_HOST_LOGIN_PRESENTATION,
  CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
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
  "explains browser approval only for an eligible card: $description",
  async ({ title, description }) => {
    const readTarget = vi.fn(() => undefined);
    const view = render(() => (
      <ChatRunFailureNotice
        title={title}
        description={description}
        readClaudeSignInTarget={readTarget}
        actions={[]}
      />
    ));
    const button = await view.findByRole("button", { name: "Sign in to Claude Code" });
    expect(view.getByRole("status").textContent).toContain("in your browser");
    expect(view.getByRole("status").textContent).not.toMatch(/terminal|claude auth login/);
    expect(view.queryByRole("link")).toBeNull();
    expect(readTarget).not.toHaveBeenCalled();
    button.click();
    expect(readTarget).toHaveBeenCalledOnce();
    expect(view.queryByRole("dialog")).toBeNull();
  },
);

it("closes only this private wizard input when the conversation is parked", async () => {
  const [presented, setPresented] = createSignal(true);
  const close = vi.fn();
  const client = createTestGatewayClient((method, params) => {
    if (method === "wizard.next") {
      return {
        done: false,
        status: "running",
        step: { id: "code", type: "text", sensitive: true, message: "Private sign-in code" },
      };
    }
    if (method === "wizard.cancel") {
      close(params);
    }
    return { done: false, status: "running" };
  });
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    const view = render(() => (
      <ContentPresentation value={presented}>
        <ChatRunFailureNotice
          {...CLAUDE_CODE_HOST_LOGIN_PRESENTATION}
          readClaudeSignInTarget={() => ({ client, agentId: "main" })}
          actions={[]}
        />
      </ContentPresentation>
    ));
    (await view.findByRole("button", { name: "Sign in to Claude Code" })).click();
    await expect.element(page.getByLabelText("Private sign-in code")).toBeVisible();
    setPresented(false);
    await vi.waitFor(() =>
      expect(close).toHaveBeenCalledExactlyOnceWith({
        sessionId: expect.any(String),
        closeInput: true,
      }),
    );
    await expect.element(page.getByLabelText("Private sign-in code")).not.toBeInTheDocument();
    expect(document.querySelector(".model-setup-wizard")).toBeNull();
  } finally {
    open.mockRestore();
  }
});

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

it("keeps a typed, host-specific manual receipt manual even when Gateway can sign in", () => {
  const readTarget = vi.fn(() => undefined);
  const description = "Sign in on the paired computer, then return to Chat.";
  const view = render(() => (
    <ChatRunFailureNotice
      title={CLAUDE_CODE_HOST_LOGIN_PRESENTATION.title}
      description={description}
      details="private diagnostic"
      claudeAuthFailure
      readClaudeSignInTarget={readTarget}
      actions={[]}
    />
  ));
  expect(view.getByRole("status").textContent).toContain(description);
  expect(view.getByRole("status").textContent).not.toContain("private diagnostic");
  expect(view.getByRole("button", { name: "View setup instructions" })).toBeDefined();
  expect(view.queryByRole("button", { name: "Sign in to Claude Code" })).toBeNull();
  expect(view.queryByRole("link")).toBeNull();
  expect(readTarget).not.toHaveBeenCalled();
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
