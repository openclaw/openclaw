/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import * as downloads from "../../lib/download.ts";
import * as account from "../../lib/openclaw-id/account.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import * as setup from "../../lib/openclaw-id/remote-setup.ts";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import * as confirm from "../confirm-dialog.ts";
import * as enrollment from "./enrollment-dialog.tsx";
import { showRemoteSetupDialog } from "./remote-setup-dialog.tsx";
let finish: () => void;
const hostname = "studio.example.test";
const bindingDigest = "A".repeat(43);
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
      impact: { ownerDevices: 1, members: 2, nodes: 3, pendingInvites: 4, automations: null },
      reason: "Check Discovery",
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
  vi.spyOn(setup, "supportsOwnerKit").mockResolvedValue(true);
});
afterEach(() => {
  finish();
  cleanupSolid();
  vi.restoreAllMocks();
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
function open(
  status: OpenClawIdStatusResult,
  next = active,
  people: setup.FormerPeople | null = null,
) {
  const request = vi.fn(async (method, params) => {
    if (method === "openclawId.status") {
      return next;
    }
    if (method === "openclawId.formerPeople") {
      return params.dismiss ? null : people;
    }
    if (method === "openclawId.membership") {
      return params.action === "list"
        ? {
            clawId: "next",
            role: "owner",
            revision: 2,
            digest: "rev",
            roles: [{ defined: true, name: "operator", admin: false }],
          }
        : {
            inviteId: "one",
            url: "https://studio.example.test/join",
            version: "1",
            discoveryUrl: "https://discovery.example.test",
          };
    }
    if (method === "cron.listSuspended") {
      return { jobs: [{ id: "one", name: "Morning digest", revision: "rev1", wasEnabled: true }] };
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
    if (params.action === "setup_resume") {
      return { published: true, clawId: "next" };
    }
    throw new Error("Unexpected call");
  });
  const client = createTestGatewayClient(request);
  const h = createGatewayHarness(client);
  const result = showRemoteSetupDialog({
    client,
    gateway: h.gateway,
    revision: h.gateway.connectionRevision,
    status,
    basePath: "",
    interrupted: false,
    attempt: vi.fn(),
  });
  return { request, result, h };
}
it.each([
  ["preparing", "Preparing remote access"],
  ["confirmed", "Address confirmed"],
  ["switching", "Switching remote access"],
  ["retiring", "Disconnecting old devices"],
] as const)("reads progress from %s without repeating confirmation", async (state, text) => {
  const { request } = open(upgrade(state));
  await shows(text);
  await click("Refresh");
  await shows("Remote access is ready");
  expect(request).not.toHaveBeenCalledWith("openclawId.authority", expect.anything());
});
it("shows the failure reason and starts again", async () => {
  open(upgrade("failed"));
  await shows("Check Discovery");
  await click("Start again");
  await shows("What changes");
});
it("explains an expired attempt", async () => {
  open(upgrade("switching"), upgrade("available"));
  await click("Refresh");
  await shows("The upgrade didn't finish");
  await click("Start again");
  await shows("What changes");
});
it("stops unsupported browsers before sign-in or setup", async () => {
  vi.mocked(setup.supportsOwnerKit).mockResolvedValue(false);
  const { request } = open(first);
  await click("Continue");
  await shows("Chrome 160");
  expect(request).not.toHaveBeenCalled();
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
});
it("resumes the first publication using a fresh sign-in and the saved digest", async () => {
  const { request } = open({
    ...first,
    protocol: active.protocol,
    pendingSetup: { hostname, bindingDigest },
  });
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
it("checks the name and cancels the prepared attempt", async () => {
  vi.spyOn(setup, "prepareRemoteSetup").mockResolvedValue({
    kit: "private",
    hostname,
    bindingDigest,
    expiresAtMs: Date.now() + 5000,
    prove: vi.fn(),
  });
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
it("targets former accounts and nodes with new invitations and dismisses explicitly", async () => {
  const { request, result } = open(active, active, {
    ownerDevices: [{ label: "Phone" }],
    members: [{ accountId: "morgan", label: "Morgan", role: "operator" }],
    nodes: [{ name: "Studio" }],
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
    expect.objectContaining({ action: "inviteNode", label: "Studio" }),
  );
  request.mockRejectedValueOnce(new Error("Unavailable"));
  await click("Dismiss list");
  await shows("Couldn’t dismiss");
  await shows("Morgan");
  await click("Dismiss list");
  expect(await result).toBe(true);
  expect(request).toHaveBeenCalledWith("openclawId.formerPeople", { dismiss: true });
});

it("opens device approval and restores only reviewed schedules after confirmation", async () => {
  const approve = vi.spyOn(enrollment, "showEnrollmentDialog").mockResolvedValue(false);
  const consent = vi
    .spyOn(confirm, "showConfirmDialog")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const { h, request } = open(active, active, {
    ownerDevices: [{ label: "Phone" }],
    members: [],
    nodes: [],
    pendingInvites: 0,
  });
  h.setScopes(["operator.admin"]);
  await shows("Morning digest");
  await click("Approve device");
  expect(approve).toHaveBeenCalledOnce();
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

it("keeps a published but inactive address in progress until registration succeeds", async () => {
  const { request } = open({ ...active, status: { state: "standby", reason: "held_elsewhere" } });
  await shows("Another copy of this claw is running");
  expect(request).not.toHaveBeenCalled();
  await click("Refresh");
  await shows("Remote access is ready");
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
  await shows("What changes");
  expect(document.body.textContent).toContain(secureDiscovery);
  expect(document.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  expect(account.signInWithOpenClawId).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("returns to the first step when setup_key reports an insecure address", async () => {
  const { request } = open(upgrade("available"));
  await click("Continue");
  await click("Sign in with OpenClaw ID");
  await shows("Your address");
  request.mockRejectedValueOnce(refusal("upgrade_requires_https"));
  await click("Continue");
  await shows(secureDiscovery);
  expect(document.body.textContent).toContain("What changes");
  expect(document.querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(true);
  expect(request.mock.calls).toEqual([["openclawId.authority", { action: "setup_key", hostname }]]);
});

it.each([
  ["upgrade_binding_changed", "Check the address and start again."],
  ["upgrade_inventory_unavailable", "Check Automations and try again."],
  ["upgrade_gateway_key_unavailable", "Restore the original Gateway key"],
])("keeps the reason for %s after the Gateway discards the attempt", async (code, reason) => {
  vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  vi.spyOn(setup, "prepareRemoteSetup").mockResolvedValue({
    kit: "private",
    hostname,
    bindingDigest,
    expiresAtMs: Date.now() + 60000,
    prove: async () => "proof",
  });
  const { request } = open(upgrade("available"), upgrade("available"));
  await click("Continue");
  await click("Sign in with OpenClaw ID");
  await shows("Your address");
  await click("Continue");
  await click("Download as text file");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  await click("Continue");
  await shows("Confirm your address");
  document.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
  flush();
  request.mockRejectedValueOnce(refusal(code));
  await click("Switch remote access");
  await shows("Start again");
  expect(document.body.textContent).toContain(reason);
  expect(document.body.textContent).not.toContain("Private server diagnostic");
  expect(request).toHaveBeenCalledWith("openclawId.status", {});
});
