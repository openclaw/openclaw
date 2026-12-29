/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createContext } from "../../plugins/plugins-page.test-support.ts";
import { createChatProps } from "../chat-view.test-helpers.ts";
import ChatBrowserSignIn from "./chat-browser-sign-in.tsx";

function mount(
  request: Parameters<typeof createTestGatewayClient>[0],
  recover = () => true,
  savedHistory?: unknown[],
) {
  const sessionKey = "agent:main:chat";
  const client = createTestGatewayClient(request);
  const { gateway, publishEvent } = createApplicationGateway(
    createApplicationGatewaySnapshot({ client, phase: "connected" }),
  );
  const history = [
    {
      role: "toolResult",
      toolCallId: "browser-sign-in",
      toolName: "browser",
      content: "ok",
      details: { browserTab: { target: "host", profile: "managed", targetId: "tab-1" } },
    },
  ];
  const emptyHistory: unknown[] = [];
  const chat = {
    ...createChatProps({ sessionKey }),
    get messages() {
      return savedHistory ?? (recover() ? history : emptyHistory);
    },
  };
  onTestFinished(() => chat.transcript.dispose());
  const provider = createSolidApplicationContextProvider(createContext(gateway));
  const view = mountSolid(() => <ChatBrowserSignIn chat={chat} sessionKey={sessionKey} />, {
    wrapper: provider.wrapper,
  });
  return { view, publishEvent, sessionKey };
}

it("shows the sign-in request when the first status read after notification fails", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ login: null })
    .mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValue({ pendingLoginId: "pending" });
  const { view, publishEvent, sessionKey } = mount(request);
  await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
  publishEvent({ type: "event", event: "plugin.browser.login_requested", payload: sessionKey });
  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Open in browser" })).toBeTruthy(),
  );
});

it("submits credentials directly to /login/form, clears the fields, and dismisses the card", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ pendingLoginId: "pending", site: "example.test", canSubmit: true })
    .mockResolvedValue({ ok: true });
  const { view, sessionKey } = mount(request);
  await waitForSolid(() => expect(view.getByText("Sign in to example.test")).toBeTruthy());
  const username = view.getByLabelText("Username or email") as HTMLInputElement;
  const password = view.getByLabelText("Password") as HTMLInputElement;
  username.value = "member";
  password.value = "test-only";
  view.getByRole("button", { name: "Sign in" }).click();
  await waitForSolid(() => expect(view.queryByLabelText("Password")).toBeNull());
  expect(request.mock.calls[1]).toEqual([
    "browser.request",
    {
      method: "POST",
      path: "/login/form",
      tabScope: { sessionKey },
      body: { id: "pending", username: "member", password: "test-only" },
    },
  ]);
});

it("skips the request without sending anything typed into the card", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ pendingLoginId: "pending", site: "example.test", canSubmit: true })
    .mockResolvedValue({ ok: true });
  const { view, sessionKey } = mount(request);
  await waitForSolid(() => expect(view.getByText("Sign in to example.test")).toBeTruthy());
  const password = view.getByLabelText("Password");
  expect(password.getAttribute("type")).toBe("password");
  if (password instanceof HTMLInputElement) {
    password.value = "test-only";
  }
  view.getByRole("button", { name: "Skip" }).click();
  await waitForSolid(() => expect(view.queryByLabelText("Password")).toBeNull());
  expect(request.mock.calls[1]).toEqual([
    "browser.request",
    { method: "DELETE", path: "/login", tabScope: { sessionKey }, body: { id: "pending" } },
  ]);
});

it("recovers an existing sign-in when browser history arrives after mounting", async () => {
  const [recover, setRecover] = createSignal(false);
  const request = vi.fn().mockResolvedValue({ pendingLoginId: "pending" });
  const { view } = mount(request, recover);
  await waitForSolid(() => expect(request).not.toHaveBeenCalled());
  setRecover(true);
  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Open in browser" })).toBeTruthy(),
  );
  expect(request).toHaveBeenCalledOnce();
});

it("recovers an existing sign-in in a saved Claude Code chat", async () => {
  const request = vi.fn().mockResolvedValue({ pendingLoginId: "pending" });
  const { view } = mount(request, () => true, [
    {
      role: "assistant",
      provider: "claude-cli",
      content: [
        {
          type: "toolcall",
          id: "call-1",
          name: "mcp__openclaw__browser",
          arguments: { action: "requestLogin", target: "host", targetUrl: "https://example.com/" },
        },
        {
          type: "tool_result",
          tool_use_id: "call-1",
          name: "mcp__openclaw__browser",
          content: [{ type: "text", text: '{"status":"login_requested","targetId":"tab-1"}' }],
        },
      ],
    },
  ]);
  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Open in browser" })).toBeTruthy(),
  );
  expect(request).toHaveBeenCalledOnce();
});

it("asks for no sign-in in a chat that never used the browser", async () => {
  const request = vi.fn().mockResolvedValue({ pendingLoginId: "pending" });
  mount(request, () => true, [
    {
      role: "assistant",
      content: [
        {
          type: "toolcall",
          id: "call-1",
          name: "mcp__openclaw__exec",
          arguments: { command: "ls" },
        },
        {
          type: "tool_result",
          tool_use_id: "call-1",
          content: [{ type: "text", text: "ok" }],
        },
      ],
    },
  ]);
  await waitForSolid(() => expect(request).not.toHaveBeenCalled());
});
