/* @vitest-environment jsdom */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { renderedPickers } from "../../pages/access/role-picker.test-support.tsx";
import { createContext, createSessions } from "../../test-helpers/app-sidebar.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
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

const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );

function invitation(client: GatewayBrowserClient) {
  const source = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client,
      phase: "connected",
      selfUser: { id: "owner", identity: { type: "profile", id: "owner" } },
      hello: gatewayHelloForMethods(["openclawId.authority", "session.members.setAccess"]),
    }),
  );
  const context = createContext(source.gateway, createSessions("main", []));
  vi.spyOn(context.config, "current", "get").mockReturnValue({
    ...context.config.current,
    openclawIdEnabled: true,
  });
  return { context, publish: source.publish, publishEvent: source.publishEvent };
}

let endFeature = () => {};
beforeEach(() => {
  createInvite.mockReset();
  endFeature = startOpenClawIdFeatureLifetime();
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  cleanupSolid();
  endFeature();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
  const client = createTestGatewayClient(() => ({ link }));
  createInvite.mockResolvedValue({
    email: "dana@example.test",
    url: "https://claw.example.test/join#secret",
    expiresAt: 1,
    publication: "ready",
    profileId: "placeholder-dana",
  });
  const dana = { profileId: "placeholder-dana", displayName: "dana@example.test", online: false };
  const resolvePerson = vi.fn(async () => dana);
  const done = showMentionInviteDialog({
    context: invitation(client).context,
    client,
    email: "dana@example.test",
    resolvePerson,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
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
    client.gatewayUrl,
  );
  expect(resolvePerson).toHaveBeenCalledWith("dana@example.test", "placeholder-dana");
  expect(document.querySelector(".ocid-access__url")).toBeNull();
  expect(document.body.textContent).toContain("This invitation expired");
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
  const client = createTestGatewayClient(() => ({ link }));
  createInvite.mockResolvedValue({ email: "e@example.test", url: "u", expiresAt: 1 });
  void showMentionInviteDialog({
    context: invitation(client).context,
    client,
    email: "e@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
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
  const client = createTestGatewayClient(() => ({ link }));
  createInvite.mockResolvedValue({ email: "dana@example.test", url: "u", expiresAt: 1 });
  void showMentionInviteDialog({
    context: invitation(client).context,
    client,
    email: "dana@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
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
  const client = createTestGatewayClient(() => ({ link }));
  void showMentionInviteDialog({
    context: invitation(client).context,
    client,
    email: "e@example.test",
    resolvePerson: vi.fn(async () => undefined),
  });
  await vi.waitFor(() =>
    expect(renderedPickers.at(-1)?.options.map((option) => option.value)).toEqual(["guest"]),
  );
});

it.each(["Mention them", "Close"])("recovers the same invite: %s", async (action) => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    hostname: "studio.example.test",
    rootPub: own,
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], cert: {} }],
    roles: [
      { name: "guest", requiresSandbox: false, defined: true, sessions: "invited", admin: false },
    ],
  };
  const authority: Record<string, unknown>[] = [];
  let retries = 0;
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "openclawId.people") {
      return { link };
    }
    if (!isRecord(params)) {
      throw new Error("Missing invitation");
    }
    authority.push(params);
    if (params.action === "register_invite") {
      throw Object.assign(new Error("Publication pending"), {
        details: { code: "invite_publication_pending" },
      });
    }
    return action !== "Close" && ++retries === 1
      ? { status: "pending" }
      : { status: "ready", profileId: "placeholder-dana" };
  });
  const client = createTestGatewayClient(request);
  const real = await vi.importActual<typeof import("../../pages/access/invites.ts")>(
    "../../pages/access/invites.ts",
  );
  const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 1, 12).getTime());
  let savedUrl = "";
  createInvite.mockImplementation(async (...args: Parameters<typeof real.createInvite>) => {
    const invite = await real.createInvite(...args);
    savedUrl = invite.url;
    return invite;
  });
  const dana = { profileId: "placeholder-dana", displayName: "dana@example.test", online: false };
  const resolvePerson = vi.fn(async () => dana);
  const { context, publishEvent, publish } = invitation(client);
  const done = showMentionInviteDialog({
    context,
    client,
    email: "dana@example.test",
    resolvePerson,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  if (action === "Close") {
    button("Retry")!.click();
    const close = button("Close")!;
    close.focus();
    await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
    expect(document.activeElement).toBe(close);
    const copy = () => document.querySelector('button[aria-label="Copy link"]');
    expect(copy()).not.toBeNull();
    const reserved = {
      ...link,
      invites: [{ inviteId: authority[1]!.inviteId, status: "pending" }],
    };
    request.mockResolvedValueOnce({ link: reserved });
    publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
    await vi.waitFor(() => expect(copy()).toBeNull());
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.body.textContent).toContain("already in use");
    expect(button("Mention them")).toBeDefined();
    expect(document.activeElement).toBe(close);
    close.click();
    await expect(done).resolves.toBeUndefined();
    return;
  }
  expect(document.activeElement).toBe(button("Retry"));
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")).toBeNull();
  expect(button("Copy link")).toBeUndefined();
  expect(button("Mention them")).toBeUndefined();
  expect(resolvePerson).not.toHaveBeenCalled();
  const message = () => document.querySelector(".chat-mention-invite [role=alert] p")?.textContent;
  expect(message()).toContain("same link");
  request.mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" });
  button("Retry")!.click();
  await vi.waitFor(() => expect(message()).toMatch(/saved.*this page.*select Retry.*same link/i));
  expect(message()).not.toMatch(/refresh|reconnect/i);
  button("Retry")!.click();
  await vi.waitFor(() => expect(authority).toHaveLength(2));
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  expect(document.activeElement).toBe(button("Retry"));
  expect(resolvePerson).not.toHaveBeenCalled();
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")).toBeNull();
  const resumed = vi.fn(request);
  const connected = {
    ...context.gateway.snapshot,
    client: createTestGatewayClient(resumed),
  };
  publish({ ...connected, phase: "reconnecting", hello: null, selfUser: undefined });
  publish({ ...connected, selfUser: undefined });
  await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
  publish(connected);
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  clock.mockReturnValue(new Date(2026, 11, 7, 12).getTime());
  button("Retry")!.click();
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  expect(document.activeElement).toBe(button("Mention them"));
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")?.textContent).toBe(
    savedUrl,
  );
  expect(createInvite).toHaveBeenCalledOnce();
  expect(authority).toHaveLength(3);
  expect(authority[0]).toMatchObject({ action: "register_invite", placeholder: true });
  expect(authority[1]).toEqual(authority[2]);
  expect(resumed).toHaveBeenCalledWith("openclawId.authority", authority[2]);
  expect(Object.keys(authority[1]!).toSorted()).toEqual([
    "action",
    "clawId",
    "inviteId",
    "secretHash",
  ]);
  expect(resolvePerson).toHaveBeenCalledWith("dana@example.test", "placeholder-dana");
  expect(document.body.textContent).not.toContain("expires in 7 days");
  expect(document.body.textContent).toContain("expires Dec 8");
  const writeText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  clock.mockReturnValue(new Date(2026, 11, 8, 12).getTime());
  document.querySelector<HTMLButtonElement>('button[aria-label="Copy link"]')!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("This invitation expired"));
  expect(writeText).not.toHaveBeenCalled();
  expect(button("Close")).toBeDefined();
  expect(button("Mention them")).toBeDefined();
  expect(document.querySelector(".ocid-access__url")).toBeNull();
  button("Mention them")!.click();
  await expect(done).resolves.toEqual(dana);
});
