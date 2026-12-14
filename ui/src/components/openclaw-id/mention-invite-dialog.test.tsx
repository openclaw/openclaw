/* @vitest-environment jsdom */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { ensureOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { renderedPickers } from "../../pages/access/role-picker.test-support.tsx";
import type { Invite } from "../../pages/access/types.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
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

const peopleListeners = new Set<() => void>();
const onPeopleChanged = (listener: () => void) => {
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

it.each([
  "pending",
  "approved",
  "unavailable",
  "missed update",
  "event during click",
  "removal during click",
  "expired",
  "denied but still eligible",
  "expired while idle",
  "failed refresh",
  "initial read failed",
])("confirms an administrator invite and resolves the current %s recipient", async (state) => {
  const own = formatEd25519PublicKey((await ensureOwnerDeviceSigner("claw-1")).publicKey);
  const link = {
    linked: true,
    clawId: "claw-1",
    ownerDevices: [{ devicePub: own, label: "This browser", peerKeys: [], approvedBy: "root" }],
    roles: [
      { name: "admin", requiresSandbox: false, defined: true, sessions: "write", admin: true },
    ],
    invites: [
      {
        inviteId: "invite-dana",
        status: "open" as Invite["status"],
        existingProfile: { id: "placeholder-dana", displayName: "dana@example.test" },
      },
    ],
  };
  const openLink = { ...link, invites: link.invites.map((invite) => ({ ...invite })) };
  const request = vi.fn(async () => ({ link }));
  const client = { request } as unknown as GatewayBrowserClient;
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  createInvite.mockResolvedValue({
    inviteId: "invite-dana",
    email: "dana@example.test",
    url: "https://claw.example.test/join#secret",
    expiresAt,
    profileId: "placeholder-dana",
  });
  const dana: UsersMentionableResult["users"][number] = {
    profileId: "placeholder-dana",
    displayName: "dana@example.test",
    online: false,
    invitePending: true,
  };
  const resolvePerson = vi.fn<() => Promise<typeof dana | undefined>>(async () => dana);
  if (state === "initial read failed") {
    resolvePerson.mockRejectedValueOnce(new Error("read unavailable"));
  }
  const done = showMentionInviteDialog({
    client,
    email: "dana@example.test",
    resolvePerson,
    onPeopleChanged,
  });
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  await vi.waitFor(() => expect(button("Create invite link")?.disabled).toBe(false));
  if (state === "expired while idle") {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  }
  button("Create invite link")!.click();
  await vi.waitFor(() => expect(button("Invite as administrator")).toBeDefined());
  expect(createInvite).not.toHaveBeenCalled();
  button("Invite as administrator")!.click();
  await vi.waitFor(() =>
    expect(button(state === "initial read failed" ? "Retry" : "Mention them")).toBeDefined(),
  );
  if (state !== "initial read failed") {
    expect(document.querySelector('[aria-label="Copy link"]')).not.toBeNull();
  }
  if (state === "pending") {
    const expiry = new Date(expiresAt * 1000).toLocaleDateString("en", {
      month: "short",
      day: "numeric",
    });
    expect(document.body.textContent).toContain(`It expires ${expiry}.`);
  }
  expect(createInvite).toHaveBeenCalledWith(
    expect.any(Function),
    link,
    "dana@example.test",
    "admin",
    true,
    { placeholder: true },
  );
  expect(resolvePerson).toHaveBeenCalledWith("dana@example.test", "placeholder-dana");
  const current =
    state === "approved"
      ? { profileId: "approved-dana", displayName: "Dana", online: false }
      : state === "pending" ||
          state === "event during click" ||
          state === "denied but still eligible" ||
          state === "expired" ||
          state === "expired while idle" ||
          state === "missed update" ||
          state === "failed refresh" ||
          state === "initial read failed"
        ? dana
        : undefined;
  link.invites[0]!.status =
    state === "approved"
      ? "approved"
      : state === "expired" || state === "expired while idle"
        ? "expired"
        : state === "failed refresh" || state === "initial read failed"
          ? "open"
          : current && state !== "denied but still eligible" && state !== "missed update"
            ? "pending"
            : "denied";
  if (state === "denied but still eligible") {
    link.invites.push({ ...link.invites[0]!, inviteId: "another-dana", status: "open" });
  }
  const expected =
    state === "expired" || state === "expired while idle" || state === "missed update"
      ? undefined
      : current;
  resolvePerson.mockResolvedValue(current);
  if (state === "approved") {
    const pending = Promise.withResolvers<typeof dana | undefined>();
    resolvePerson.mockImplementationOnce(() => pending.promise);
    peopleListeners.forEach((listener) => listener());
    await waitForSolid(() =>
      expect(document.body.textContent).toContain("Their request was approved."),
    );
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.body.textContent).not.toContain(
      "This person is not available to mention in this conversation.",
    );
    pending.resolve(current);
    await waitForSolid(() => expect(button("Mention them")?.disabled).toBe(false));
    button("Mention them")!.click();
  } else if (state === "unavailable") {
    expect(button("Mention them")?.classList.contains("primary")).toBe(true);
    const pending = Promise.withResolvers<typeof dana | undefined>();
    resolvePerson.mockImplementationOnce(() => pending.promise);
    peopleListeners.forEach((listener) => listener());
    await waitForSolid(() => expect(button("Close")?.disabled).toBe(false));
    expect(button("Close")?.getAttribute("aria-busy")).not.toBe("true");
    expect(button("Close")?.classList.contains("btn")).toBe(true);
    expect(button("Close")?.classList.contains("primary")).toBe(false);
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.body.textContent).toContain("This invitation was denied.");
    button("Close")!.click();
    pending.resolve(undefined);
    await nextTurn();
    expect(document.querySelector(".chat-mention-invite")).toBeNull();
  } else if (state === "expired while idle") {
    await vi.advanceTimersByTimeAsync(expiresAt * 1000 - Date.now());
    await waitForSolid(() => expect(button("Close")?.disabled).toBe(false));
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.body.textContent).toContain("This invitation has expired.");
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(
      "This invitation has expired.",
    );
    button("Close")!.click();
  } else if (state === "failed refresh" || state === "initial read failed") {
    if (state === "failed refresh") {
      request.mockRejectedValueOnce(new Error("read unavailable"));
      peopleListeners.forEach((listener) => listener());
    }
    await waitForSolid(() => expect(button("Retry")?.disabled).toBe(false));
    const message = "Could not update this invitation. Try again.";
    expect(button("Close")?.disabled).toBe(false);
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.body.textContent).toContain(message);
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(message);
    const retry = Promise.withResolvers<{ link: typeof link }>();
    request.mockImplementationOnce(() => retry.promise);
    button("Retry")!.click();
    await waitForSolid(() => expect(button("Retry")?.disabled).toBe(true));
    expect(document.querySelector(".ocid-access__url")).toBeNull();
    expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
    expect(document.body.textContent).not.toContain("It expires");
    expect(document.body.textContent).toContain(message);
    expect(document.querySelector("dialog")?.getAttribute("aria-description")).toBe(message);
    retry.resolve({ link });
    await waitForSolid(() => expect(button("Mention them")?.disabled).toBe(false));
    expect(document.querySelector(".ocid-access__url")?.textContent).toBe(
      "https://claw.example.test/join#secret",
    );
    expect(document.querySelector('[aria-label="Copy link"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain(message);
    expect(createInvite).toHaveBeenCalledOnce();
    button("Mention them")!.click();
  } else if (state === "event during click" || state === "removal during click") {
    const pending = Promise.withResolvers<typeof dana | undefined>();
    resolvePerson.mockImplementationOnce(() => pending.promise);
    request.mockResolvedValueOnce({ link: openLink });
    button("Mention them")!.click();
    peopleListeners.forEach((listener) => listener());
    if (state === "removal during click") {
      await waitForSolid(() => expect(button("Close")?.disabled).toBe(false));
      expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
      pending.resolve(dana);
      await nextTurn();
      await waitForSolid(() => expect(button("Close")?.disabled).toBe(false));
      expect(button("Mention them")).toBeUndefined();
      button("Close")!.click();
    } else {
      pending.resolve(current);
    }
  } else {
    if (state !== "missed update") {
      peopleListeners.forEach((listener) => listener());
      await waitForSolid(() =>
        expect(button(expected ? "Mention them" : "Close")?.disabled).toBe(false),
      );
      expect(document.querySelector(".ocid-access__url")).toBeNull();
      expect(document.querySelector('[aria-label="Copy link"]')).toBeNull();
      expect(document.body.textContent).not.toContain("It expires");
      if (state === "expired" || state === "denied but still eligible") {
        expect(document.body.textContent).toContain(
          state === "expired" ? "This invitation has expired." : "This invitation was denied.",
        );
      }
    }
    button(state === "expired" ? "Close" : "Mention them")!.click();
    if (state === "missed update") {
      await vi.waitFor(() => expect(button("Close")?.disabled).toBe(false));
      button("Close")!.click();
    }
  }
  await expect(done).resolves.toEqual(expected);
  expect(peopleListeners.size).toBe(0);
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
    onPeopleChanged,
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
    onPeopleChanged,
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
    onPeopleChanged,
  });
  await vi.waitFor(() =>
    expect(renderedPickers.at(-1)?.options.map((option) => option.value)).toEqual(["guest"]),
  );
});
