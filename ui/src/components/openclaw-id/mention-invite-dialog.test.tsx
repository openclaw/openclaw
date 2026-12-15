/* @vitest-environment jsdom */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { renderedPickers } from "../../pages/access/role-picker.test-support.tsx";
import type { Role } from "../../pages/access/types.ts";
import type { HumanMentionDirectory } from "../../pages/chat/components/chat-composer-mention-menu-state.ts";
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
const realInvites = () =>
  vi.importActual<typeof import("../../pages/access/invites.ts")>("../../pages/access/invites.ts");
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

const guest = {
  name: "guest",
  requiresSandbox: false,
  defined: true,
  sessions: "invited",
  admin: false,
} satisfies Role;

async function ownerLink(roles: Role[] = [guest]) {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  return {
    linked: true,
    clawId: "claw-1",
    hostname: "studio.example.test",
    rootPub: own,
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], cert: {} }],
    roles,
  };
}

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
  let directory: HumanMentionDirectory = {
    client,
    ownerKey: "owner",
    params: { agentId: "main" },
    inviteContext: context,
  };
  return {
    context,
    publish: source.publish,
    publishEvent: source.publishEvent,
    source: directory,
    menu: {
      get directory() {
        const current = context.gateway.snapshot.client;
        if (current && current !== directory.client) {
          directory = { ...directory, client: current };
        }
        return directory;
      },
      matchesDirectory: (next: HumanMentionDirectory | undefined) =>
        next?.client === directory.client &&
        next.ownerKey === directory.ownerKey &&
        next.inviteContext === directory.inviteContext &&
        JSON.stringify(next.params) === JSON.stringify(directory.params),
    },
  };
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
  const link = await ownerLink([
    { name: "admin", requiresSandbox: false, defined: true, sessions: "write", admin: true },
  ]);
  const client = createTestGatewayClient(() => ({ link }));
  createInvite.mockResolvedValue({
    email: "dana@example.test",
    url: "https://claw.example.test/join#secret",
    expiresAt: 1,
    publication: "ready",
    profileId: "placeholder-dana",
  });
  const dana = { profileId: "placeholder-dana", displayName: "dana@example.test", online: false };
  const requestPeople = vi.fn(async () => ({ users: [dana], truncated: false }));
  const done = showMentionInviteDialog({
    ...invitation(client),
    email: "dana@example.test",
    requestPeople,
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
  expect(requestPeople).toHaveBeenCalledWith(
    "dana@example.test",
    expect.objectContaining({ client }),
  );
  expect(document.querySelector(".ocid-access__url")).toBeNull();
  expect(document.body.textContent).toContain("This invitation expired");
  button("Mention them")!.click();
  await expect(done).resolves.toEqual({
    person: dana,
    source: expect.objectContaining({ client }),
  });
});

it("defaults to a role that sees only the sessions it is invited into", async () => {
  const link = await ownerLink([
    { name: "operator", requiresSandbox: false, defined: true, sessions: "write", admin: false },
    guest,
  ]);
  const client = createTestGatewayClient(() => ({ link }));
  createInvite.mockResolvedValue({ email: "e@example.test", url: "u", expiresAt: 1 });
  void showMentionInviteDialog({
    ...invitation(client),
    email: "e@example.test",
    requestPeople: vi.fn(async () => ({ users: [], truncated: false })),
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(createInvite).toHaveBeenCalled());
  expect(createInvite.mock.calls.at(-1)?.[3]).toBe("guest");
});

it("asks before inviting an email that already belongs to a member", async () => {
  const link = {
    ...(await ownerLink()),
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
    ...invitation(client),
    email: "dana@example.test",
    requestPeople: vi.fn(async () => ({ users: [], truncated: false })),
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dana is already a member"));
  expect(createInvite).not.toHaveBeenCalled();
  button("Create a new link anyway")!.click();
  await vi.waitFor(() => expect(createInvite).toHaveBeenCalledOnce());
});

it("offers only roles that can reach the mentioned session", async () => {
  const link = await ownerLink([
    guest,
    { name: "isolated", requiresSandbox: false, defined: true, sessions: "none", admin: false },
  ]);
  const client = createTestGatewayClient(() => ({ link }));
  void showMentionInviteDialog({
    ...invitation(client),
    email: "e@example.test",
    requestPeople: vi.fn(async () => ({ users: [], truncated: false })),
  });
  await vi.waitFor(() =>
    expect(renderedPickers.at(-1)?.options.map((option) => option.value)).toEqual(["guest"]),
  );
});

it("replays a missing unconfirmed invite only with the confirmed role", async () => {
  const link = await ownerLink();
  const real = await realInvites();
  const request = vi
    .fn()
    .mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" })
    .mockResolvedValue({ status: "missing" });
  const gateway = "wss://gateway.example.test";
  const invite = await real.createInvite(
    request,
    link,
    "dana@example.test",
    "guest",
    false,
    { placeholder: true },
    gateway,
  );
  const original = structuredClone(request.mock.calls[0]);
  for (const roles of [[], [{ ...guest, admin: true }]]) {
    await expect(
      real.retryInvitePublication(request, { ...link, roles }, gateway, invite),
    ).rejects.toMatchObject({
      code: roles.length ? "role_changed" : "role_undefined",
    });
  }
  request.mockResolvedValueOnce({ status: "missing" }).mockResolvedValueOnce({ profileId: "dana" });
  await expect(real.retryInvitePublication(request, link, gateway, invite)).resolves.toMatchObject({
    publication: "ready",
    profileId: "dana",
    url: invite.url,
  });
  expect(request.mock.calls.filter(([, body]) => body.action === "register_invite")).toEqual([
    original,
    original,
  ]);
});

it("keeps the same invitation after an owner key read fails but closes on verified removal", async () => {
  const link = await ownerLink();
  const client = createTestGatewayClient((method) =>
    method === "openclawId.people" ? { link } : { profileId: "placeholder-dana" },
  );
  createInvite.mockImplementation((await realInvites()).createInvite);
  const { source, menu, publishEvent } = invitation(client);
  const requestPeople = vi.fn(async (): Promise<UsersMentionableResult> => ({
    users: [],
    truncated: false,
  }));
  requestPeople.mockResolvedValueOnce({
    users: [{ profileId: "placeholder-dana", displayName: "Dana", online: false }],
    truncated: false,
  });
  const done = showMentionInviteDialog({
    source,
    menu,
    email: "dana@example.test",
    requestPeople,
  });
  const changed = () =>
    publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
  const url = () => document.querySelector(".ocid-access__url")?.textContent;
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  button("Mention them")!.focus();
  expect(url()).toBeTruthy();
  const original = url();
  const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
    throw new DOMException("Temporary device read failure", "UnknownError");
  });
  changed();
  await vi.waitFor(() => expect(button("Update list")).toBeDefined());
  expect(document.activeElement?.closest(".chat-mention-invite__card")).not.toBeNull();
  expect(url()).toBeUndefined();
  expect(button("Retry")).toBeUndefined();
  const update = button("Update list")!;
  update.focus();
  open.mockImplementationOnce(() => {
    throw new DOMException("Device read interrupted again", "UnknownError");
  });
  update.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Device read interrupted again"),
  );
  expect(document.activeElement).toBe(update);
  update.click();
  await vi.waitFor(() => expect(url()).toBe(original));
  expect(button("Close")?.matches(":focus")).toBe(true);
  expect(createInvite).toHaveBeenCalledOnce();
  link.ownerDevices = [];
  changed();
  await expect(done).resolves.toBeUndefined();
  expect(url()).toBeUndefined();
});

const recoveryCases = [
  "Mention them",
  "Close",
  "Claim",
  "Claim during Retry",
  "Close during lookup",
  "Role unavailable",
  "Saved invite missing",
  "Ready invite missing",
];

it.each(recoveryCases)("same invite: %s", async (action) => {
  let link = await ownerLink();
  const authority: Record<string, unknown>[] = [];
  const missing = action === "Role unavailable" || action === "Saved invite missing";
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
      if (action === "Role unavailable" || action === "Close during lookup") {
        throw Object.assign(new Error("Interrupted"), { gatewayCode: "UNAVAILABLE" });
      }
      throw Object.assign(new Error("Publication pending"), {
        details: { code: "invite_publication_pending" },
      });
    }
    if (action === "Close during lookup") {
      button("Close")!.click();
      return { status: "missing" };
    }
    if (missing) {
      return { status: "missing" };
    }
    if (action === "Mention them" && ++retries === 1) {
      throw Object.assign(
        new Error(
          "action must be check_name, prepare, commit, publish, submit, register_invite, register_node_invite, rebind_* or unlink*",
        ),
        { details: { code: "malformed" } },
      );
    }
    return action === "Mention them" && retries === 2
      ? { status: "pending" }
      : { status: "ready", profileId: "placeholder-dana" };
  });
  const client = createTestGatewayClient(request);
  const real = await realInvites();
  const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 1, 12).getTime());
  let savedUrl = "";
  let inviteId = "";
  createInvite.mockImplementation(async (...args: Parameters<typeof real.createInvite>) => {
    const invite = await real.createInvite(...args);
    savedUrl = invite.url;
    inviteId = invite.registration.inviteId;
    return invite;
  });
  const dana = { profileId: "placeholder-dana", displayName: "dana@example.test", online: false };
  const requestPeople = vi.fn(async () => ({ users: [dana], truncated: false }));
  const { context, source, menu, publishEvent, publish } = invitation(client);
  const done = showMentionInviteDialog({
    source,
    menu,
    email: "dana@example.test",
    requestPeople,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  const copy = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy link"]');
  if (action === "Close during lookup") {
    button("Retry")!.click();
    await expect(done).resolves.toBeUndefined();
    await nextTurn();
    expect(authority.map((entry) => entry.action)).toEqual([
      "register_invite",
      "retry_invite_publication",
    ]);
    return;
  }
  if (action === "Role unavailable") {
    link.roles = [{ ...guest, sessions: "none" }];
  }
  if (missing) {
    button("Retry")!.click();
    await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
    const message = document.querySelector(".chat-mention-invite [role=alert] p")?.textContent;
    expect(message).toMatch(/close.*new invitation.*@ menu/i);
    if (action === "Saved invite missing") {
      expect(document.querySelector(".chat-mention-invite details code")?.textContent).toContain(
        "invite_unknown",
      );
    }
    expect(authority.map((entry) => entry.action)).toEqual([
      "register_invite",
      "retry_invite_publication",
    ]);
    expect(message).not.toMatch(/refresh|reload|retry/i);
    expect(document.activeElement).toBe(button("Close"));
    expect(copy()).toBeNull();
    button("Close")!.click();
    await expect(done).resolves.toBeUndefined();
    return;
  }
  if (action !== "Mention them") {
    const reserved = { ...link, invites: [{ inviteId, status: "pending" }] };
    if (action === "Claim during Retry") {
      request.mockImplementationOnce(async () => {
        const previous = link;
        link = reserved;
        publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
        return { link: previous };
      });
      button("Retry")!.click();
      await vi.waitFor(() => expect(document.body.textContent).toContain("already in use"));
      expect(authority).toHaveLength(1);
      expect(copy()).toBeNull();
      button("Close")!.click();
      await expect(done).resolves.toBeUndefined();
      return;
    }
    if (action === "Claim") {
      requestPeople.mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" });
    }
    button("Retry")!.click();
    const close = button("Close")!;
    close.focus();
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText: () => writeText() } });
    const previousCopy = copy()!;
    if (action === "Ready invite missing") {
      const restored = { ...link, invites: [{ inviteId: "other", status: "open" }] };
      request.mockResolvedValueOnce({ link: restored });
      publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
      await vi.waitFor(() =>
        expect(
          document.querySelector(".chat-mention-invite [role=alert] p")?.textContent,
        ).toContain("no longer available"),
      );
      expect(copy()).toBeNull();
      expect(button("Retry")).toBeUndefined();
      expect(authority).toHaveLength(2);
      close.click();
      await expect(done).resolves.toBeUndefined();
      return;
    }
    if (action === "Claim") {
      const lookup = Promise.withResolvers<UsersMentionableResult>();
      requestPeople.mockImplementationOnce(() => lookup.promise);
      request.mockResolvedValueOnce({ link: reserved });
      button("Update list")!.click();
      previousCopy.click();
      expect(writeText).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.body.textContent).toContain("already in use"));
      expect(copy()).toBeNull();
      button("Close")!.click();
      lookup.resolve({ users: [dana], truncated: false });
      await expect(done).resolves.toBeUndefined();
      return;
    }
    expect(button("Mention them")).toBeDefined();
    expect(document.activeElement).toBe(close);
    request.mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" });
    publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
    previousCopy.click();
    expect(writeText).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button("Update list")).toBeDefined());
    expect(copy()).toBeNull();
    request.mockResolvedValueOnce({ link: reserved });
    button("Update list")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("already in use"));
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(copy()).toBeNull();
    expect(button("Mention them")).toBeDefined();
    expect(document.activeElement).toBe(close);
    const lookup = Promise.withResolvers<UsersMentionableResult>();
    requestPeople.mockImplementationOnce(() => lookup.promise);
    const connected = context.gateway.snapshot;
    publish({ ...connected, phase: "reconnecting", hello: null, selfUser: undefined });
    await vi.waitFor(() => expect(button("Mention them")).toBeUndefined());
    request.mockResolvedValueOnce({ link: reserved });
    publish(connected);
    await vi.waitFor(() => expect(document.body.textContent).toContain("already in use"));
    expect(button("Mention them")).toBeUndefined();
    expect(document.activeElement).toBe(close);
    lookup.resolve({ users: [dana], truncated: false });
    await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
    expect(document.activeElement).toBe(close);
    close.click();
    await expect(done).resolves.toBeUndefined();
    return;
  }
  expect(document.activeElement).toBe(button("Retry"));
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")).toBeNull();
  expect(button("Copy link")).toBeUndefined();
  expect(button("Mention them")).toBeUndefined();
  expect(requestPeople).not.toHaveBeenCalled();
  const message = () => document.querySelector(".chat-mention-invite [role=alert] p")?.textContent;
  expect(message()).toContain("same link");
  const retry = button("Retry")!;
  publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
  await vi.waitFor(() => expect(retry.getAttribute("aria-disabled")).toBe("true"));
  retry.click();
  await vi.waitFor(() => expect(retry.hasAttribute("aria-disabled")).toBe(false));
  expect(authority).toHaveLength(1);
  expect(document.activeElement).toBe(retry);
  request.mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" });
  button("Retry")!.click();
  await vi.waitFor(() => expect(message()).toMatch(/saved.*this page.*select Retry.*same link/i));
  expect(message()).not.toMatch(/refresh|reconnect/i);
  button("Retry")!.click();
  await vi.waitFor(() => expect(authority).toHaveLength(2));
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  expect(message()).toMatch(/recover.*this page.*Retry/i);
  expect(message()).not.toMatch(/refresh|reload/i);
  expect(copy()).toBeNull();
  button("Retry")!.click();
  await vi.waitFor(() => expect(authority).toHaveLength(3));
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  expect(document.activeElement).toBe(button("Retry"));
  expect(requestPeople).not.toHaveBeenCalled();
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")).toBeNull();
  const resumed = vi.fn(request);
  const connected = {
    ...context.gateway.snapshot,
    client: createTestGatewayClient(resumed),
  };
  publish({ ...connected, phase: "reconnecting", hello: null, selfUser: undefined });
  publish({ ...connected, selfUser: undefined });
  await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
  expect(document.activeElement?.closest(".chat-mention-invite__card")).not.toBeNull();
  publish(connected);
  await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
  clock.mockReturnValue(new Date(2026, 11, 7, 12).getTime());
  const directory = Promise.withResolvers<UsersMentionableResult>();
  requestPeople.mockImplementationOnce(() => directory.promise);
  button("Retry")!.focus();
  button("Retry")!.click();
  await vi.waitFor(() => expect(copy()).not.toBeNull());
  expect(document.querySelector(".chat-mention-invite .ocid-access__url")?.textContent).toBe(
    savedUrl,
  );
  expect(button("Retry")).toBeUndefined();
  expect(button("Mention them")).toBeUndefined();
  expect(document.activeElement?.closest(".chat-mention-invite__card")).not.toBeNull();
  const heading = document.activeElement;
  const replacement = Promise.withResolvers<UsersMentionableResult>();
  requestPeople.mockImplementationOnce(() => replacement.promise);
  publishEvent({ type: "event", event: "openclawId.people.changed", payload: {} });
  await vi.waitFor(() => expect(copy()).toBeNull());
  await vi.waitFor(() => expect(copy()).not.toBeNull());
  directory.resolve({ users: [dana], truncated: false });
  await vi.waitFor(() => expect(requestPeople).toHaveBeenCalledTimes(2));
  expect(document.activeElement).toBe(heading);
  replacement.resolve({ users: [dana], truncated: false });
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  expect(document.activeElement).toBe(button("Mention them"));
  expect(createInvite).toHaveBeenCalledOnce();
  expect(authority).toHaveLength(4);
  expect(authority[0]).toMatchObject({ action: "register_invite", placeholder: true });
  expect(authority[1]).toEqual(authority[2]);
  expect(authority[1]).toEqual(authority[3]);
  expect(resumed).toHaveBeenCalledWith("openclawId.authority", authority[3]);
  expect(Object.keys(authority[1]!).toSorted()).toEqual([
    "action",
    "clawId",
    "inviteId",
    "secretHash",
  ]);
  expect(requestPeople).toHaveBeenCalledWith(
    "dana@example.test",
    expect.objectContaining({ client: connected.client }),
  );
  expect(document.body.textContent).not.toContain("expires in 7 days");
  expect(document.body.textContent).toContain("expires Dec 8");
  requestPeople.mockRejectedValueOnce({ gatewayCode: "UNAVAILABLE" });
  publish({ ...connected, phase: "reconnecting", hello: null, selfUser: undefined });
  publish(connected);
  await vi.waitFor(() => expect(button("Update list")).toBeDefined());
  expect(document.body.textContent).not.toContain("can't be mentioned");
  const peopleChanged = (payload: Record<string, unknown>) =>
    publishEvent({ type: "event", event: "openclawId.people.changed", payload });
  const expectActivityToKeepCopy = async () => {
    const focusedCopy = copy()!;
    focusedCopy.focus();
    resumed.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      peopleChanged({ activityOnly: true });
      await vi.runOnlyPendingTimersAsync();
      expect(document.activeElement).toBe(focusedCopy);
      expect(resumed).not.toHaveBeenCalledWith("openclawId.people", expect.anything());
    } finally {
      vi.useRealTimers();
    }
  };
  await expectActivityToKeepCopy();
  const update = button("Update list")!;
  update.focus();
  requestPeople.mockRejectedValueOnce(new Error("Lookup interrupted again"));
  update.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Lookup interrupted again"));
  expect(document.activeElement).toBe(update);
  const lookup = Promise.withResolvers<UsersMentionableResult>();
  requestPeople.mockImplementationOnce(() => lookup.promise);
  update.click();
  await vi.waitFor(() => expect(update.getAttribute("aria-disabled")).toBe("true"));
  await vi.waitFor(() => expect(copy()).not.toBeNull());
  peopleChanged({});
  await vi.waitFor(() => expect(copy()).toBeNull());
  await vi.waitFor(() => expect(copy()).not.toBeNull());
  lookup.reject(new Error("Outdated lookup"));
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  expect(button("Close")?.matches(":focus")).toBe(true);
  expect(authority).toHaveLength(4);
  await expectActivityToKeepCopy();
  peopleChanged({});
  peopleChanged({ activityOnly: true });
  await vi.waitFor(() => expect(copy()).toBeNull());
  expect(document.activeElement).toBe(button("Mention them"));
  await vi.waitFor(() => expect(copy()).not.toBeNull());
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
  await expect(done).resolves.toEqual({
    person: dana,
    source: expect.objectContaining({ client: connected.client }),
  });
});
