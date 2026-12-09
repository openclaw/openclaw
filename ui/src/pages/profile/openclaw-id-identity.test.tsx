/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { OpenClawIdIdentity } from "./openclaw-id-identity.tsx";
import { createConnectedContext } from "./profile-page.test-support.tsx";

let stopFeature: () => void;
beforeEach(() => {
  stopFeature = startOpenClawIdFeatureLifetime();
});
afterEach(() => {
  stopFeature();
  cleanupSolid();
});

function status(accountSignIn: "popup" | "device" | null, state = "on") {
  return {
    status: { state },
    link: { linked: true, hostname: "studio-e61zr.crabd.xyz" },
    channel: null,
    accountSignIn,
    services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
  };
}

function mount(request: GatewayBrowserClient["request"]) {
  const { context } = createConnectedContext(request);
  return mountSolid(() => <OpenClawIdIdentity />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
}

it("shows the linked account with its claw role and unlinks it", async () => {
  let linked: Array<{ email: string; owner: boolean }> = [{ email: "josh@id.test", owner: true }];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "openclawId.status") {
      return status("device");
    }
    if (params?.action === "unlink") {
      linked = [];
      return { unlinked: true };
    }
    return { linked };
  }) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("josh@id.test · Owner of studio"),
  );
  expect(view.container.textContent).toContain("does not revoke device access");
  expect(view.container.textContent).toContain("Owner devices reconnect as Shared owner");
  expect(view.container.textContent).toContain("Signed-in devices");
  view.getByRole("button", { name: "Remove profile association" }).click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  expect(request).toHaveBeenCalledWith("openclawId.account", { action: "unlink" });
  expect(view.getByText("Link")).toBeDefined();
});

it("shows an existing link without offering mutations over the tunnel", async () => {
  const request = vi.fn(async (method: string) =>
    method === "openclawId.status"
      ? { ...status(null), channel: "tunnel" }
      : { linked: [{ email: "josh@id.test", owner: true }] },
  ) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("josh@id.test · Owner of studio"),
  );
  expect(view.queryByText("Remove profile association")).toBeNull();
  expect(view.queryByText("Link")).toBeNull();
  expect(view.container.textContent).not.toContain("Link over a personal sign-in");
});

it.each([
  ["the claw's own computer (popup sign-in)", status("popup")],
  ["a connection without a personal sign-in", status(null)],
])("says where linking works on %s, without a Link action", async (_name, current) => {
  const request = vi.fn(async (method: string) =>
    method === "openclawId.status" ? current : { linked: [] },
  ) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("Link over a personal sign-in"),
  );
  expect(view.queryByText("Link")).toBeNull();
  expect(request).toHaveBeenCalledWith("openclawId.account", { action: "link_status" });
});

it("keeps personal-sign-in guidance when the Gateway refuses a shared connection", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "openclawId.status") {
      return status(null);
    }
    throw new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "Personal connection required",
      details: { code: "not_personal_connection" },
    });
  }) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("Link over a personal sign-in"),
  );
  expect(view.queryByText("Retry")).toBeNull();
  expect(view.queryByText("Link")).toBeNull();
});

it("is absent while the Labs switch is off", async () => {
  const request = vi.fn(async (method: string) =>
    method === "openclawId.status" ? status("device", "off") : { linked: [] },
  ) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  await waitForSolid(() => expect(request).toHaveBeenCalledWith("openclawId.status", {}));
  await waitForSolid(() => expect(view.container.textContent).not.toContain("OpenClaw ID"));
  expect(request).not.toHaveBeenCalledWith("openclawId.account", expect.anything());

  stopFeature();
  const offline = vi.fn() as unknown as GatewayBrowserClient["request"];
  const hidden = mount(offline);
  await Promise.resolve();
  expect(hidden.container.textContent).not.toContain("OpenClaw ID");
  expect(offline).not.toHaveBeenCalled();
});

it("holds the row's place while loading and retries a failed load", async () => {
  let failStatus = true;
  let releaseStatus: () => void = () => {};
  const statusGate = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  const request = vi.fn(async (method: string) => {
    if (method === "openclawId.status") {
      await statusGate;
      if (failStatus) {
        throw new Error("gateway unavailable");
      }
      return status("device");
    }
    return { linked: [] };
  }) as unknown as GatewayBrowserClient["request"];
  const view = mount(request);
  // The row is present from first paint, before the Gateway answers.
  expect(view.container.textContent).toContain("OpenClaw ID");
  expect(view.container.textContent).toContain("Loading");
  releaseStatus();
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("Couldn’t load your OpenClaw ID link."),
  );
  failStatus = false;
  view.getByText("Retry").click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  expect(view.getByText("Link")).toBeDefined();
});

// This browser holds an OpenClaw ID sign-in, so Link uses link_held first.
function holdSignIn() {
  const storageKey = "openclaw.openclawId.account";
  const account = JSON.stringify({
    idToken: "fixture-only-token",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  localStorage.setItem(storageKey, account);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: account }));
  onTestFinished(() => {
    localStorage.removeItem(storageKey);
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: null }));
  });
}

it("offers supported conflict recovery without merging profiles and clears the error after a later link", async () => {
  holdSignIn();
  const request = vi
    .fn<GatewayBrowserClient["request"]>()
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "linked_elsewhere" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "linked" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [{ email: "person@example.test", owner: false }] });
  const client = createTestGatewayClient(request);
  const view = mount(client.request.bind(client));
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  const error = view.container.querySelector('[role="alert"]')?.textContent;
  expect.soft(error).toContain("Unlink it from that profile first.");
  expect.soft(error).toContain("If both profiles belong to you, an admin can merge them instead.");
  await waitForSolid(() => expect(view.getByText("Link").hasAttribute("disabled")).toBe(false));
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.queryByText("Remove profile association")).not.toBeNull());
  expect(view.container.textContent).toContain("does not revoke device access");
  expect(view.container.textContent).not.toContain("Owner devices reconnect as Shared owner");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(request).toHaveBeenCalledWith("openclawId.account", {
    action: "link_held",
    idToken: "fixture-only-token",
  });
  expect(request).not.toHaveBeenCalledWith("users.merge", expect.anything());
  expect(request).not.toHaveBeenCalledWith("openclawId.account", { action: "unlink" });
});

it("explains when self-linking requires a Claw owner's approval", async () => {
  holdSignIn();
  const request = vi
    .fn<GatewayBrowserClient["request"]>()
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "link_approval_required" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] });
  const client = createTestGatewayClient(request);
  const view = mount(client.request.bind(client));
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  // The row says when Link links and how a first link is made otherwise.
  expect(view.getByRole("button", { name: "Link OpenClaw ID" })).toBeDefined();
  expect(view.container.textContent).toContain("same verified email as this sign-in");
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "You can link this OpenClaw ID yourself only if its verified email matches the email you signed in with. Otherwise, ask a Claw owner to invite it to your profile and approve your request in People.",
  );
});
