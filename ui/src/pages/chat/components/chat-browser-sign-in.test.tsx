/* @vitest-environment jsdom */
import { webcrypto } from "node:crypto";
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { BrowserSignIn } from "./chat-browser-sign-in.tsx";

function mount(request: Parameters<typeof createTestGatewayClient>[0], recover = () => true) {
  const sessionKey = "agent:main:chat";
  const client = createTestGatewayClient(request);
  const { gateway, publishEvent } = createApplicationGateway(
    createApplicationGatewaySnapshot({ client, phase: "connected" }),
  );
  const view = mountSolid(() => (
    <BrowserSignIn client={client} source={gateway} sessionKey={sessionKey} recover={recover()} />
  ));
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

it("keeps a failed cancellation available to retry when chat reopens", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ pendingCancellationId: "closed" })
    .mockRejectedValueOnce(new Error("Could not deliver cancellation"))
    .mockResolvedValue({ ok: true });
  const { view, sessionKey } = mount(request);
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("browser.request", {
      method: "DELETE",
      path: "/login",
      tabScope: { sessionKey },
      body: { id: "closed" },
    }),
  );
  const retry = await waitForSolid(() => view.getByRole("button", { name: "Retry" }));
  expect(view.queryByRole("button", { name: "Open in browser" })).toBeNull();
  retry.click();
  await waitForSolid(() => expect(view.queryByRole("button", { name: "Retry" })).toBeNull());
  expect(request.mock.calls[2]).toEqual(request.mock.calls[1]);
});

it("skips the request without sending anything typed into the card", async ({ onTestFinished }) => {
  vi.stubGlobal("crypto", webcrypto);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce({ pendingLoginId: "pending", site: "example.test", publicKey: "unused" })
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
