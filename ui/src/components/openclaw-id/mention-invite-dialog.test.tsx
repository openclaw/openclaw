/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { renderedPickers } from "../../pages/access/role-picker.test-support.tsx";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { showMentionInviteDialog } from "./mention-invite-dialog.tsx";

const createInvite = vi.hoisted(() => vi.fn());
// mock-isolation: the Control UI picker's menu is replaced by a select with the same selection contract.
vi.mock("../solid/select-picker.tsx", async () => ({
  Picker: (await import("../../pages/access/role-picker.test-support.tsx")).TestPicker,
}));
vi.mock("../../pages/access/invites.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../pages/access/invites.ts")>()),
  createInvite,
}));

let endFeature = () => {};
beforeEach(() => {
  endFeature = startOpenClawIdFeatureLifetime();
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  cleanupSolid();
  endFeature();
  vi.unstubAllGlobals();
});

it("creates an administrator invite after confirmation and resolves the invitee", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "admin", requiresSandbox: false, defined: true, sessions: "write", admin: true },
    ],
  };
  const client = {
    request: vi.fn(async () => ({ link })),
  } as unknown as GatewayBrowserClient;
  createInvite.mockResolvedValue({
    email: "dana@example.test",
    url: "https://claw.example.test/join#secret",
    expiresAt: 1,
    profileId: "placeholder-dana",
  });
  const dana = { profileId: "placeholder-dana", displayName: "dana@example.test", online: false };
  const resolvePerson = vi.fn(async () => dana);
  const done = showMentionInviteDialog({ client, email: "dana@example.test", resolvePerson });
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  const address = document.querySelector('input[type="email"]')!;
  expect(
    document.getElementById(address.getAttribute("aria-describedby") ?? "")?.textContent,
  ).toContain("sign-in service");
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Invite as administrator")).toBeDefined());
  expect(createInvite).not.toHaveBeenCalled();
  button("Invite as administrator")!.click();
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  expect(createInvite).toHaveBeenCalledWith(
    expect.any(Function),
    link,
    "dana@example.test",
    "admin",
    true,
    { placeholder: true },
  );
  expect(resolvePerson).toHaveBeenCalledWith("dana@example.test", "placeholder-dana");
  button("Mention them")!.click();
  await expect(done).resolves.toEqual(dana);
});

it("defaults to a role that sees only the sessions it is invited into", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "operator", requiresSandbox: false, defined: true, sessions: "write", admin: false },
      { name: "guest", requiresSandbox: false, defined: true, sessions: "invited", admin: false },
    ],
  };
  const client = { request: vi.fn(async () => ({ link })) } as unknown as GatewayBrowserClient;
  createInvite.mockResolvedValue({ email: "e@example.test", url: "u", expiresAt: 1 });
  void showMentionInviteDialog({
    client,
    email: "e@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
  const create = () =>
    Array.from(document.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === "Create invite link",
    );
  await vi.waitFor(() => expect(create()?.disabled).toBe(false));
  create()!.click();
  await vi.waitFor(() => expect(createInvite).toHaveBeenCalled());
  expect(createInvite.mock.calls.at(-1)?.[3]).toBe("guest");
});

it("asks before inviting an email that already belongs to a member", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "guest", requiresSandbox: false, defined: true, sessions: "invited", admin: false },
    ],
    members: [
      {
        accountId: "acct-dana",
        role: "guest",
        peerKeys: [],
        email: "Dana@Example.test",
        displayName: "Dana",
      },
    ],
  };
  const client = { request: vi.fn(async () => ({ link })) } as unknown as GatewayBrowserClient;
  createInvite.mockReset();
  createInvite.mockResolvedValue({ email: "dana@example.test", url: "u", expiresAt: 1 });
  void showMentionInviteDialog({
    client,
    email: "dana@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dana is already a member"));
  expect(createInvite).not.toHaveBeenCalled();
  button("Create a new link anyway")!.click();
  await vi.waitFor(() => expect(createInvite).toHaveBeenCalledOnce());
});

it("offers only roles that can reach the mentioned session", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "guest", requiresSandbox: false, defined: true, sessions: "invited", admin: false },
      { name: "isolated", requiresSandbox: false, defined: true, sessions: "none", admin: false },
    ],
  };
  const client = { request: vi.fn(async () => ({ link })) } as unknown as GatewayBrowserClient;
  void showMentionInviteDialog({
    client,
    email: "e@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
  await vi.waitFor(() =>
    expect(renderedPickers.at(-1)?.options.map((option) => option.value)).toEqual(["guest"]),
  );
});
