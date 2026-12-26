/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import * as chunks from "../../app/stale-chunk-reload.ts";
import * as clipboard from "../../lib/clipboard.ts";
import * as downloads from "../../lib/download.ts";
import * as account from "../../lib/openclaw-id/account.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import * as ownerKit from "../../lib/openclaw-id/owner-kit-provider.ts";
import * as setup from "../../lib/openclaw-id/remote-setup.ts";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import * as toast from "../../lib/toast.ts";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import * as confirm from "../confirm-dialog.ts";
import * as deviceSignIn from "./device-sign-in-dialog.tsx";
import { OpenClawIdNotifications } from "./notifications.tsx";
import { remoteSetupAction } from "./remote-setup-banner.tsx";
import { showRemoteSetupDialog } from "./remote-setup-dialog.tsx";
let finish: () => void;
const hostname = "studio.example.test";
const bindingDigest = "A".repeat(43);
const kitCode = `OCK2-${Array.from({ length: 14 }, () => "ABCD").join("-")}`;
const subject = { accountId: "owner", clawId: "next" };
function mockPrepared(expiresAtMs: number, prove: () => Promise<string> = async () => "proof") {
  const approve = vi.fn(async () => ({ bindingDigest, expiresAtMs, prove }));
  vi.spyOn(setup, "prepareRemoteSetup").mockResolvedValue({
    kit: kitCode,
    subject,
    hostname,
    kitId: "KITID0123456",
    approve,
  });
  return approve;
}
const first: OpenClawIdStatusResult = {
  channel: "local_operator",
  accountSignIn: "popup",
  remoteAccessSetup: "local",
  owner: true,
  link: { linked: false },
  protocol: { active: null, offered: "v2" },
  services: {
    issuerUrl: "https://issuer.example.test",
    discoveryUrl: "https://discovery.example.test",
    loaderDomain: "example.test",
  },
  status: { state: "on" },
};
const active: OpenClawIdStatusResult = {
  ...first,
  link: { linked: true, version: 2, clawId: "next", hostname },
  protocol: { active: "v2", offered: "v2" },
};
const pendingSetup = {
  ...first,
  protocol: active.protocol,
  pendingSetup: { hostname, bindingDigest },
};
const discoveryUnavailable = {
  code: "INVALID_REQUEST",
  details: { code: "setup_refused", step: "discovery_confirm", httpStatus: 404 },
  message: "Private server diagnostic",
};
function upgrade(
  state: NonNullable<OpenClawIdStatusResult["upgrade"]>["state"],
): OpenClawIdStatusResult {
  return {
    ...first,
    protocol: { active: "v1", offered: "v2" },
    link: { linked: true, hostname },
    upgrade: {
      state,
      hostname,
      members:
        state === "failed"
          ? undefined
          : [
              { accountId: "morgan", label: "Morgan", role: "operator" },
              { accountId: "sam", label: "Sam", role: "reader" },
            ],
      impact: { ownerDevices: 1, members: 2, nodes: 3, pendingInvites: 4, automations: null },
      reason: state === "failed" ? "Check Discovery" : undefined,
    },
  };
}
beforeEach(() => {
  finish = startOpenClawIdFeatureLifetime();
  vi.spyOn(account, "signInWithOpenClawId").mockResolvedValue({
    sub: "owner",
    idToken: "fresh",
    email: null,
    name: null,
    exp: Date.now() / 1000 + 360,
  });
  vi.spyOn(account, "requestOpenClawIdLinkCode").mockResolvedValue("new-code");
  vi.spyOn(account, "guardOpenClawIdAccount").mockReturnValue(() => {});
  vi.spyOn(ownerKit, "openOwnerKitProvider").mockResolvedValue({
    provider: { derive: vi.fn() },
  });
});
afterEach(() => {
  finish();
  cleanupSolid();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function mountUpgrade(
  state: "available" | "unavailable",
  status: OpenClawIdStatusResult = upgrade(state),
) {
  const request = vi.fn(async (method?: string) =>
    method === "openclawId.formerPeople"
      ? { ownerDevices: [], members: [], nodes: [], pendingInvites: 0 }
      : status,
  );
  const h = createGatewayHarness(createTestGatewayClient(request));
  const context = createContext(h.gateway, createSessions("main", []));
  const view = mountSolid(() => <OpenClawIdNotifications />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
  return { h, view, request };
}
it("leaves an interrupted upgrade on the banner when Discovery lacks v2", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  sessionStorage.setItem(`openclaw.remoteUpgrade.${hostname}`, "1");
  const loadDialog = vi.spyOn(chunks, "retryControlUiImport");
  mountUpgrade("unavailable");
  await shows("Upgrade remote access");
  expect(loadDialog).not.toHaveBeenCalled();
});
it.each(["unmount", "reconnect"])("retires a held dialog import on %s", async (change) => {
  const { h, view, request } = mountUpgrade("available");
  await waitForSolid(() => expect(remoteSetupAction(h.gateway)).toBeTruthy());
  const held = Promise.withResolvers<{ showRemoteSetupDialog: typeof showRemoteSetupDialog }>();
  vi.spyOn(chunks, "retryControlUiImport").mockReturnValueOnce(held.promise);
  const pending = remoteSetupAction(h.gateway)!.open();
  if (change === "unmount") {
    view.unmount();
  } else {
    h.update({ phase: "reconnecting" });
    flush();
  }
  expect(remoteSetupAction(h.gateway)).toBeUndefined();
  if (change === "reconnect") {
    h.update({ phase: "connected" });
    await waitForSolid(() => expect(remoteSetupAction(h.gateway)).toBeTruthy());
  }
  const show = vi.fn<typeof showRemoteSetupDialog>().mockResolvedValue(false);
  request.mockClear();
  held.resolve({ showRemoteSetupDialog: show });
  await pending;
  expect(show).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
const shows = (text: string) =>
  waitForSolid(() => expect(document.body.textContent).toContain(text));
async function click(label: string) {
  const button = () =>
    [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  await waitForSolid(() => expect(button()?.disabled).toBe(false));
  button()?.click();
  flush();
}
function redeemed(kind: string, inviteId: string, label: string) {
  const target =
    kind === "member"
      ? { role: "member", accountId: label, label: "Laptop" }
      : { role: "node", description: { display_name: "New name" } };
  return {
    inviteId,
    kind,
    label,
    pending: { code: "ABCD-2345", request: { inviteId, target } },
    expiresAtMs: Date.now() + 60_000,
  };
}
function open(
  status: OpenClawIdStatusResult,
  next = active,
  initialPeople: setup.FormerPeople | null = null,
  inventory?: Promise<{ jobs: [] }>,
) {
  let people = initialPeople;
  const invites: ({ inviteId: string } | ReturnType<typeof redeemed>)[] = [];
  let pending: unknown = null;
  const request = vi.fn(async (method, params) => {
    if (method === "openclawId.enrollment.pending") {
      return { pending };
    }
    if (method === "openclawId.enrollment.approve") {
      pending = null;
      return { ok: true };
    }
    if (method === "openclawId.status") {
      return next;
    }
    if (method === "openclawId.formerPeople") {
      return params.dismiss ? null : people;
    }
    if (method === "openclawId.membership") {
      if (params.action !== "list") {
        invites.push({ inviteId: invites.length ? "two" : "one" });
      }
      return params.action === "list"
        ? {
            clawId: "next",
            role: "owner",
            revision: 2,
            digest: "rev",
            invites,
            roles: [{ defined: true, name: "operator", admin: false }],
          }
        : {
            inviteId: invites.at(-1)!.inviteId,
            url: "https://studio.example.test/join",
            version: "1",
            discoveryUrl: "https://discovery.example.test",
          };
    }
    if (method === "cron.listSuspended") {
      return (
        inventory ?? {
          jobs: [{ id: "one", name: "Morning digest", revision: "rev1", wasEnabled: true }],
        }
      );
    }
    if (method === "cron.reauthorize") {
      return { restored: [{ id: "one", enabled: true }], skipped: [] };
    }
    if (params.action === "check_name") {
      return { hostname, available: true };
    }
    if (params.action === "setup_cancel") {
      return { cancelled: true };
    }
    if (params.action === "setup_commit" || params.action === "setup_resume") {
      return { published: true, clawId: "next" };
    }
    throw new Error("Unexpected call");
  });
  const readOptions: unknown[] = [];
  const client = createTestGatewayClient((method, params, options) => {
    if (method === "openclawId.status" || (method === "openclawId.formerPeople" && options)) {
      readOptions.push(options);
    }
    return request(method, params);
  });
  const h = createGatewayHarness(client);
  const attempt = vi.fn();
  const reopen = () =>
    showRemoteSetupDialog({
      client,
      gateway: h.gateway,
      revision: h.gateway.connectionRevision,
      status,
      basePath: "",
      interrupted: false,
      attempt,
    });
  return {
    request,
    readOptions,
    attempt,
    invites,
    result: reopen(),
    reopen,
    h,
    updatePeople: (value: setup.FormerPeople) => {
      people = value;
      h.emitEvent("openclawId.people.changed", {});
    },
    returnWith: (value: setup.FormerPeople) => {
      people = value;
      window.dispatchEvent(new Event("focus"));
    },
    pendingDevice: (value: unknown) => {
      pending = value;
      h.emitEvent("openclawId.people.changed", {});
    },
  };
}
it.each([
  ["preparing", "Preparing remote access"],
  ["confirmed", "Address confirmed"],
  ["switching", "If this was interrupted, we’re checking whether it finished."],
  ["retiring", "Disconnecting old devices"],
] as const)("follows %s to ready without repeating confirmation", async (state, text) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request } = open(upgrade(state));
  await shows(text);
  if (state === "switching" || state === "retiring") {
    expect(document.body.textContent).not.toContain("Sign in to cancel");
  }
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
  expect(request).not.toHaveBeenCalledWith("openclawId.authority", expect.anything());
});
it.each(["preparing", "confirmed"] as const)(
  "signs in to cancel a reopened %s upgrade and refreshes the review",
  async (state) => {
    const { request, result, reopen } = open(upgrade(state), upgrade("available"));
    await click("Close");
    expect(await result).toBe(false);
    expect(request).not.toHaveBeenCalled();
    const reopened = reopen();
    await click("Sign in to cancel");
    await shows("Morgan · operator");
    expect(account.signInWithOpenClawId).toHaveBeenCalledTimes(1);
    expect(account.signInWithOpenClawId).toHaveBeenCalledBefore(request);
    expect(account.requestOpenClawIdLinkCode).not.toHaveBeenCalled();
    expect(request.mock.calls).toEqual([
      ["openclawId.authority", { action: "setup_cancel" }],
      ["openclawId.status", {}],
    ]);
    await click("Cancel");
    expect(await reopened).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  },
);
it("does not cancel if the dialog closes during sign-in", async () => {
  const signIn = Promise.withResolvers<Awaited<ReturnType<typeof account.signInWithOpenClawId>>>();
  vi.mocked(account.signInWithOpenClawId).mockReturnValueOnce(signIn.promise);
  const { request, result } = open(upgrade("confirmed"));
  await click("Sign in to cancel");
  await click("Close");
  expect(await result).toBe(false);
  signIn.resolve({
    sub: "owner",
    idToken: "fresh",
    email: null,
    name: null,
    exp: Date.now() / 1000 + 360,
  });
  await signIn.promise;
  expect(request).not.toHaveBeenCalled();
});
it("clears the interruption when the preparation is already gone", async () => {
  const { request, attempt } = open(upgrade("preparing"), upgrade("available"));
  request.mockRejectedValueOnce(refusal("setup_refused"));
  await click("Sign in to cancel");
  await shows("Sign in to continue");
  expect(attempt).toHaveBeenLastCalledWith(false);
  expect(document.body.textContent).not.toContain("Cancel setup in the original tab");
});
it("keeps the failed sign-in message while the upgrade can still be cancelled", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.mocked(account.signInWithOpenClawId).mockRejectedValueOnce(new Error("Unavailable"));
  const { request } = open(upgrade("preparing"), upgrade("switching"));
  request.mockRejectedValueOnce(new Error("Timed out")).mockResolvedValueOnce(upgrade("preparing"));
  await click("Sign in to cancel");
  await shows("Sign-in with OpenClaw ID didn’t finish");
  for (const reads of [1, 2]) {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(request).toHaveBeenCalledTimes(reads);
    await shows("Sign-in with OpenClaw ID didn’t finish");
  }
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Switching remote access");
});
it("leaves the warning and focus alone when a check finds nothing new", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const blocked = upgrade("preparing");
  blocked.upgrade!.reason = "Stop build-1 on worker-17.";
  const { request } = open(blocked);
  request.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked);
  await shows("Stop build-1 on worker-17.");
  const dialog = document.querySelector("[data-remote-step]")!;
  const cancel = [...dialog.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "Sign in to cancel",
  )!;
  await waitForSolid(() => expect(cancel.disabled).toBe(false));
  cancel.focus();
  const changes: string[] = [];
  const observer = new MutationObserver((records) =>
    changes.push(
      ...records.map(
        (record) => `${record.type} ${record.attributeName ?? ""} ${record.target.nodeName}`,
      ),
    ),
  );
  observer.observe(dialog, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  for (const reads of [1, 2]) {
    await vi.advanceTimersByTimeAsync(2_000);
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(reads));
    flush();
    await Promise.resolve();
  }
  observer.disconnect();
  expect(changes).toEqual([]);
  expect(document.activeElement).toBe(cancel);
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});
it("keeps focus on Sign in to cancel when the upgrade moves to its next step", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request } = open(upgrade("preparing"));
  request.mockResolvedValueOnce(upgrade("confirmed"));
  await shows("Preparing remote access");
  const cancel = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "Sign in to cancel",
  )!;
  await waitForSolid(() => expect(cancel.disabled).toBe(false));
  const disabled = vi.fn();
  const observer = new MutationObserver(disabled);
  observer.observe(cancel, { attributes: true });
  cancel.focus();
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Address confirmed");
  observer.disconnect();
  expect(disabled).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(cancel);
});
it("checks in the background so a hung read can't drop the connection", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { readOptions } = open(upgrade("switching"));
  await shows("Switching remote access");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
  expect(readOptions).toEqual([
    { background: true, timeoutMs: 30_000 },
    { background: true, timeoutMs: 30_000 },
  ]);
});
it.each(["Close", "Refresh", "Sign in to cancel"])(
  "keeps keyboard focus in the dialog when setup finishes on %s",
  async (label) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    open(
      label === "Refresh"
        ? { ...active, status: { state: "failed" } }
        : label === "Close"
          ? { ...active, status: { state: "standby", reason: "checking" } }
          : upgrade("confirmed"),
    );
    const find = (name: string) =>
      [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
    await waitForSolid(() => expect(find(label)?.disabled).toBe(false));
    const close = find("Close")!;
    find(label)!.focus();
    await vi.advanceTimersByTimeAsync(2_000);
    await shows("Remote access is ready");
    await waitForSolid(() => expect(document.activeElement).toBe(close));
    expect(close.isConnected).toBe(true);
    expect(
      [...document.querySelectorAll("button")].filter(
        (item) => item.textContent?.trim() === "Close",
      ),
    ).toHaveLength(1);
  },
);
it("shows a setup problem that appears while waiting", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const starting: OpenClawIdStatusResult = {
    ...active,
    status: { state: "standby", reason: "checking" },
  };
  open(starting, { ...starting, setupProblem: "Restore the original Gateway key." });
  await shows("Starting remote access");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Restore the original Gateway key.");
});
it("keeps upgrade instructions when a check fails", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const blocked = upgrade("switching");
  blocked.upgrade!.reason = "Stop build-1 on worker-17.";
  const { request } = open(blocked);
  request.mockRejectedValueOnce(new Error("Timed out"));
  await shows("Stop build-1 on worker-17.");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(request).toHaveBeenCalledTimes(1);
  await shows("Stop build-1 on worker-17.");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});
it("drops the cancel instructions when the upgrade finishes but its list can't load", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request } = open(upgrade("preparing"));
  request
    .mockRejectedValueOnce(refusal("setup_refused"))
    .mockResolvedValueOnce(upgrade("preparing"))
    .mockResolvedValueOnce(active)
    .mockRejectedValueOnce(new Error("Timed out"));
  await click("Sign in to cancel");
  await shows("Cancel setup in the original tab");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Couldn’t check progress");
  expect(document.body.textContent).not.toContain("Sign in to cancel");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});
it("explains a refused cancellation and follows the Gateway into switching", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request, h } = open(upgrade("preparing"), upgrade("switching"));
  request
    .mockRejectedValueOnce(refusal("setup_refused"))
    .mockResolvedValueOnce(upgrade("preparing"))
    .mockResolvedValueOnce({
      ...upgrade("confirmed"),
      status: { state: "on", tunnel: { state: "running", relayOnline: false } },
    });
  await click("Sign in to cancel");
  await shows("Cancel setup in the original tab");
  expect(document.body.textContent).not.toContain("Private server diagnostic");
  h.emitEvent("openclawId.people.changed", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(3);
  await shows("Cancel setup in the original tab");
  expect(document.body.textContent).toContain("Sign in to cancel");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Switching remote access");
  expect(document.body.textContent).not.toContain("Sign in to cancel");
  expect(document.body.textContent).not.toContain("Cancel setup in the original tab");
});
it.each(["available", "switching", "retiring"] as const)(
  "shows Gateway instructions while the upgrade is %s",
  async (state) => {
    const status = upgrade(state);
    status.upgrade!.reason = "Stop build-1 on worker-17.";
    open(status);
    await shows("Stop build-1 on worker-17.");
  },
);
it("keeps Start again on the latest reason while the upgrade is blocked", async () => {
  const latest = upgrade("failed");
  latest.upgrade!.reason = "Finish pending unlinks before upgrading remote access.";
  const { request } = open(upgrade("failed"), latest);
  await shows("Check Discovery");
  await click("Start again");
  await shows("Finish pending unlinks before upgrading remote access.");
  expect(document.body.textContent).toContain("Start again");
  expect(request.mock.calls).toEqual([["openclawId.status", {}]]);
});
it("offers eligible members on Start again when the upgrade becomes available", async () => {
  open(upgrade("failed"), upgrade("available"));
  await click("Start again");
  await shows("Morgan · operator");
  expect(document.body.textContent).toContain("Sam · reader");
  expect(document.querySelectorAll("li input[type=checkbox]:checked:enabled")).toHaveLength(2);
});
it("explains an expired attempt", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  open(upgrade("switching"), upgrade("available"));
  await shows("Switching remote access…");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("The upgrade didn't finish");
  await click("Start again");
  await shows("Upgrade remote access");
});
it.each([
  ["insecure", "Open this page over HTTPS"],
  ["browser", "This browser is too old"],
  ["module", "Reload the page"],
] as const)("stops before sign-in or setup when the problem is %s", async (problem, message) => {
  vi.mocked(ownerKit.openOwnerKitProvider).mockResolvedValue({ problem });
  const { request } = open(first);
  await click("Continue");
  await shows(message);
  expect(request).not.toHaveBeenCalled();
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
});
it("doesn't claim the upgrade is switching while the browser gets ready", async () => {
  const loading =
    Promise.withResolvers<Awaited<ReturnType<typeof ownerKit.openOwnerKitProvider>>>();
  vi.mocked(ownerKit.openOwnerKitProvider).mockReturnValue(loading.promise);
  open(upgrade("available"));
  await shows("Getting this browser ready");
  expect(document.body.textContent).toContain("Step 1 of 4");
  expect(document.body.textContent).not.toContain("Switching remote access");
  loading.resolve({ provider: { derive: vi.fn() } });
  await shows("Morgan · operator");
});
it.each([
  ["setup", first],
  ["upgrade", upgrade("available")],
])("can be closed while the browser gets ready: %s", async (flow, status) => {
  let lifetime: AbortSignal | undefined;
  vi.mocked(ownerKit.openOwnerKitProvider).mockImplementation((signal) => {
    lifetime = signal;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("closed")));
    });
  });
  open(status);
  if (flow === "setup") {
    await click("Continue");
  }
  await shows("Getting this browser ready");
  await click("Close");
  await waitForSolid(() => expect(document.querySelector("[data-remote-step]")).toBeNull());
  expect(lifetime?.aborted).toBe(true);
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
});
it("shows the Discovery refusal when the saved setup remains pending", async () => {
  const { request } = open(pendingSetup, pendingSetup);
  request.mockRejectedValueOnce(discoveryUnavailable);
  await click("Sign in with OpenClaw ID");
  await shows("Discovery doesn’t support OpenClaw ID v2 yet");
});
it("resumes the first publication using a fresh sign-in and the saved digest", async () => {
  const { request } = open(pendingSetup);
  await shows(hostname);
  await click("Sign in with OpenClaw ID");
  await shows("Remote access is ready");
  expect(request.mock.calls.filter(([method]) => method === "openclawId.authority")).toEqual([
    [
      "openclawId.authority",
      {
        action: "setup_resume",
        idToken: "fresh",
        enrollmentCode: "new-code",
        bindingDigest,
        confirmed: true,
      },
    ],
  ]);
});
it("keeps the modal open on dismissal during a name check and settles once ready", async () => {
  const { request, result } = open(first);
  await click("Continue");
  await click("Sign in with OpenClaw ID");
  const check = Promise.withResolvers<{ hostname: string; available: boolean }>();
  request.mockReturnValueOnce(check.promise);
  await click("Check name");
  const dialog = document.querySelector("openclaw-modal-dialog")!;
  const dismiss = () => dialog.dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
  expect(dismiss()).toBe(false);
  check.resolve({ hostname, available: true });
  await shows(hostname);
  expect(dismiss()).toBe(false);
  expect(await result).toBe(false);
});
it("checks the name and cancels the prepared attempt", async () => {
  mockPrepared(Date.now() + 5000, vi.fn());
  const { request, result } = open(first);
  await click("Continue");
  await click("Sign in with OpenClaw ID");
  await click("Check name");
  await shows(hostname);
  await click("Continue");
  await shows("Save your recovery kit");
  request.mockRejectedValueOnce(new Error("Unavailable"));
  await click("Cancel");
  await shows("Setup couldn’t finish");
  await click("Cancel");
  expect(request.mock.calls.filter(([, params]) => params.action === "setup_cancel")).toHaveLength(
    2,
  );
  expect(await result).toBe(false);
  expect(request).toHaveBeenCalledWith("openclawId.authority", { action: "setup_cancel" });
});
it.each([null, "archived"])("reviews a replacement for former role %s", async (role) => {
  const { request } = open(active, active, {
    ownerDevices: [],
    members: [{ accountId: "sam", label: "Sam", role, state: "not_invited" }],
    nodes: [],
    pendingInvites: 0,
  });
  await shows(role ?? "Unassigned");
  await click(role ? "Invite again" : "Choose role");
  const picker = () =>
    document.querySelector<HTMLSelectElement>('select[aria-label="Role for Sam"]');
  await waitForSolid(() => expect(picker()?.value).toBe(""));
  const invite = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "Invite again",
  );
  expect(invite?.disabled).toBe(true);
  expect(request).not.toHaveBeenCalledWith(
    "openclawId.membership",
    expect.objectContaining({ action: "inviteMember" }),
  );
  const select = picker()!;
  select.value = "operator";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  await click("Invite again");
  await shows("Send this private link");
  expect(request).toHaveBeenCalledWith(
    "openclawId.membership",
    expect.objectContaining({
      action: "inviteMember",
      audience: { kind: "account_id", value: "sam" },
      role: "operator",
    }),
  );
});

it("distinguishes same-name accounts in reconnect actions and role selection", async () => {
  const { request } = open(active, active, {
    ownerDevices: [],
    members: [
      { accountId: "acct-1", label: "Alex", role: "operator", state: "not_invited" },
      { accountId: "acct-2", label: "Alex", role: null, state: "not_invited" },
    ],
    nodes: [],
    pendingInvites: 0,
  });
  await shows("Choose role");
  expect(document.body.textContent).toContain("Alex (acct-1)");
  expect(document.body.textContent).toContain("Alex (acct-2)");
  const action = (label: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(action("Invite again · Alex (acct-1)")).toBeTruthy();
  action("Choose role · Alex (acct-2)")!.click();
  const picker = () =>
    document.querySelector<HTMLSelectElement>('select[aria-label="Role for Alex (acct-2)"]');
  await waitForSolid(() => expect(picker()).toBeTruthy());
  picker()!.value = "operator";
  picker()!.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  action("Invite again · Alex (acct-2)")!.click();
  await shows("Send this private link");
  expect(document.querySelector("textarea")?.getAttribute("aria-label")).toContain("Alex (acct-2)");
  expect(request).toHaveBeenCalledWith(
    "openclawId.membership",
    expect.objectContaining({
      action: "inviteMember",
      audience: { kind: "account_id", value: "acct-2" },
    }),
  );
});

it("keeps the private link available when dismissed during invitation creation", async () => {
  const { request, result } = open(active, active, {
    ownerDevices: [],
    members: [{ accountId: "sam", label: "Sam", role: "operator", state: "not_invited" }],
    nodes: [],
    pendingInvites: 0,
  });
  await shows("Invite again");
  const invite = Promise.withResolvers<void>();
  const respond = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (params.action === "inviteMember") {
      await invite.promise;
    }
    return respond(method, params);
  });
  await click("Invite again");
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith(
      "openclawId.membership",
      expect.objectContaining({ action: "inviteMember" }),
    ),
  );
  const dialog = document.querySelector("openclaw-modal-dialog")!;
  for (const label of ["Finish later", "Dismiss list"]) {
    expect(
      [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)
        ?.disabled,
    ).toBe(true);
  }
  dialog.dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
  invite.resolve();
  await shows("Send this private link");
  expect(dialog.querySelector("textarea")?.value).toBe("https://studio.example.test/join");
  await click("Finish later");
  expect(await result).toBe(false);
});

it.each([
  ["member", "Invite again", "Send this private link"],
  ["node", "Pair again", "Run this command"],
])("hands off only the redeemed %s invitation to Access", async (kind, action, share) => {
  const people: setup.FormerPeople = {
    ownerDevices: [],
    members: [{ accountId: "sam", label: "Sam", role: "operator", state: "not_invited" }],
    nodes: [{ name: "Studio", state: "waiting" }],
    pendingInvites: 0,
  };
  const { request, invites, updatePeople, result } = open(active, active, people);
  await click(action);
  await shows(share);
  invites.unshift(redeemed(kind, "other", "unrelated"));
  updatePeople({ ...people, ownerDevices: [{ label: "Phone", state: "waiting" }] });
  await shows("Phone");
  expect(document.body.textContent).toContain(share);
  expect(document.body.textContent).not.toContain("Review in Access");
  invites[1] = redeemed(kind, "one", kind === "member" ? "sam" : "Studio");
  await click("Refresh");
  await shows("Review in Access");
  expect(document.body.textContent).not.toContain("No device is waiting");
  expect(document.querySelector("textarea")).toBeNull();
  await click("Review in Access");
  expect(await result).toEqual({ search: `?request=${kind}%3Aone` });
  expect(request).not.toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
});

it("keeps exact node requests but separates same-name requests on reopen", async () => {
  const studio = { name: "Studio", state: "waiting" } as const;
  const people = {
    ownerDevices: [],
    members: [],
    nodes: [studio, { ...studio }],
    pendingInvites: 0,
  };
  const { invites, updatePeople, result, reopen } = open(active, active, people);
  await click("Pair again");
  await shows("Run this command");
  await click("Pair again");
  await waitForSolid(() => expect(document.querySelectorAll("textarea")).toHaveLength(2));
  const requests = ["other", "one", "two"].map((id, index) => {
    const invite = redeemed("node", id, "Studio");
    invite.pending.code = `ABCD-234${index}`;
    return invite;
  });
  invites.splice(0, invites.length, ...requests);
  updatePeople({ ...people });
  await click("Review in Access");
  expect(await result).toEqual({ search: "?request=node%3Aone" });
  for (const { inviteId, pending } of requests) {
    const reopened = reopen();
    await shows("Review in Access");
    const buttons = [...document.querySelectorAll("button")];
    expect(buttons.filter((button) => button.textContent === "Pair again")).toHaveLength(2);
    const reviews = buttons.filter((button) => button.textContent === "Review in Access");
    expect(reviews).toHaveLength(3);
    const review = reviews.find((button) =>
      button.getAttribute("aria-label")?.includes(pending.code),
    );
    expect(review).toBeTruthy();
    review!.click();
    expect(await reopened).toEqual({ search: `?request=node%3A${inviteId}` });
  }
});

it.each([
  [2, 1],
  [1, 2],
])("does not infer a node match for %i rows and %i requests", async (rows, count) => {
  const { invites } = open(active, active, {
    ownerDevices: [],
    members: [],
    pendingInvites: 0,
    nodes: Array.from({ length: rows }, () => ({ name: "Studio", state: "waiting" })),
  });
  for (let i = 0; i < count; i++) {
    invites.push(redeemed("node", `request-${i}`, "Studio"));
  }
  await shows("Review in Access");
  const actions = [...document.querySelectorAll("button")].map((button) => button.textContent);
  expect(actions.filter((text) => text === "Pair again")).toHaveLength(rows);
  expect(actions.filter((text) => text === "Review in Access")).toHaveLength(count);
});

it.each(["member", "node"])(
  "recovers the remaining %s review after visiting Access",
  async (kind) => {
    const people: setup.FormerPeople = {
      ownerDevices: [],
      members: [{ accountId: "sam", label: "Sam", role: "operator", state: "not_invited" }],
      nodes: [{ name: "Studio", state: "waiting" }],
      pendingInvites: 0,
    };
    const { invites, updatePeople, result, reopen } = open(active, active, people);
    await click("Invite again");
    await shows("Send this private link");
    await click("Pair again");
    await shows("Run this command");
    invites[0] = redeemed("member", "one", "sam");
    invites[1] = redeemed("node", "two", "Studio");
    updatePeople({ ...people });
    const review = (name: string) =>
      document.querySelector<HTMLButtonElement>(`button[aria-label="Review in Access · ${name}"]`);
    await waitForSolid(() => expect(review("Studio")).toBeTruthy());
    const keepMember = kind === "member";
    review(keepMember ? "Studio" : "Sam")!.click();
    expect(await result).toEqual({
      search: keepMember ? "?request=node%3Atwo" : "?request=member%3Aone",
    });
    invites.splice(keepMember ? 1 : 0, 1);
    const reopened = reopen();
    await waitForSolid(() => expect(review(keepMember ? "Sam" : "Studio")).toBeTruthy());
    expect(document.body.textContent).not.toContain(keepMember ? "Invite again" : "Pair again");
    await click("Review in Access");
    expect(await reopened).toEqual({
      search: keepMember ? "?request=member%3Aone" : "?request=node%3Atwo",
    });
  },
);

it.each(["expires", "is revoked"])(
  "restores Pair again when the node invitation %s",
  async (reason) => {
    const people: setup.FormerPeople = {
      ownerDevices: [],
      members: [],
      nodes: [{ name: "Studio", state: "waiting" }],
      pendingInvites: 0,
    };
    const { request, updatePeople, invites } = open(active, active, people);
    await shows("Pair again");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await click("Pair again");
      await shows("Run this command");
      expect(document.querySelector("textarea")?.value).toContain("node join");
      if (reason === "expires") {
        vi.advanceTimersByTime(599_000);
        flush();
        expect(document.querySelector("textarea")?.value).toContain("node join");
        vi.advanceTimersByTime(1_000);
      } else {
        updatePeople({ ...people, ownerDevices: [{ label: "Phone", state: "waiting" }] });
        await shows("Phone");
        expect(document.querySelector("textarea")?.value).toContain("node join");
        invites.splice(0, 1, { inviteId: "other" });
        updatePeople({ ...people });
      }
      await shows("Pair again");
      expect(document.querySelector("textarea")).toBeNull();
      await click("Pair again");
      await shows("Run this command");
      expect(
        request.mock.calls.filter(([, params]) => params.action === "inviteNode"),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("targets former accounts and nodes with new invitations and dismisses explicitly", async () => {
  const { request, result } = open(active, active, {
    ownerDevices: [{ label: "Phone", state: "waiting" }],
    members: [{ accountId: "morgan", label: "Morgan", role: "operator", state: "not_invited" }],
    nodes: [{ name: "Mac Studio", state: "waiting" }],
    pendingInvites: 1,
  });
  await shows("Phone");
  await click("Invite again");
  await shows("Send this private link");
  await click("Pair again");
  await shows("Run this command");
  expect(request).toHaveBeenCalledWith(
    "openclawId.membership",
    expect.objectContaining({
      action: "inviteMember",
      audience: { kind: "account_id", value: "morgan" },
      role: "operator",
    }),
  );
  expect(request).toHaveBeenCalledWith(
    "openclawId.membership",
    expect.objectContaining({ action: "inviteNode", label: "Mac Studio" }),
  );
  expect([...document.querySelectorAll("textarea")].map((field) => field.value)).toContainEqual(
    expect.stringContaining("--display-name 'Mac Studio'"),
  );
  vi.spyOn(confirm, "showConfirmDialog").mockResolvedValueOnce(false).mockResolvedValue(true);
  await click("Dismiss list");
  expect(request).not.toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
  request.mockRejectedValueOnce(new Error("Unavailable"));
  await click("Dismiss list");
  await shows("Couldn’t dismiss");
  await shows("Morgan");
  await click("Dismiss list");
  expect(await result).toBe(true);
  expect(request).toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
});

it("opens device approval and restores only reviewed schedules after confirmation", async () => {
  const consent = vi
    .spyOn(confirm, "showConfirmDialog")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const { h, request, pendingDevice } = open(active, active, {
    ownerDevices: [{ label: "Phone", state: "waiting" }],
    members: [],
    nodes: [],
    pendingInvites: 0,
  });
  h.setScopes(["operator.admin"]);
  await shows("Morning digest");
  await shows("No device is waiting");
  pendingDevice({
    operationId: "owner",
    code: "1234-5678",
    expiresAtMs: Date.now() + 60000,
    role: "owner",
  });
  await shows("1234-5678");
  const approve = () =>
    [...document.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === "Approve device",
    );
  expect(approve()?.disabled).toBe(true);
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  await click("Approve device");
  await shows("Device approved");
  expect(request).toHaveBeenCalledWith("openclawId.enrollment.approve", {
    operationId: "owner",
    code: "1234-5678",
  });
  pendingDevice({
    operationId: "member",
    code: "9999-8888",
    expiresAtMs: Date.now() + 60000,
    role: "member",
    accountId: "morgan",
  });
  await shows("9999-8888");
  await click("Deny device");
  await shows("Device request denied");
  expect(request).toHaveBeenCalledWith("openclawId.enrollment.approve", {
    operationId: "member",
    code: "9999-8888",
    deny: true,
  });
  await click("Turn all back on");
  await waitForSolid(() => expect(consent).toHaveBeenCalledOnce());
  expect(request).not.toHaveBeenCalledWith("cron.reauthorize", expect.anything());
  await click("Turn all back on");
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("cron.reauthorize", {
      jobs: [{ id: "one", revision: "rev1" }],
    }),
  );
});

const startingStatus: OpenClawIdStatusResult = {
  ...active,
  status: { state: "standby", reason: "checking" },
};
const refreshButton = () =>
  [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Refresh");

const useWaitTimers = () =>
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"],
  });

it("shows a start as progress and moves to ready by itself", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request } = open(startingStatus);
  const read = request.getMockImplementation()!;
  const statuses: OpenClawIdStatusResult["status"][] = [
    { state: "standby", reason: "unreachable" },
    { state: "on", tunnel: { state: "running", relayOnline: false } },
  ];
  request.mockImplementation(async (method, params) => {
    const next = method === "openclawId.status" ? statuses.shift() : undefined;
    return next ? { ...active, status: next } : read(method, params);
  });
  for (const text of [
    "Starting remote access",
    "Remote access is paused",
    "Starting remote access",
  ]) {
    await waitForSolid(() =>
      expect(document.querySelector('[role="status"]')?.textContent).toContain(text),
    );
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(refreshButton()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
  }
  await shows("Remote access is ready");
});

it("offers Refresh once a start takes too long", async () => {
  useWaitTimers();
  const remote = { ...startingStatus, channel: null, remoteAccessSetup: "personal_admin" } as const;
  const { request } = open(remote, remote);
  await shows("Starting remote access");
  await vi.advanceTimersByTimeAsync(90_000);
  await waitForSolid(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("isn’t ready yet"),
  );
  const reads = request.mock.calls.length;
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(reads + 1);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("isn’t ready yet");
  await click("Refresh");
  await waitForSolid(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  expect(refreshButton()).toBeUndefined();
});

it("offers Refresh on time when a status read hangs", async () => {
  useWaitTimers();
  const { request } = open(startingStatus);
  await shows("Starting remote access");
  request.mockReturnValueOnce(new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(88_000);
  expect(refreshButton()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_000);
  request.mockResolvedValueOnce(startingStatus);
  await click("Refresh");
  await waitForSolid(() => expect(document.querySelector('[role="alert"]')).toBeNull());
  await shows("Starting remote access");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});

it("counts only visible time before offering Refresh", async () => {
  useWaitTimers();
  open(startingStatus, startingStatus);
  await shows("Starting remote access");
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const show = (state: "hidden" | "visible") => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  for (let index = 0; index < 40; index++) {
    show("visible");
    await vi.advanceTimersByTimeAsync(1_800);
    show("hidden");
    await vi.advanceTimersByTimeAsync(200);
  }
  await vi.advanceTimersByTimeAsync(120_000);
  show("visible");
  await vi.advanceTimersByTimeAsync(16_000);
  expect(refreshButton()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_000);
  await waitForSolid(() => expect(refreshButton()).toBeDefined());
});

it("shows the current upgrade phase after the wait runs out", async () => {
  useWaitTimers();
  const { request, h } = open(upgrade("preparing"), upgrade("preparing"));
  await shows("Preparing remote access");
  await vi.advanceTimersByTimeAsync(91_000);
  await waitForSolid(() => expect(refreshButton()).toBeDefined());
  request.mockResolvedValueOnce(upgrade("confirmed"));
  h.emitEvent("openclawId.people.changed", {});
  await shows("Address confirmed");
  expect(refreshButton()).toBeDefined();
});

it("doesn't read the reconnect list for a closed dialog", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { request, result } = open(startingStatus);
  await shows("Starting remote access");
  const status = Promise.withResolvers<OpenClawIdStatusResult>();
  request.mockReturnValueOnce(status.promise);
  await vi.advanceTimersByTimeAsync(2_000);
  await click("Close");
  await result;
  status.resolve(active);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledExactlyOnceWith("openclawId.status", {});
});

it("keeps checking while the Gateway is due to restart the tunnel", async () => {
  useWaitTimers();
  const retrying: OpenClawIdStatusResult = {
    ...active,
    status: { state: "on", tunnel: { state: "unavailable", retryInMs: 60_000 } },
  };
  const { request } = open(retrying);
  await shows("Starting remote access");
  request.mockResolvedValueOnce(retrying);
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Starting remote access");
  expect(refreshButton()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});

it("moves on by itself when this copy takes over the registration", async () => {
  useWaitTimers();
  open({ ...active, status: { state: "standby", reason: "held_elsewhere" } });
  await shows("Another copy of this claw is running");
  expect(refreshButton()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});

it.each([
  { state: "unavailable" },
  { state: "running", relayOnline: false, relayDenied: "not authorized" },
])("offers Refresh at once but keeps checking when the tunnel is $state", async (tunnel) => {
  useWaitTimers();
  const blocked: OpenClawIdStatusResult = { ...active, status: { state: "on", tunnel } };
  const { request } = open(blocked);
  await shows("isn’t ready yet");
  expect(refreshButton()).toBeDefined();
  request.mockResolvedValueOnce(blocked);
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("isn’t ready yet");
  await vi.advanceTimersByTimeAsync(2_000);
  await shows("Remote access is ready");
});

it("restores the full 90 seconds when Refresh is pressed partway through", async () => {
  useWaitTimers();
  const failed: OpenClawIdStatusResult = { ...active, status: { state: "failed" } };
  const { request } = open(failed);
  request.mockResolvedValue(failed);
  await shows("isn’t ready yet");
  await vi.advanceTimersByTimeAsync(60_000);
  await click("Refresh");
  await shows("isn’t ready yet");
  await vi.advanceTimersByTimeAsync(80_000);
  request.mockImplementation(async (method) => (method === "openclawId.status" ? active : null));
  await vi.advanceTimersByTimeAsync(4_000);
  await shows("Remote access is ready");
});

it("stops checking a failed start after 90 seconds", async () => {
  useWaitTimers();
  const failed: OpenClawIdStatusResult = { ...active, status: { state: "failed" } };
  const { request } = open(failed);
  request.mockResolvedValue(failed);
  await shows("isn’t ready yet");
  await vi.advanceTimersByTimeAsync(92_000);
  const reads = request.mock.calls.length;
  expect(reads).toBeGreaterThan(40);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request).toHaveBeenCalledTimes(reads);
  expect(refreshButton()).toBeDefined();
});

it("offers Refresh again on time when the read it started hangs", async () => {
  useWaitTimers();
  const { request } = open({ ...active, status: { state: "failed" } });
  await shows("isn’t ready yet");
  request.mockReturnValueOnce(new Promise(() => {}));
  await click("Refresh");
  await waitForSolid(() => expect(refreshButton()).toBeUndefined());
  await vi.advanceTimersByTimeAsync(90_000);
  await click("Refresh");
  await shows("Remote access is ready");
});

it("keeps Refresh when a late reply still isn't ready", async () => {
  useWaitTimers();
  const { request } = open(startingStatus);
  await shows("Starting remote access");
  const late = Promise.withResolvers<OpenClawIdStatusResult>();
  request.mockReturnValueOnce(late.promise);
  await vi.advanceTimersByTimeAsync(90_000);
  await waitForSolid(() => expect(refreshButton()).toBeDefined());
  late.resolve({
    ...active,
    status: { state: "on", tunnel: { state: "running", relayOnline: false } },
  });
  await vi.advanceTimersByTimeAsync(0);
  await waitForSolid(() => expect(refreshButton()?.disabled).toBe(false));
  await click("Refresh");
  await shows("Remote access is ready");
});

it("ignores a check that fails after a newer Refresh succeeded", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const remote = {
    ...startingStatus,
    channel: null,
    accountSignIn: "device",
    remoteAccessSetup: "personal_admin",
  } as const;
  const { request } = open({ ...remote, status: { state: "failed" } }, remote);
  await shows("isn’t ready yet");
  const older = Promise.withResolvers<never>();
  request.mockReturnValueOnce(older.promise);
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(1);
  await click("Refresh");
  await shows("Starting remote access");
  const settle = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  await settle();
  older.reject(new Error("Timed out"));
  await settle();
  flush();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await shows("Starting remote access");
});

const secureDiscovery =
  "Remote access needs a secure (https) Discovery address. Check gateway.openclawId.discoveryUrl.";
function refusal(code: string) {
  return { code: "INVALID_REQUEST", details: { code }, message: "Private server diagnostic" };
}

it("blocks insecure Discovery on the first upgrade step, before sign-in or kit creation", async () => {
  const { request } = open({
    ...upgrade("available"),
    services: { ...first.services, discoveryUrl: "http://discovery.example.test" },
  });
  await shows("Upgrade remote access");
  expect(document.body.textContent).toContain(secureDiscovery);
  expect(document.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("returns to the first step when setup_key reports an insecure address", async () => {
  const { request } = open(upgrade("available"));
  request.mockRejectedValueOnce(refusal("upgrade_requires_https"));
  await click("Sign in to continue");
  await shows(secureDiscovery);
  expect(document.body.textContent).toContain("Upgrade remote access");
  expect(document.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  expect(request.mock.calls).toEqual([["openclawId.authority", { action: "setup_key", hostname }]]);
});

it("shows the exact key problem when setup_key can't use the Gateway key", async () => {
  const reason = "Let only the Gateway's user read it, then restart the Gateway.";
  const { request } = open(upgrade("available"));
  request.mockRejectedValueOnce(
    Object.assign(new Error(reason), { details: { code: "upgrade_gateway_key_unavailable" } }),
  );
  await click("Sign in to continue");
  await shows(reason);
  expect(request).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain("Restore the original Gateway key");
});

async function readyToSwitch(
  latest: OpenClawIdStatusResult,
  approve = mockPrepared(Date.now() + 60000),
) {
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  approve.mockClear();
  const { request } = open(upgrade("available"), latest);
  await click("Sign in to continue");
  await click("Download as text file");
  expect(downloads.downloadTextFile).toHaveBeenCalledWith(
    expect.stringMatching(/^studio\.example\.test-recovery-\d{4}-\d{2}-\d{2}-KITID0123456\.txt$/),
    expect.stringContaining(`Recovery code: ${kitCode}\n`),
  );
  const [, file] = vi.mocked(downloads.downloadTextFile).mock.calls[0]!;
  expect(file).toContain("Account ID: owner\nClaw ID: next\n");
  expect(file).not.toContain("{");
  expect(document.querySelector("onepassword-save-button")).not.toBeNull();
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
  await click("Copy");
  await waitForSolid(() => expect(copy.mock.calls[0]?.[0]).toBe(file.trimEnd()));
  const saved = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  expect(saved.checked).toBe(false);
  expect(document.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  saved.click();
  flush();
  await click("Continue");
  await shows("Confirm and switch");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  return request;
}

it("starts the approval clock only after the kit is saved", async () => {
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const approve = mockPrepared(Date.now() + 120_000);
  open(upgrade("available"));
  await click("Sign in to continue");
  await shows("Save your new recovery kit");
  expect(document.body.textContent).toContain("KITID0123456");
  await click("Download as text file");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  expect(approve).not.toHaveBeenCalled();
  await click("Continue");
  await shows("Confirm and switch");
  expect(approve).toHaveBeenCalledOnce();
});

it("asks to sign in again when the approval expires before confirming and keeps the kit", async () => {
  const approve = mockPrepared(Date.now() + 120_000);
  approve.mockResolvedValueOnce({
    bindingDigest,
    expiresAtMs: Date.now() + 1000,
    prove: async () => "stale",
  });
  const request = await readyToSwitch(active, approve);
  await click("Switch remote access");
  await shows("Your sign-in expired before you confirmed");
  expect(document.body.textContent).not.toContain("Setup couldn’t finish");
  expect(document.body.textContent).toContain("KITID0123456");
  expect(request).not.toHaveBeenCalled();
  vi.mocked(account.signInWithOpenClawId).mockResolvedValueOnce({
    sub: "other",
    idToken: "other",
    email: null,
    name: null,
    exp: Date.now() / 1000 + 360,
  });
  await click("Sign in again");
  await shows("Sign in with the same OpenClaw ID account");
  expect(approve).toHaveBeenCalledOnce();
  await click("Sign in again");
  await shows("Confirm and switch");
  expect(approve).toHaveBeenCalledTimes(2);
  expect(setup.prepareRemoteSetup).toHaveBeenCalledOnce();
  const match = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  expect(match.checked).toBe(false);
  match.click();
  flush();
  await click("Switch remote access");
  await shows("Remote access is ready");
  expect(request).toHaveBeenCalledWith(
    "openclawId.authority",
    expect.objectContaining({ action: "setup_commit", ownerProof: "proof", bindingDigest }),
  );
  expect(request).not.toHaveBeenCalledWith("openclawId.authority", { action: "setup_cancel" });
});

it("renews the link code when the approval starts so a slow kit save cannot outlive it", async () => {
  vi.mocked(account.requestOpenClawIdLinkCode)
    .mockResolvedValueOnce("sign-in-code")
    .mockResolvedValueOnce("confirm-code");
  const request = await readyToSwitch(active);
  await click("Switch remote access");
  await shows("Remote access is ready");
  expect(request).toHaveBeenCalledWith(
    "openclawId.authority",
    expect.objectContaining({ action: "setup_commit", enrollmentCode: "confirm-code" }),
  );
});

it("shows the expired step when the sign-in lapses while the approval is requested", async () => {
  const now = Date.now();
  vi.mocked(account.signInWithOpenClawId).mockResolvedValueOnce({
    sub: "owner",
    idToken: "fresh",
    email: null,
    name: null,
    exp: now / 1000 + 61,
  });
  const approve = mockPrepared(now + 120_000);
  approve.mockImplementationOnce(async () => {
    vi.spyOn(Date, "now").mockReturnValue(now + 2_000);
    throw new Error("You signed out while linking was in progress. Sign in again.");
  });
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  open(upgrade("available"));
  await click("Sign in to continue");
  await click("Download as text file");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  await click("Continue");
  await shows("Your sign-in expired before you confirmed");
  expect(document.body.textContent).not.toContain("Setup couldn’t finish");
});

it("cancels the attempt when closed while signing in again after expiry", async () => {
  const approve = mockPrepared(Date.now() + 120_000);
  approve.mockResolvedValueOnce({
    bindingDigest,
    expiresAtMs: Date.now() + 1000,
    prove: async () => "stale",
  });
  const request = await readyToSwitch(upgrade("available"), approve);
  await click("Switch remote access");
  await shows("Your sign-in expired before you confirmed");
  const signIn = Promise.withResolvers<Awaited<ReturnType<typeof account.signInWithOpenClawId>>>();
  vi.mocked(account.signInWithOpenClawId).mockReturnValueOnce(signIn.promise);
  await click("Sign in again");
  const cancel = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "Cancel",
  )!;
  expect(cancel.disabled).toBe(false);
  cancel.click();
  flush();
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("openclawId.authority", { action: "setup_cancel" }),
  );
  signIn.resolve({
    sub: "owner",
    idToken: "late",
    email: null,
    name: null,
    exp: Date.now() / 1000 + 360,
  });
  await signIn.promise;
  expect(approve).toHaveBeenCalledOnce();
});

async function cancelWhileSigningInAgain(cancelResult: Promise<unknown>) {
  const approve = mockPrepared(Date.now() + 120_000);
  approve.mockResolvedValueOnce({
    bindingDigest,
    expiresAtMs: Date.now() + 1000,
    prove: async () => "stale",
  });
  const request = await readyToSwitch(upgrade("available"), approve);
  await click("Switch remote access");
  await shows("Your sign-in expired before you confirmed");
  const signIn = Promise.withResolvers<Awaited<ReturnType<typeof account.signInWithOpenClawId>>>();
  vi.mocked(account.signInWithOpenClawId).mockReturnValueOnce(signIn.promise);
  await click("Sign in again");
  request
    .mockImplementationOnce(() => cancelResult as never)
    .mockResolvedValueOnce(upgrade("confirmed"));
  await click("Cancel");
  const finishSignIn = async () => {
    signIn.resolve({
      sub: "owner",
      idToken: "late",
      email: null,
      name: null,
      exp: Date.now() / 1000 + 360,
    });
    await signIn.promise;
  };
  return { approve, finishSignIn };
}

it("does not approve again when sign-in returns while cancel is pending", async () => {
  const cancel = Promise.withResolvers<unknown>();
  const { approve, finishSignIn } = await cancelWhileSigningInAgain(cancel.promise);
  await finishSignIn();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(approve).toHaveBeenCalledOnce();
});

it("stays open when cancel is refused while signing in again", async () => {
  const cancel = Promise.withResolvers<unknown>();
  const { approve, finishSignIn } = await cancelWhileSigningInAgain(cancel.promise);
  cancel.reject(refusal("setup_refused"));
  await shows("Sign in to cancel");
  await finishSignIn();
  await waitForSolid(() => expect(document.querySelector(".remote-setup")).toBeNull());
  expect(approve).toHaveBeenCalledOnce();
});

it("offers to sign in again when the link code request reports a signed-out account", async () => {
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  mockPrepared(Date.now() + 120_000);
  vi.mocked(account.requestOpenClawIdLinkCode)
    .mockResolvedValueOnce("sign-in-code")
    .mockRejectedValueOnce(refusal("signed_out"));
  open(upgrade("available"));
  await click("Sign in to continue");
  await click("Download as text file");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  await click("Continue");
  await shows("Your sign-in expired before you confirmed");
});

it("starts with an unchecked new kit after canceling a rejected confirmation", async () => {
  const request = await readyToSwitch(upgrade("available"));
  request
    .mockRejectedValueOnce(refusal("setup_refused"))
    .mockResolvedValueOnce(upgrade("confirmed"));
  await click("Switch remote access");
  await click("Sign in to cancel");
  await click("Sign in to continue");
  await shows("Save your new recovery kit");
  expect(document.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked).toBe(false);
  await click("Cancel");
  expect(request.mock.calls.filter(([, params]) => params.action === "setup_cancel")).toHaveLength(
    2,
  );
});

it("makes an unmatched OpenClaw ID the owner only after the admin confirms it", async () => {
  const remote: OpenClawIdStatusResult = {
    ...first,
    channel: null,
    owner: false,
    accountSignIn: "device",
    remoteAccessSetup: "personal_admin",
  };
  const signedIn = (sub: string, emailVerified: boolean) => ({
    signedIn: {
      sub,
      idToken: "held",
      email: "pat@example.test",
      emailVerified,
      name: null,
      exp: Date.now() / 1000 + 360,
    },
  });
  vi.spyOn(deviceSignIn, "showDeviceSignInDialog")
    .mockResolvedValueOnce(signedIn("other", false))
    .mockResolvedValueOnce(signedIn("owner", true));
  mockPrepared(Date.now() + 60_000);
  const prepare = vi.mocked(setup.prepareRemoteSetup);
  const refused = { details: { code: "account_unconfirmed" } };
  prepare
    .mockRejectedValueOnce(refused)
    .mockRejectedValueOnce({ details: { ...refused.details, signInEmail: "pat@home.test" } });
  const ask = vi
    .spyOn(confirm, "showConfirmDialog")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const { request } = open(remote, remote);
  await click("Continue");
  for (const attempt of [1, 2]) {
    await click("Sign in with OpenClaw ID");
    await click("Check name");
    await click("Continue");
    await waitForSolid(() => expect(ask).toHaveBeenCalledTimes(attempt));
  }
  const owns = "The account you choose will own this claw’s remote access.";
  expect(ask.mock.calls.map(([{ title, message }]) => [title, message])).toEqual([
    [
      "Use pat@example.test for this claw?",
      `This account’s email isn’t verified. Your sign-in here has no email to compare. ${owns}`,
    ],
    [
      "Use pat@example.test for this claw?",
      `You’re signed in here with a different email, pat@home.test. ${owns}`,
    ],
  ]);
  await shows("Save your recovery kit");
  expect(prepare.mock.calls.map((call) => call[5]?.())).toHaveLength(3);
  expect(prepare.mock.lastCall?.[5]?.()).toEqual({ idToken: "held", ownerAccountId: "owner" });
  const respond = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) =>
    params.action === "setup_commit"
      ? { published: true, clawId: "next", profileLink: "link_approval_required" }
      : method === "openclawId.status"
        ? { ...remote, protocol: active.protocol, link: active.link }
        : respond(method, params),
  );
  await click("Download as text file");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  await click("Continue");
  await shows("Confirm");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  document.querySelector<HTMLButtonElement>("button.primary")?.click();
  await shows("Your devices will appear as the shared owner here");
  expect(document.body.textContent).not.toContain("Create invite link");
});

it.each([
  ["profile_linked", "Your profile already uses a different OpenClaw ID. Sign in with that one."],
  ["linked_elsewhere", "This OpenClaw ID belongs to someone else on this Gateway."],
  ["upgrade_account_mismatch", "This OpenClaw ID doesn’t own this claw."],
  ["upgrade_profile_conflict", "Upgrade on the computer that runs this claw instead."],
])("asks for the right account on %s without suggesting an unlink", async (code, message) => {
  const request = await readyToSwitch(upgrade("available"));
  request.mockRejectedValueOnce({ code: "INVALID_REQUEST", details: { code } });
  await click("Switch remote access");
  await shows(message);
  expect(document.body.textContent).not.toContain("Unlink");
});

it("says a profile changed when the Gateway refuses to save setup", async () => {
  const request = await readyToSwitch(upgrade("available"));
  request.mockRejectedValueOnce({
    code: "INVALID_REQUEST",
    details: { code: "profile_links_changed" },
    message: "Private server diagnostic",
  });
  await click("Switch remote access");
  await shows("A profile on this Gateway changed during setup, so nothing was saved.");
});

it("keeps the saved kit when a profile changes after setup is saved", async () => {
  const request = await readyToSwitch(pendingSetup);
  request.mockRejectedValueOnce({
    code: "INVALID_REQUEST",
    details: { code: "profile_links_changed" },
  });
  await click("Switch remote access");
  await shows("Your kit is saved. Sign in again to finish setting up this address.");
  expect(document.body.textContent).not.toContain("nothing was saved");
});

it.each([
  ["first setup", first],
  ["a saved setup", pendingSetup],
])("explains why %s can't start before sign-in", async (_name, current) => {
  open({ ...current, setupProblem: "Transport missing" });
  await shows("Transport missing");
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Continue");
});

it("names a Discovery without v2 when it refuses the setup confirmation", async () => {
  const request = await readyToSwitch(upgrade("available"));
  request.mockRejectedValueOnce(discoveryUnavailable);
  await click("Switch remote access");
  await shows("Discovery doesn’t support OpenClaw ID v2 yet");
  await shows("Start again");
  expect(document.body.textContent).not.toContain("Private server diagnostic");
});

it.each([
  ["upgrade_work_unconfirmed", "Reconnect the affected workers", undefined],
  ["upgrade_work_unconfirmed", "Stop build-1 on worker-17.", "Stop build-1 on worker-17."],
  ["upgrade_binding_changed", "Check the address and start again.", undefined],
  ["upgrade_inventory_unavailable", "Check Automations and try again.", undefined],
  ["upgrade_gateway_key_unavailable", "Restore the original Gateway key", undefined],
] as const)("explains %s after a discarded attempt: %s", async (code, reason, projected) => {
  const latest = upgrade("available");
  latest.upgrade!.reason = projected;
  const request = await readyToSwitch(latest);
  request.mockRejectedValueOnce(refusal(code));
  await click("Switch remote access");
  await shows("Start again");
  expect(document.body.textContent).toContain(reason);
  expect(document.body.textContent).not.toContain("Private server diagnostic");
  expect(request).toHaveBeenCalledWith("openclawId.status", {});
});

it("leaves unassigned members out of Select all until reconnect", async () => {
  const status = upgrade("available");
  status.upgrade!.members![1]!.role = null;
  open(status);
  await shows("Sam · Unassigned");
  await shows("choose a role when you invite them");
  const [all, assigned, unassigned] =
    document.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  expect(unassigned?.disabled).toBe(true);
  expect(unassigned?.checked).toBe(false);
  all!.click();
  flush();
  expect(assigned?.checked).toBe(false);
  all!.click();
  flush();
  expect(assigned?.checked).toBe(true);
  expect(unassigned?.checked).toBe(false);
});

it.each([
  [
    "all",
    [
      { accountId: "morgan", role: "operator" },
      { accountId: "sam", role: "reader" },
    ],
  ],
  ["some", [{ accountId: "morgan", role: "operator" }]],
  ["duplicate labels", [{ accountId: "morgan", role: "operator" }]],
  ["none", []],
] as const)("commits only the reviewed member selection: %s", async (choice, members) => {
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  mockPrepared(Date.now() + 60000, async () => "proof");
  const status = upgrade("available");
  if (choice === "duplicate labels") {
    status.upgrade!.members![1] = { accountId: "sam", label: "Morgan", role: "operator" };
  }
  const { request } = open(status);
  await shows(choice === "duplicate labels" ? "Select all" : "Sam · reader");
  const inputs = () => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  expect(inputs().map((input) => input.checked)).toEqual([true, true, true]);
  if (choice === "duplicate labels") {
    expect(
      inputs()
        .slice(1)
        .map((input) => input.labels?.[0]?.textContent),
    ).toEqual(["Morgan (morgan) · operator", "Morgan (sam) · operator"]);
  }
  if (choice !== "all") {
    inputs()[choice === "none" ? 0 : 2]!.click();
    flush();
  }
  await click("Sign in to continue");
  await shows("Save your new recovery kit");
  expect(inputs()[0]?.checked).toBe(false);
  await click("Download as text file");
  expect(inputs()[0]?.checked).toBe(false);
  inputs()[0]!.click();
  flush();
  await click("Continue");
  await shows("Confirm and switch");
  if (choice === "duplicate labels") {
    expect(document.body.textContent).toContain("Morgan (morgan) · operator");
    expect(document.body.textContent).not.toContain("Morgan (sam)");
  } else {
    expect(document.body.textContent?.includes("Sam · reader")).toBe(choice === "all");
  }
  expect(document.body.textContent).toContain("can’t be undone");
  status.upgrade!.members![0]!.role = "reader";
  inputs()[0]!.click();
  flush();
  await click("Switch remote access");
  await shows("Remote access is ready");
  expect(request).toHaveBeenCalledWith(
    "openclawId.authority",
    expect.objectContaining({
      action: "setup_commit",
      reinvite: { members },
      confirmed: true,
      ownerProof: "proof",
    }),
  );
});
it("sends a remote admin to the claw's address instead of offering approvals", async () => {
  const remote = {
    ...active,
    channel: null,
    owner: false,
    accountSignIn: "device",
    remoteAccessSetup: "personal_admin",
  } as const;
  const people: setup.FormerPeople = {
    ownerDevices: [{ label: "Phone", state: "waiting" }],
    members: [{ label: "Sam", role: "reader", accountId: "sam", state: "not_invited" }],
    nodes: [{ name: "Studio", state: "waiting" }],
    pendingInvites: 0,
  };
  const { request, returnWith } = open(remote, remote, people);
  await shows("To approve people, the claw’s owner connects with their recovery kit.");
  const link = [...document.querySelectorAll("a")].find(
    (item) => item.textContent === "Open your address",
  );
  expect(link?.href).toBe(`https://${hostname}/`);
  await shows("Not invited");
  for (const text of ["Invite again", "Pair again", "Morning digest", "Dismiss list"]) {
    expect(document.body.textContent).not.toContain(text);
  }
  const methods = request.mock.calls.map(([method]) => method);
  expect(methods).not.toContain("openclawId.membership");
  expect(methods).not.toContain("openclawId.enrollment.pending");
  expect(document.body.textContent).not.toContain("Reconnected");
  returnWith({ ...people, ownerDevices: [{ label: "Phone", state: "reconnected" }] });
  await shows("Reconnected");
});

it("updates a remote admin's reconnect list while it stays open", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const remote = { ...active, channel: null, remoteAccessSetup: "personal_admin" } as const;
  const people = (state: "waiting" | "reconnected"): setup.FormerPeople => ({
    ownerDevices: [{ label: "Phone", state }],
    members: [],
    nodes: [],
    pendingInvites: 0,
  });
  const { request } = open(remote, remote, people("waiting"));
  await shows("Waiting");
  const read = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) =>
    method === "openclawId.formerPeople" ? people("reconnected") : read(method, params),
  );
  await vi.advanceTimersByTimeAsync(5_000);
  await shows("Reconnected");
  const reads = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request).toHaveBeenCalledTimes(reads);
});

it("only touches the reconnect rows that changed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const remote = { ...active, channel: null, remoteAccessSetup: "personal_admin" } as const;
  const people = (state: "waiting" | "paired"): setup.FormerPeople => ({
    ownerDevices: [{ label: "Phone", state: "waiting" }],
    members: [{ accountId: "sam", label: "Sam", role: "reader", state: "not_invited" }],
    nodes: [{ name: "worker-17", state }],
    pendingInvites: 0,
  });
  const { request } = open(remote, remote, people("waiting"));
  await shows("worker-17");
  const read = request.getMockImplementation()!;
  let state: "waiting" | "paired" = "waiting";
  request.mockImplementation(async (method, params) =>
    method === "openclawId.formerPeople" ? people(state) : read(method, params),
  );
  const list = document.querySelector(".remote-setup__rows")!;
  const rows = [...list.children];
  expect(rows).toHaveLength(3);
  const changed: Node[] = [];
  const observer = new MutationObserver((records) =>
    changed.push(...records.map((record) => record.target)),
  );
  observer.observe(list, { attributes: true, characterData: true, childList: true, subtree: true });
  const reads = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  await waitForSolid(() => expect(request).toHaveBeenCalledTimes(reads + 2));
  flush();
  await Promise.resolve();
  expect(changed).toEqual([]);
  state = "paired";
  await vi.advanceTimersByTimeAsync(5_000);
  await shows("Paired");
  observer.disconnect();
  expect([...list.children]).toEqual(rows);
  expect(changed.length).toBeGreaterThan(0);
  expect(changed.every((node) => rows[2]!.contains(node))).toBe(true);
});

it.each([
  ["people", "the browser that ran the upgrade", true],
  ["people", "another admin's browser", false],
  ["switching", "the browser that ran the upgrade", true],
  ["switching", "another admin's browser", false],
] as const)("reopens %s by itself only in %s", async (stage, _browser, own) => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  if (own) {
    sessionStorage.setItem(`openclaw.remoteUpgrade.${hostname}`, "1");
  }
  const status = {
    ...(stage === "people" ? active : upgrade("switching")),
    channel: null,
    owner: false,
    remoteAccessSetup: "personal_admin",
  } as const;
  const show = vi.fn<typeof showRemoteSetupDialog>().mockResolvedValue(false);
  vi.spyOn(chunks, "retryControlUiImport").mockResolvedValue({ showRemoteSetupDialog: show });
  const { h } = mountUpgrade("available", status);
  await waitForSolid(() => expect(remoteSetupAction(h.gateway)).toBeTruthy());
  if (own) {
    await waitForSolid(() => expect(show).toHaveBeenCalledOnce());
  } else {
    expect(show).not.toHaveBeenCalled();
    await remoteSetupAction(h.gateway)!.open();
    expect(show).toHaveBeenCalledOnce();
  }
});

it("still reopens the reconnect list after its first read fails", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  sessionStorage.setItem(`openclaw.remoteUpgrade.${hostname}`, "1");
  const status = { ...active, channel: null, owner: false, remoteAccessSetup: "personal_admin" };
  const show = vi.fn<typeof showRemoteSetupDialog>().mockResolvedValue(false);
  vi.spyOn(chunks, "retryControlUiImport").mockResolvedValue({ showRemoteSetupDialog: show });
  const { h, request } = mountUpgrade("available", status as OpenClawIdStatusResult);
  const respond = request.getMockImplementation()!;
  const failed = vi.fn();
  request.mockImplementation(async (method) => {
    if (method === "openclawId.formerPeople" && !failed.mock.calls.length) {
      failed();
      throw new Error("Disconnected");
    }
    return respond(method);
  });
  await waitForSolid(() => expect(failed).toHaveBeenCalledOnce());
  expect(show).not.toHaveBeenCalled();
  h.update({ phase: "reconnecting" });
  flush();
  h.update({ phase: "connected" });
  await waitForSolid(() => expect(show).toHaveBeenCalledOnce());
});

it("doesn't claim another admin's upgrade by watching it", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const { h } = mountUpgrade("available", {
    ...upgrade("switching"),
    channel: null,
    owner: false,
    accountSignIn: "device",
    remoteAccessSetup: "personal_admin",
  });
  await waitForSolid(() => expect(remoteSetupAction(h.gateway)).toBeTruthy());
  const opened = remoteSetupAction(h.gateway)!.open();
  await shows("Switching remote access…");
  expect(sessionStorage.getItem(`openclaw.remoteUpgrade.${hostname}`)).toBeNull();
  await click("Close");
  await opened;
});

it("cancels an interrupted remote upgrade with the new sign-in", async () => {
  const remote = {
    ...upgrade("preparing"),
    channel: null,
    owner: false,
    accountSignIn: "device",
    remoteAccessSetup: "personal_admin",
  } as const;
  vi.spyOn(deviceSignIn, "showDeviceSignInDialog").mockResolvedValue({
    signedIn: {
      sub: "owner",
      idToken: "held",
      email: null,
      name: null,
      exp: Date.now() / 1000 + 360,
    },
  });
  const { request } = open(remote, remote);
  await click("Sign in to cancel");
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("openclawId.authority", {
      action: "setup_cancel",
      idToken: "held",
    }),
  );
});

it("refreshes the reconnect list live and leaves the snapshot intact for later", async () => {
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
  const { request, result, updatePeople } = open(active, active, {
    ownerDevices: [{ label: "Phone", state: "waiting" }],
    members: [],
    nodes: [],
    pendingInvites: 0,
  });
  await shows("Waiting");
  await click("Copy address");
  expect(copy).toHaveBeenCalledWith(`https://${hostname}`);
  updatePeople({
    ownerDevices: [{ label: "Phone", state: "reconnected" }],
    members: [{ label: "Sam", role: "reader", accountId: "sam", state: "joined" }],
    nodes: [{ name: "Studio", state: "paired" }],
    pendingInvites: 0,
  });
  await shows("Reconnected");
  await shows("Joined");
  await shows("Paired");
  await click("Finish later");
  await result;
  expect(request).not.toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
});

it.each(["Close", "Sign in to cancel", "Wrong account"])(
  "recovers from expired setup cancellation: %s",
  async (action) => {
    vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
    const notice = vi.spyOn(toast, "showToast").mockReturnValue(true);
    mockPrepared(Date.now() + 60000, vi.fn());
    const { request, result } = open(upgrade("available"), upgrade("preparing"));
    await click("Sign in to continue");
    await click("Download as text file");
    request.mockRejectedValueOnce(refusal("setup_refused"));
    await click("Cancel");
    await shows("Sign in to cancel");
    expect(notice).not.toHaveBeenCalled();
    if (action === "Wrong account") {
      vi.mocked(account.signInWithOpenClawId).mockResolvedValueOnce({
        sub: "other",
        idToken: "other",
        email: null,
        name: null,
        exp: Date.now() / 1000 + 360,
      });
      await click("Sign in to cancel");
      await shows("Closing this dialog won’t cancel setup");
      await click("Close");
    } else {
      await click(action);
    }
    expect(await result).toBe(false);
    const signingIn = action === "Sign in to cancel";
    expect(account.signInWithOpenClawId).toHaveBeenCalledTimes(action === "Close" ? 1 : 2);
    expect(account.requestOpenClawIdLinkCode).toHaveBeenCalledTimes(1);
    expect(setup.prepareRemoteSetup).toHaveBeenCalledTimes(1);
    expect(
      request.mock.calls
        .filter(([method]) => method === "openclawId.authority")
        .map(([, params]) => params.action),
    ).toEqual(signingIn ? ["setup_cancel", "setup_cancel"] : ["setup_cancel"]);
    expect(notice).toHaveBeenCalledTimes(signingIn ? 1 : 0);
  },
);

it("warns that the new kit is inactive when canceled before save confirmation", async () => {
  const notice = vi.spyOn(toast, "showToast").mockReturnValue(true);
  mockPrepared(Date.now() + 60000, vi.fn());
  const { request, result } = open(upgrade("available"));
  await click("Sign in to continue");
  await shows("Save your new recovery kit");
  await click("Cancel");
  await result;
  expect(request).toHaveBeenCalledWith("openclawId.authority", { action: "setup_cancel" });
  expect(notice).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Setup canceled. The new kit never became active." }),
  );
});

it("does not lose device consent to activity, but resets it when the pending request changes", async () => {
  const { h, pendingDevice, request } = open(active, active, {
    ownerDevices: [],
    members: [],
    nodes: [],
    pendingInvites: 0,
  });
  await shows("No device is waiting");
  const device = {
    operationId: "one",
    code: "1234-5678",
    expiresAtMs: Date.now() + 60000,
    role: "owner",
  };
  pendingDevice(device);
  await shows(device.code);
  const checkbox = () => document.querySelector<HTMLInputElement>("input[type=checkbox]");
  checkbox()?.click();
  flush();
  expect(checkbox()?.checked).toBe(true);
  const reads = () =>
    request.mock.calls.filter(([method]) => method === "openclawId.enrollment.pending").length;
  const count = reads();
  h.emitEvent("openclawId.people.changed", { activityOnly: true });
  expect(reads()).toBe(count);
  pendingDevice({ ...device });
  await waitForSolid(() => expect(reads()).toBe(count + 1));
  expect(checkbox()?.checked).toBe(true);
  pendingDevice({ ...device, operationId: "new", code: "2345-6789" });
  await shows("2345-6789");
  expect(checkbox()?.checked).toBe(false);
});
it("asks before discarding a list when automation status is still unknown", async () => {
  const inventory = Promise.withResolvers<{ jobs: [] }>();
  const consent = vi.spyOn(confirm, "showConfirmDialog").mockResolvedValue(false);
  const { h, request } = open(
    active,
    active,
    { ownerDevices: [], members: [], nodes: [], pendingInvites: 0 },
    inventory.promise,
  );
  h.setScopes(["operator.admin"]);
  await shows("Remote access upgraded");
  await click("Dismiss list");
  expect(consent).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
  inventory.resolve({ jobs: [] });
});

it.each(["preparing", "available"] as const)(
  "refreshes changed members while %s without replaying the commit",
  async (state) => {
    vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
    mockPrepared(Date.now() + 60000, async () => "proof");
    const latest = upgrade("available");
    latest.upgrade!.members = [
      { accountId: "sam", label: "Sam", role: "reader" },
      { accountId: "new", label: "Avery", role: "operator" },
      { accountId: "morgan", label: "Morgan", role: "reader" },
    ];
    const before = upgrade("available");
    before.upgrade!.members!.push({ accountId: "removed", label: "Robin", role: "reader" });
    const { request } = open(before, latest);
    await click("Sign in to continue");
    await click("Download as text file");
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    boxes()[0]!.click();
    flush();
    await click("Continue");
    await shows("Confirm and switch");
    boxes()[0]!.click();
    flush();
    request.mockRejectedValueOnce(refusal("upgrade_members_changed"));
    if (state === "preparing") {
      request.mockResolvedValueOnce(upgrade("preparing"));
    }
    await click("Switch remote access");
    await shows("The member list changed. Review who to invite back.");
    expect(document.body.textContent).toContain("Avery · operator");
    expect(document.body.textContent).toContain("Morgan · reader");
    expect(document.body.textContent).not.toContain("Robin");
    expect(boxes().map((box) => box.checked)).toEqual([false, true, false, false]);
    expect(request).toHaveBeenCalledWith(
      "openclawId.authority",
      expect.objectContaining({
        action: "setup_commit",
        reinvite: {
          members: [
            { accountId: "morgan", role: "operator" },
            { accountId: "sam", role: "reader" },
            { accountId: "removed", role: "reader" },
          ],
        },
      }),
    );
    expect(
      request.mock.calls.filter(([, params]) => params.action === "setup_commit"),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(([, params]) => params.action === "setup_cancel"),
    ).toHaveLength(state === "preparing" ? 1 : 0);
    await click("Sign in to continue");
    await shows("Save your new recovery kit");
    expect(boxes()[0]?.checked).toBe(false);
  },
);
