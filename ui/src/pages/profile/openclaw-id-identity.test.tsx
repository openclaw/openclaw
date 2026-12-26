/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { within } from "@solidjs/testing-library";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { OpenClawIdIdentity } from "./openclaw-id-identity.tsx";
import { createConnectedContext } from "./profile-page.test-support.tsx";

afterEach(cleanupSolid);

function status(accountSignIn: "popup" | "device" | null, state = "on") {
  return {
    status: { state },
    link: { linked: true, hostname: "studio-e61zr.crabd.xyz" },
    channel: null,
    accountSignIn,
    services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
  };
}

function mount(request: GatewayRequestHandler, enabled = true) {
  const harness = createConnectedContext(request);
  const { context } = harness;
  context.config.current.openclawIdEnabled = enabled;
  const view = mountSolid(() => <OpenClawIdIdentity />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
  return { ...view, harness };
}

it("shows the linked account with its claw role and unlinks it", async () => {
  let linked: Array<{ email: string; owner: boolean }> = [{ email: "josh@id.test", owner: true }];
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "openclawId.status") {
      return status("device");
    }
    if (asOptionalRecord(params)?.action === "unlink") {
      linked = [];
      return { unlinked: true };
    }
    return { linked };
  });
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("josh@id.test · Owner of studio"),
  );
  view.getByText("Unlink").click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  expect(request).toHaveBeenCalledWith("openclawId.account", { action: "unlink" });
  expect(view.getByText("Link")).toBeDefined();
});

it("shows an existing link without offering mutations over the tunnel", async () => {
  const request = vi.fn(async (method: string) =>
    method === "openclawId.status"
      ? { ...status(null), channel: "tunnel" }
      : { linked: [{ email: "josh@id.test", owner: true }] },
  );
  const view = mount(request);
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("josh@id.test · Owner of studio"),
  );
  expect(view.queryByText("Unlink")).toBeNull();
  expect(view.queryByText("Link")).toBeNull();
  expect(view.container.textContent).not.toContain("Link over a personal sign-in");
});

it.each([
  ["the claw's own computer (popup sign-in)", status("popup")],
  ["a connection without a personal sign-in", status(null)],
])("says where linking works on %s, without a Link action", async (_name, current) => {
  const request = vi.fn(async (method: string) =>
    method === "openclawId.status" ? current : { linked: [] },
  );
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
    throw gatewayRequestError("INVALID_REQUEST", "Personal connection required", {
      details: { code: "not_personal_connection" },
    });
  });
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
  );
  const view = mount(request);
  await waitForSolid(() => expect(request).toHaveBeenCalledWith("openclawId.status", {}));
  await waitForSolid(() => expect(view.container.textContent).not.toContain("OpenClaw ID"));
  expect(request).not.toHaveBeenCalledWith("openclawId.account", expect.anything());

  const offline = vi.fn<GatewayRequestHandler>();
  const hidden = mount(offline, false);
  await Promise.resolve();
  expect(hidden.container.textContent).not.toContain("OpenClaw ID");
  expect(offline).not.toHaveBeenCalled();
});

it("does not request account details after leaving Profile during a status read", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof status>>();
  const request = vi.fn<GatewayRequestHandler>().mockReturnValue(pending.promise);
  const view = mount(request);
  await waitForSolid(() => expect(request).toHaveBeenCalledWith("openclawId.status", {}));
  view.unmount();
  pending.resolve(status(null));
  await pending.promise;
  await Promise.resolve();
  expect(request).not.toHaveBeenCalledWith("openclawId.account", expect.anything());
});

it("reads the replacement connection while the previous status is still pending", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof status>>();
  const previous = vi.fn<GatewayRequestHandler>().mockReturnValue(pending.promise);
  const view = mount(previous);
  await waitForSolid(() => expect(previous).toHaveBeenCalledWith("openclawId.status", {}));
  view.harness.emitSnapshot({
    client: createTestGatewayClient(async (method) =>
      method === "openclawId.status"
        ? status(null)
        : { linked: [{ email: "member@example.test", owner: false }] },
    ),
  });
  await waitForSolid(() => expect(view.container.textContent).toContain("member@example.test"));
  pending.resolve(status(null));
  await pending.promise;
  await Promise.resolve();
  expect(previous).not.toHaveBeenCalledWith("openclawId.account", expect.anything());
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
  });
  const view = mount(request);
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

it("opens Link without sidebar notifications and closes it on Cancel or unmount", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "openclawId.status") {
      return status("device");
    }
    if (asOptionalRecord(params)?.action === "device_begin") {
      return {
        state: "fixture",
        userCode: "DEMO-ONLY",
        verificationUri: "https://id.example.test/device",
        verificationUriComplete: null,
        expiresAt: Date.now() + 600_000,
        interval: 5,
      };
    }
    return { linked: [] };
  });
  const view = mount(request);
  const link = () => view.getByRole("button", { name: "Link OpenClaw ID" });
  const open = async () => {
    await waitForSolid(() => expect(link().hasAttribute("disabled")).toBe(false));
    link().click();
    await waitForSolid(() => expect(document.body.textContent).toContain("DEMO-ONLY"));
  };
  const expectPollingStopped = async () => {
    await vi.advanceTimersByTimeAsync(5_001);
    expect(request).not.toHaveBeenCalledWith(
      "openclawId.account",
      expect.objectContaining({ action: "device_poll" }),
    );
  };
  await open();
  expect(request).toHaveBeenCalledWith("openclawId.account", { action: "device_begin" });
  within(document.body).getByRole("button", { name: "Cancel" }).click();
  await waitForSolid(() => expect(document.body.textContent).not.toContain("DEMO-ONLY"));
  await expectPollingStopped();
  await open();
  view.unmount();
  expect(document.body.textContent).not.toContain("DEMO-ONLY");
  await expectPollingStopped();
});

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
    .fn<GatewayRequestHandler>()
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "linked_elsewhere" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "linked" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [{ email: "person@example.test", owner: false }] });
  const view = mount(request);
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  const error = view.container.querySelector('[role="alert"]')?.textContent;
  expect.soft(error).toContain("Unlink it from that profile first.");
  expect.soft(error).toContain("If both profiles belong to you, an admin can merge them instead.");
  await waitForSolid(() => expect(view.getByText("Link").hasAttribute("disabled")).toBe(false));
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.queryByText("Unlink")).not.toBeNull());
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
    .fn<GatewayRequestHandler>()
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] })
    .mockResolvedValueOnce({ link: "link_approval_required" })
    .mockResolvedValueOnce(status("device"))
    .mockResolvedValueOnce({ linked: [] });
  const view = mount(request);
  await waitForSolid(() => expect(view.container.textContent).toContain("Not linked"));
  expect(view.getByRole("button", { name: "Link OpenClaw ID" })).toBeDefined();
  expect(view.container.textContent).toContain("same verified email as this sign-in");
  view.getByText("Link").click();
  await waitForSolid(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "You can link this OpenClaw ID yourself only if its verified email matches the email you signed in with. Otherwise, ask a Claw owner to invite it to your profile and approve your request in People.",
  );
});
