/* @vitest-environment jsdom */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { renderedPickers } from "../../pages/access/role-picker.test-support.tsx";
import type { Invite } from "../../pages/access/types.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "../modal-dialog.tsx";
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

type DirectoryListener = Parameters<
  Parameters<typeof showMentionInviteDialog>[0]["subscribeDirectory"]
>[0];
let directoryChanged: DirectoryListener | undefined;
const subscribeDirectory = (listener: DirectoryListener) => {
  directoryChanged = listener;
  return () => {
    directoryChanged = undefined;
  };
};
const peopleListeners = new Set<GatewayEventListener>();
const subscribeEvents = (listener: GatewayEventListener) => {
  peopleListeners.add(listener);
  return () => peopleListeners.delete(listener);
};
let endFeature = () => {};
beforeEach(() => {
  createInvite.mockReset();
  endFeature = startOpenClawIdFeatureLifetime();
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  cleanupSolid();
  endFeature();
  peopleListeners.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const peopleChanged = (payload = {}) =>
  peopleListeners.forEach((listener) =>
    listener({ type: "event", event: "openclawId.people.changed", payload }),
  );
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
const copy = () => document.querySelector<HTMLButtonElement>('[aria-label="Copy link"]');
const ready = (label: string) => waitForSolid(() => expect(button(label)?.disabled).toBe(false));

async function inviteDana() {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    rootPub: "ed25519:root",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "admin", requiresSandbox: false, defined: true, sessions: "write", admin: true },
    ],
    invites: [
      {
        inviteId: "invite-dana",
        status: "open" as Invite["status"],
        expiresAt,
        existingProfile: { id: "placeholder-dana", displayName: "dana@example.test" },
      },
    ],
  };
  const request = vi.fn(async () => ({ link }));
  const client = { request } as unknown as GatewayBrowserClient;
  const registered = {
    inviteId: "invite-dana",
    email: "dana@example.test",
    url: "https://claw.example.test/join#secret",
    expiresAt,
    profileId: "placeholder-dana",
  };
  createInvite.mockResolvedValue(registered);
  const dana: UsersMentionableResult["users"][number] = {
    profileId: "placeholder-dana",
    displayName: "dana@example.test",
    online: false,
    invitePending: true,
  };
  const resolvePerson = vi.fn<() => Promise<typeof dana | undefined>>(async () => dana);
  const done = showMentionInviteDialog({
    client,
    email: "dana@example.test",
    resolvePerson,
    subscribeEvents,
    subscribeDirectory,
  });
  await ready("Create invite link");
  button("Create invite link")!.click();
  await ready("Invite as administrator");
  expect(createInvite).not.toHaveBeenCalled();
  const create = () => button("Invite as administrator")!.click();
  return { create, done, request, resolvePerson, dana, link, invite: link.invites[0]!, registered };
}

it("does not start a recipient lookup when registration finishes after Cancel", async () => {
  const { create, done, registered, resolvePerson } = await inviteDana();
  const pending = Promise.withResolvers<typeof registered>();
  createInvite.mockReturnValueOnce(pending.promise);
  create();
  await waitForSolid(() => expect(createInvite).toHaveBeenCalledOnce());
  button("Cancel")!.click();
  await expect(done).resolves.toBeUndefined();
  pending.resolve(registered);
  await nextTurn();
  expect(resolvePerson).not.toHaveBeenCalled();
});

it("shares the registered link while lookup is pending or failed and retries without recreating it", async () => {
  const { create, done, resolvePerson, link, dana, registered } = await inviteDana();
  const pending = Promise.withResolvers<typeof dana>();
  resolvePerson.mockReturnValueOnce(pending.promise);
  create();
  await waitForSolid(() => expect(copy()?.disabled).toBe(false));
  expect(createInvite).toHaveBeenCalledWith(
    expect.any(Function),
    link,
    "dana@example.test",
    "admin",
    true,
    { placeholder: true },
  );
  expect(resolvePerson).toHaveBeenCalledWith("dana@example.test", "placeholder-dana");
  pending.reject(new Error("timeout"));
  await ready("Retry");
  expect(copy()?.disabled).toBe(false);
  expect(document.querySelector(".ocid-access__url")?.textContent).toBe(
    "https://claw.example.test/join#secret",
  );
  const expiry = new Date(registered.expiresAt * 1000).toLocaleDateString("en", {
    month: "short",
    day: "numeric",
  });
  expect(document.body.textContent).toContain(`It expires ${expiry}.`);
  const retry = Promise.withResolvers<typeof dana>();
  resolvePerson.mockReturnValueOnce(retry.promise);
  button("Retry")!.click();
  await waitForSolid(() => expect(button("Retry")?.disabled).toBe(true));
  expect(copy()?.disabled).toBe(false);
  button("Close")!.focus();
  retry.resolve(dana);
  await ready("Mention them");
  expect(document.activeElement?.tagName).toBe("H2");
  expect(createInvite).toHaveBeenCalledOnce();
  button("Mention them")!.click();
  await expect(done).resolves.toEqual(dana);
  expect(peopleListeners.size).toBe(0);
});

it("catches up on a denial missed while disconnected without creating another link", async () => {
  const { create, done, invite, resolvePerson } = await inviteDana();
  create();
  await ready("Mention them");
  copy()!.focus();
  directoryChanged?.("offline");
  await ready("Close");
  expect(copy()).toBeNull();
  expect(document.activeElement?.tagName).toBe("H2");
  button("Close")!.focus();
  invite.status = "denied";
  directoryChanged?.("connected");
  await waitForSolid(() =>
    expect(document.body.textContent).toContain("This invitation was denied."),
  );
  expect(document.activeElement).toBe(button("Close"));
  expect(button("Mention them")).toBeUndefined();
  expect(resolvePerson).toHaveBeenCalledTimes(2);
  expect(createInvite).toHaveBeenCalledOnce();
  button("Close")!.click();
  await expect(done).resolves.toBeUndefined();
  expect(directoryChanged).toBeUndefined();
});

it("hides a link whose status could not be checked until Retry confirms it", async () => {
  const { create, request, done, dana, link, resolvePerson } = await inviteDana();
  create();
  await ready("Mention them");
  const status = Promise.withResolvers<{ link: typeof link }>();
  request.mockClear().mockReturnValueOnce(status.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  peopleChanged({ activityOnly: true });
  await vi.advanceTimersByTimeAsync(300);
  expect(request).not.toHaveBeenCalled();
  expect(copy()?.disabled).toBe(false);
  expect(button("Mention them")?.disabled).toBe(false);
  peopleChanged();
  peopleChanged();
  await vi.advanceTimersByTimeAsync(300);
  expect(request).toHaveBeenCalledOnce();
  expect(copy()).toBeNull();
  vi.useRealTimers();
  status.reject(new Error("unavailable"));
  await ready("Retry");
  expect(copy()).toBeNull();
  expect(document.body.textContent).not.toContain("It expires");
  expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(
    "Could not update this invitation. Try again.",
  );
  button("Retry")!.click();
  await ready("Mention them");
  expect(copy()?.disabled).toBe(false);
  const lookup = Promise.withResolvers<typeof dana>();
  resolvePerson.mockReturnValueOnce(lookup.promise);
  button("Mention them")!.click();
  peopleChanged();
  lookup.reject(new Error("timeout"));
  await ready("Retry");
  expect(copy()).toBeNull();
  button("Close")!.click();
  await expect(done).resolves.toBeUndefined();
});

it.each(["denied", "expired"] as const)(
  "offers Close after the invitation is %s even during a slow lookup",
  async (status) => {
    const { create, done, invite, resolvePerson, dana, registered } = await inviteDana();
    if (status === "expired") {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    }
    create();
    await ready("Mention them");
    const pending = Promise.withResolvers<typeof dana>();
    resolvePerson.mockReturnValueOnce(pending.promise);
    button("Mention them")!.focus();
    if (status === "expired") {
      await vi.advanceTimersByTimeAsync(registered.expiresAt * 1000 - Date.now());
    } else {
      invite.status = status;
      peopleChanged();
    }
    await ready("Close");
    expect(document.activeElement?.tagName).toBe("H2");
    expect(button("Close")?.classList.contains("primary")).toBe(false);
    expect(button("Mention them")).toBeUndefined();
    expect(copy()).toBeNull();
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(
      status === "expired" ? "This invitation has expired." : "This invitation was denied.",
    );
    pending.resolve(dana);
    await nextTurn();
    expect(button("Mention them")).toBeUndefined();
    button("Close")!.click();
    await expect(done).resolves.toBeUndefined();
  },
);

it.each(["approved", "pending", "another invite", "denied"] as const)(
  "rechecks the recipient on click with status %s",
  async (state) => {
    const { create, done, invite, resolvePerson, dana, link } = await inviteDana();
    create();
    await ready("Mention them");
    invite.status = state === "another invite" ? "denied" : state;
    if (state === "another invite") {
      link.invites.push({ ...invite, inviteId: "another", status: "open" });
    }
    const current =
      state === "approved" ? { profileId: "merged", displayName: "Dana", online: false } : dana;
    resolvePerson.mockResolvedValue(current);
    if (state !== "denied") {
      peopleChanged();
      await waitForSolid(() => expect(copy()).toBeNull());
      await ready("Mention them");
    }
    button("Mention them")!.click();
    if (state === "denied") {
      await ready("Close");
      button("Close")!.click();
    }
    await expect(done).resolves.toEqual(state === "denied" ? undefined : current);
  },
);

it("uses one eligibility check when Mention them starts", async () => {
  const { create, done, request, resolvePerson, dana, registered } = await inviteDana();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  create();
  await ready("Mention them");
  const pending = Promise.withResolvers<typeof dana>();
  resolvePerson.mockClear().mockReturnValueOnce(pending.promise);
  request.mockClear();
  button("Mention them")!.click();
  await nextTurn();
  await vi.advanceTimersByTimeAsync(registered.expiresAt * 1000 - Date.now());
  expect(copy()).toBeNull();
  peopleChanged();
  await vi.advanceTimersByTimeAsync(300);
  directoryChanged?.("offline");
  directoryChanged?.("connected");
  pending.resolve(dana);
  expect(request).toHaveBeenCalledOnce();
  expect(resolvePerson).toHaveBeenCalledOnce();
  await expect(done).resolves.toEqual(dana);
});

it("defaults to a role that sees only the sessions it is invited into", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    rootPub: "ed25519:root",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "operator", requiresSandbox: false, defined: true, sessions: "write", admin: false },
      { name: "guest", requiresSandbox: false, defined: true, sessions: "invited", admin: false },
    ],
  };
  const client = { request: vi.fn(async () => ({ link })) } as unknown as GatewayBrowserClient;
  createInvite.mockResolvedValue({
    inviteId: "invite-e",
    email: "e@example.test",
    url: "u",
    expiresAt: 1,
  });
  void showMentionInviteDialog({
    client,
    email: "e@example.test",
    resolvePerson: vi.fn(async () => undefined),
    subscribeEvents,
    subscribeDirectory,
  });
  await ready("Create invite link");
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(createInvite).toHaveBeenCalled());
  expect(createInvite.mock.calls.at(-1)?.[3]).toBe("guest");
});

it("asks before inviting an email that already belongs to a member", async () => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    rootPub: "ed25519:root",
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
  createInvite.mockResolvedValue({
    inviteId: "invite-dana",
    email: "dana@example.test",
    url: "u",
    expiresAt: 1,
  });
  void showMentionInviteDialog({
    client,
    email: "dana@example.test",
    resolvePerson: vi.fn(async () => undefined),
    subscribeEvents,
    subscribeDirectory,
  });
  await ready("Create invite link");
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
    rootPub: "ed25519:root",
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
    subscribeEvents,
    subscribeDirectory,
  });
  await vi.waitFor(() =>
    expect(renderedPickers.at(-1)?.options.map((option) => option.value)).toEqual(["guest"]),
  );
});

it("uses the v2 membership head and resolves the Gateway's placeholder without an owner signing key", async () => {
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "openclawId.status") {
      return { link: { linked: true, clawId: "claw-2" } };
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected legacy call");
    }
    return params?.action === "list"
      ? {
          clawId: "claw-2",
          role: "owner",
          members: [],
          invites: [],
          revision: 8,
          digest: "current",
          roles: [
            {
              name: "guest",
              defined: true,
              sessions: "invited",
              admin: false,
              requiresSandbox: false,
            },
          ],
        }
      : { url: "https://claw.test/join#synthetic", inviteId: "new", profileId: "profile-a" };
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const resolvePerson = vi.fn(async () => ({
    profileId: "profile-a",
    displayName: "friend",
    online: false,
  }));
  const done = showMentionInviteDialog({
    client,
    email: "friend@example.test",
    resolvePerson,
    subscribeEvents,
    subscribeDirectory,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Mention them")).toBeDefined());
  expect(request).toHaveBeenLastCalledWith("openclawId.membership", {
    action: "inviteMember",
    revision: 8,
    digest: "current",
    audience: { kind: "email", value: "friend@example.test" },
    role: "guest",
    expiresAtMs: expect.any(Number),
    placeholder: true,
  });
  expect(resolvePerson).toHaveBeenCalledWith("friend@example.test", "profile-a");
  button("Mention them")!.click();
  await expect(done).resolves.toMatchObject({ profileId: "profile-a" });
});

it("checks a v2 invitation against the membership inventory after People changes", async () => {
  let invites: unknown[] = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "openclawId.status") {
      return { link: { linked: true, clawId: "claw-2" } };
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected legacy call");
    }
    if (params?.action !== "list") {
      return { url: "https://claw.test/join#synthetic", inviteId: "new", profileId: "profile-a" };
    }
    return {
      clawId: "claw-2",
      role: "owner",
      members: [],
      invites,
      revision: 8,
      digest: "current",
      roles: [
        { name: "guest", defined: true, sessions: "invited", admin: false, requiresSandbox: false },
      ],
    };
  });
  void showMentionInviteDialog({
    client: { request } as unknown as GatewayBrowserClient,
    email: "friend@example.test",
    resolvePerson: vi.fn(async () => undefined),
    subscribeEvents,
    subscribeDirectory,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(copy()).not.toBeNull());
  invites = [
    {
      inviteId: "new",
      kind: "member",
      label: "friend@example.test",
      profileId: "profile-a",
      expiresAtMs: Date.now() + 60_000,
      pending: { code: "ABC123", request: {} },
    },
  ];
  peopleChanged();
  await vi.waitFor(() =>
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(
      "Their request is waiting for approval.",
    ),
  );
  invites = [];
  peopleChanged();
  await vi.waitFor(() =>
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(
      "This invitation is no longer available.",
    ),
  );
  expect(request).not.toHaveBeenCalledWith("openclawId.people", expect.anything());
});

it("refreshes a stale v2 membership head and waits for another confirmed submission", async () => {
  const guest = {
    name: "guest",
    defined: true,
    sessions: "invited",
    admin: false,
    requiresSandbox: false,
  };
  let inventory = { revision: 8, digest: "stale", roles: [guest] };
  const invites: unknown[] = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "openclawId.status") {
      return { link: { linked: true, clawId: "claw-2" } };
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected legacy call");
    }
    if (params?.action === "list") {
      return { clawId: "claw-2", role: "owner", members: [], invites: [], ...inventory };
    }
    invites.push(params);
    if (params?.revision === 8) {
      inventory = { revision: 9, digest: "current", roles: [{ ...guest, admin: true }] };
      throw Object.assign(new Error("Membership changed. Refresh the list and try again."), {
        code: "membership_changed",
      });
    }
    return { url: "https://claw.test/join#synthetic", inviteId: "new", profileId: "profile-a" };
  });
  const client = { request } as unknown as GatewayBrowserClient;
  void showMentionInviteDialog({
    client,
    email: "friend@example.test",
    resolvePerson: vi.fn(async () => undefined),
    subscribeEvents,
    subscribeDirectory,
  });
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Invite as administrator")?.disabled).toBe(false));
  expect(invites).toHaveLength(1);
  expect(document.body.textContent).toContain("Access changed or could not be updated.");
  expect(document.querySelector<HTMLInputElement>("input[type=email]")?.value).toBe(
    "friend@example.test",
  );
  button("Invite as administrator")!.click();
  await vi.waitFor(() => expect(button("Close")).toBeDefined());
  expect(invites).toEqual([
    expect.objectContaining({ revision: 8, digest: "stale" }),
    expect.objectContaining({
      action: "inviteMember",
      revision: 9,
      digest: "current",
      role: "guest",
      audience: { kind: "email", value: "friend@example.test" },
    }),
  ]);
});
