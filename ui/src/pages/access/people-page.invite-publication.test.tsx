/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import {
  deriveInviteProofKey,
  inviteSecretHash,
  parseInviteFragment,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { createInvite, retryInvitePublication } from "./invites.ts";
import { signAsOwner, thisOwnerDevice } from "./owner-signing.ts";
import {
  button,
  disposePages,
  linked,
  mountPage,
  pendingInvite,
} from "./people-page.test-support.tsx";

// mock-isolation: the picker uses the same selection contract without its popup host.
vi.mock("../../components/solid/select-picker.tsx", async () => ({
  Picker: (await import("./role-picker.test-support.tsx")).TestPicker,
}));
// mock-isolation: page tests replace the IndexedDB owner key with a fixed signing identity.
vi.mock("./owner-signing.ts", () => ({
  thisOwnerDevice: vi.fn(async (link: { ownerDevices?: Array<{ devicePub: string }> }) =>
    link.ownerDevices?.find((device) => device.devicePub === "ed25519:mine"),
  ),
  signMembershipChange: vi.fn(async (_link: unknown, target: unknown) => ({ signed: target })),
  signAsOwner: vi.fn(async (_link: unknown, _type: unknown, body: unknown) => ({ body })),
}));

const gatewayUrl = "wss://gateway.example.test";
const pending = () =>
  Object.assign(new Error("Publication pending"), {
    details: { code: "invite_publication_pending" },
  });

afterEach(() => {
  disposePages();
  vi.restoreAllMocks();
});

it("retries only publication for the original invite URL", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(pending())
    .mockResolvedValueOnce({
      status: "pending",
    })
    .mockResolvedValueOnce({ status: "ready", profileId: "saved-profile" });
  const link = linked().link;
  const saved = await createInvite(
    request,
    link,
    "friend@example.test",
    "viewer",
    false,
    { existingProfileId: "existing-person" },
    gatewayUrl,
  );
  const { url } = saved;
  const { invite_id: inviteId, secret } = parseInviteFragment(new URL(url).hash)!;
  const secretHash = await inviteSecretHash(await deriveInviteProofKey(secret));
  expect(saved.publication).toBe("pending");
  expect(request.mock.calls[0]).toEqual([
    "openclawId.authority",
    expect.objectContaining({
      action: "register_invite",
      existingProfileId: "existing-person",
      cap: {
        body: expect.objectContaining({
          invite_id: inviteId,
          single_use: true,
          secret_hash: secretHash,
        }),
      },
    }),
  ]);
  const waiting = await retryInvitePublication(request, link, gatewayUrl, saved);
  const ready = await retryInvitePublication(request, link, gatewayUrl, waiting);
  expect(waiting).toMatchObject({ publication: "pending", url });
  expect(ready).toMatchObject({ publication: "ready", url, profileId: "saved-profile" });
  expect(request.mock.calls.slice(1)).toEqual(
    [1, 2].map(() => [
      "openclawId.authority",
      {
        action: "retry_invite_publication",
        clawId: "claw-1",
        inviteId,
        secretHash,
      },
    ]),
  );
  for (const [target, targetUrl] of [
    [{ ...link, clawId: "other-claw" }, gatewayUrl],
    [{ ...link, rootPub: "other-root" }, gatewayUrl],
    [{ ...link, hostname: "other.example.test" }, gatewayUrl],
    [link, "wss://other-gateway.example.test"],
  ] as const) {
    await expect(retryInvitePublication(request, target, targetUrl, saved)).rejects.toMatchObject({
      code: "target_mismatch",
    });
  }
  expect(request).toHaveBeenCalledTimes(3);
  const refused = Object.assign(new Error("Owner required"), { details: { code: "not_owner" } });
  request.mockRejectedValueOnce(refused);
  await expect(
    createInvite(request, link, "friend@example.test", "viewer", false, undefined, gatewayUrl),
  ).rejects.toMatchObject({ message: "Owner required", details: { code: "not_owner" } });
});

async function unconfirmedInvite(profile?: { placeholder: true }) {
  const request = vi.fn().mockRejectedValueOnce(new Error("gateway closed before its response"));
  const link = linked().link;
  const prepared = await createInvite(
    request,
    link,
    "friend@example.test",
    "viewer",
    false,
    profile,
    gatewayUrl,
  );
  return { request, link, prepared };
}

it.each([true, false])(
  "reconciles a lost registration response without a new invite (saved=%s)",
  async (saved) => {
    const { request, link, prepared } = await unconfirmedInvite({ placeholder: true });
    expect(prepared.publication).toBe("unconfirmed");
    const original = request.mock.calls[0];
    request.mockResolvedValueOnce({
      status: saved ? "ready" : "missing",
      ...(saved ? { profileId: "placeholder-one" } : {}),
    });
    if (!saved) {
      request.mockResolvedValueOnce({ profileId: "placeholder-one" });
    }
    const recovered = await retryInvitePublication(request, link, gatewayUrl, prepared);
    expect(recovered).toMatchObject({
      publication: "ready",
      url: prepared.url,
      profileId: "placeholder-one",
    });
    expect(request.mock.calls[1]).toEqual([
      "openclawId.authority",
      {
        action: "retry_invite_publication",
        clawId: prepared.registration.clawId,
        inviteId: prepared.registration.inviteId,
        secretHash: prepared.registration.secretHash,
      },
    ]);
    expect(request).toHaveBeenCalledTimes(saved ? 2 : 3);
    if (!saved) {
      expect(request.mock.calls[2]).toEqual(original);
    }
  },
);

it("does not resend a missing invitation after its role gains administrator access", async () => {
  const { request, prepared } = await unconfirmedInvite();
  request.mockResolvedValueOnce({ status: "missing" });
  const changed = linked({
    roles: [
      { name: "viewer", defined: true, sessions: "view", requiresSandbox: false, admin: true },
    ],
  }).link;
  await expect(
    retryInvitePublication(request, changed, gatewayUrl, prepared),
  ).rejects.toMatchObject({ code: "role_changed" });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[1]).toMatchObject({ action: "retry_invite_publication" });
});

async function createPendingInvite(container: HTMLElement) {
  await vi.waitFor(() => expect(button(container, "Create invite link")).toBeDefined());
  const input = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  input.value = "friend@example.test";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  button(container, "Create invite link")!.click();
  await vi.waitFor(() => expect(button(container, "Retry")?.disabled).toBe(false));
}

it.each(["form closed", "list invalidated"])(
  "does not replay an unconfirmed invitation after %s during lookup",
  async (reason) => {
    const { container, request, update, emit } = await mountPage([linked({ invites: [] })]);
    const original = request.getMockImplementation()!;
    const lookup = Promise.withResolvers<{ status: string }>();
    const actions: unknown[] = [];
    request.mockImplementation(async (method, params) => {
      if (method !== "openclawId.authority") {
        return original(method, params);
      }
      actions.push(params?.action);
      if (params?.action === "register_invite") {
        throw new Error("Registration response lost");
      }
      return lookup.promise;
    });
    await createPendingInvite(container);
    button(container, "Retry")!.click();
    await vi.waitFor(() => expect(actions).toHaveLength(2));
    if (reason === "form closed") {
      update({ member: "other" });
      expect(button(container, "Retry")).toBeUndefined();
      update({});
    } else {
      emit();
    }
    request.mockClear();
    lookup.resolve({ status: "missing" });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("openclawId.status", {}));
    expect(actions).toEqual(["register_invite", "retry_invite_publication"]);
  },
);

it("keeps invitation guidance through another decision and a failed owner check, not owner loss", async () => {
  const status = linked();
  const { container, request, emit } = await mountPage([status]);
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (params?.action === "register_invite") {
      throw pending();
    }
    if (params?.action === "submit") {
      status.link = { ...status.link, invites: [] };
    }
    return original(method, params);
  });
  await createPendingInvite(container);
  button(container, "Deny")!.click();
  await vi.waitFor(() => expect(button(container, "Deny")).toBeUndefined());
  expect(container.textContent).toContain("same link");
  vi.mocked(thisOwnerDevice).mockRejectedValueOnce(new Error("Owner key unavailable"));
  emit();
  await vi.waitFor(() => expect(button(container, "Update list")).toBeDefined());
  expect(button(container, "Retry")?.disabled).toBe(true);
  button(container, "Update list")!.click();
  await vi.waitFor(() => expect(button(container, "Retry")?.disabled).toBe(false));
  status.link = { ...status.link, ownerDevices: [] };
  emit();
  await vi.waitFor(() => expect(button(container, "Retry")).toBeUndefined());
  expect(container.textContent).not.toContain("same link");
});

it("keeps the saved Access invitation across live changes and reconnect without exposing its link", async () => {
  const status = linked({ invites: [] });
  const { container, request, connect, host, emit } = await mountPage([status]);
  const original = request.getMockImplementation()!;
  const authority: Record<string, unknown>[] = [];
  let retries = 0;
  let failRefresh = false;
  request.mockImplementation(async (method, params) => {
    if (method === "openclawId.people" && failRefresh) {
      failRefresh = false;
      throw new Error("People unavailable");
    }
    if (method !== "openclawId.authority") {
      return original(method, params);
    }
    authority.push(params!);
    if (params?.action === "register_invite") {
      const cap = vi.mocked(signAsOwner).mock.lastCall![2];
      if (!("audience" in cap)) {
        throw new Error("Expected an invitation capability");
      }
      status.link = {
        ...status.link,
        invites: [
          {
            inviteId: cap.invite_id,
            label: cap.label,
            audience: cap.audience,
            role: cap.role,
            createdAt: cap.created_at,
            expiresAt: cap.expires_at,
            status: "open",
          },
        ],
      };
      throw pending();
    }
    if (++retries === 1) {
      failRefresh = true;
      throw Object.assign(new Error("Timed out"), { code: "CLIENT_TIMEOUT" });
    }
    failRefresh = retries === 3;
    return { status: retries === 2 ? "pending" : "ready" };
  });
  const originalUrl = host.connection.gatewayUrl;
  const switchConnection = (nextUrl: string) => {
    connect(false);
    Object.assign(host.connection, { gatewayUrl: nextUrl });
    connect(true);
    flush();
  };
  const checkMismatch = async () => {
    switchConnection("wss://other.example.test");
    await vi.waitFor(() => expect(button(container, "Invite someone")?.disabled).toBe(false));
    expect(container.querySelector(".ocid-access__url")).toBeNull();
    expect(button(container, "Retry")).toBeUndefined();
    expect(container.textContent).toContain("Switch back to the original connection");
    expect(container.textContent).not.toMatch(/refresh this page|select retry/i);
    failRefresh = true;
    switchConnection(originalUrl);
    await vi.waitFor(() => expect(button(container, "Update list")).toBeDefined());
    expect(button(container, "Retry")?.disabled).not.toBe(false);
    expect(container.querySelector(".ocid-access__url")).toBeNull();
    button(container, "Update list")!.click();
    await vi.waitFor(() => expect(button(container, "Update list")).toBeUndefined());
  };
  await createPendingInvite(container);
  expect(document.activeElement).toBe(button(container, "Retry"));
  expect(container.querySelector(".ocid-access__url")).toBeNull();
  expect(button(container, "Copy link")).toBeUndefined();
  const message = () =>
    container.querySelector(".ocid-access__invite-card [role=alert] p")?.textContent;
  expect(message()).toContain("same link");
  await checkMismatch();
  expect(message()).toContain("same link");
  expect(button(container, "Retry")?.disabled).toBe(false);
  expect(authority).toHaveLength(1);
  connect(false);
  flush();
  expect(button(container, "Retry")?.disabled).toBe(true);
  connect(true);
  await vi.waitFor(() => expect(button(container, "Retry")?.disabled).toBe(false));
  button(container, "Retry")!.click();
  await vi.waitFor(() => expect(authority).toHaveLength(2));
  await vi.waitFor(() => expect(button(container, "Retry")?.disabled).toBe(false));
  expect(message()).toMatch(/saved.*this page.*select Retry.*same link/i);
  expect(message()).not.toMatch(/refresh|reconnect/i);
  const readAlert = () => container.querySelector(".ocid-access > [role=alert]");
  expect(readAlert()?.querySelector("code")?.textContent).toBe("People unavailable");
  expect(readAlert()?.querySelector("p")?.textContent).toMatch(/people/i);
  expect(readAlert()?.querySelector("p")?.textContent).not.toMatch(/refresh|reload|reconnect/i);
  button(container, "Retry")!.click();
  await vi.waitFor(() => expect(authority).toHaveLength(3));
  await vi.waitFor(() => expect(button(container, "Retry")?.disabled).toBe(false));
  expect(readAlert()).toBeNull();
  expect(document.activeElement).toBe(button(container, "Retry"));
  expect(container.querySelector(".ocid-access__url")).toBeNull();
  button(container, "Retry")!.click();
  await vi.waitFor(() => expect(button(container, "Copy link")).toBeDefined());
  expect(document.activeElement).toBe(button(container, "Copy link"));
  expect(authority[1]).toEqual(authority[2]);
  expect(authority[2]).toEqual(authority[3]);
  const url = container.querySelector(".ocid-access__url")!.textContent!;
  const { invite_id: inviteId } = parseInviteFragment(new URL(url).hash)!;
  expect(inviteId).toBe(authority[1]!.inviteId);
  expect(status.link.invites?.[0]?.inviteId).toBe(inviteId);
  expect(readAlert()?.querySelector("p")?.textContent).toBe("Could not update the list of people.");
  button(container, "Update list")!.click();
  await vi.waitFor(() => expect(readAlert()).toBeNull());
  expect(container.querySelector(".ocid-access__url")?.textContent).toBe(url);
  expect(authority).toHaveLength(4);
  expect(authority.filter((call) => call.action === "register_invite")).toHaveLength(1);
  emit({ activityOnly: true });
  flush();
  expect(container.querySelector(".ocid-access__url")?.textContent).toBe(url);
  for (const invalidate of [
    emit,
    () => emit({ activityOnly: "true" }),
    () => {
      connect(false);
      connect(true);
    },
  ]) {
    failRefresh = true;
    button(container, "Copy link")!.focus();
    invalidate();
    emit({ activityOnly: true });
    flush();
    expect(button(container, "Copy link")).toBeUndefined();
    expect(document.activeElement).toBe(button(container, "Invite someone"));
    await vi.waitFor(() => expect(button(container, "Update list")).toBeDefined());
    expect(container.querySelector(".ocid-access__url")).toBeNull();
    expect(button(container, "Retry")).toBeUndefined();
    button(container, "Update list")!.click();
    await vi.waitFor(() => expect(button(container, "Copy link")).toBeDefined());
    expect(container.querySelector(".ocid-access__url")?.textContent).toBe(url);
  }
  button(container, "Copy link")!.focus();
  connect(false);
  flush();
  expect(container.querySelector(".ocid-access__url")).toBeNull();
  expect(button(container, "Invite someone")?.disabled).toBe(true);
  expect(document.activeElement).toBe(
    container.querySelector(".ocid-access__created [role=status]"),
  );
  await checkMismatch();
  expect(message()).toBeUndefined();
  expect(container.querySelector(".ocid-access__url")?.textContent).toBe(url);
  expect(button(container, "Retry")).toBeUndefined();
  const staleCopy = button(container, "Copy link")!;
  staleCopy.focus();
  connect(false);
  flush();
  status.link = { ...status.link, invites: [pendingInvite] };
  connect(true);
  await vi.waitFor(() => expect(button(container, "Deny")).toBeDefined());
  expect(container.querySelector(".ocid-access__url")).toBeNull();
  expect(button(container, "Copy link")).toBeUndefined();
  expect(button(container, "Retry")).toBeUndefined();
  expect(message()).toContain("no longer available");
  expect(button(container, "Invite someone")?.disabled).toBe(false);
  expect(authority).toHaveLength(4);
});

it.each(["refused", "expired during refresh", "reserved"])(
  "ends Retry without revealing another link when %s",
  async (reason) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 1));
    const status = linked();
    const { container, request } = await mountPage([status]);
    const original = request.getMockImplementation()!;
    const actions: unknown[] = [];
    request.mockImplementation(async (method, params) => {
      if (
        method === "openclawId.people" &&
        actions.length === 2 &&
        reason === "expired during refresh"
      ) {
        clock.mockReturnValue(Date.UTC(2026, 11, 8));
      }
      if (method !== "openclawId.authority") {
        return original(method, params);
      }
      actions.push(params?.action);
      if (params?.action === "register_invite") {
        throw pending();
      }
      if (params?.action === "submit") {
        status.link = { ...status.link, invites: [] };
        return {};
      }
      if (reason === "refused") {
        throw Object.assign(new Error("Expired"), { details: { code: "expired" } });
      }
      if (reason === "reserved") {
        status.link = {
          ...status.link,
          invites: [{ ...pendingInvite, inviteId: String(params?.inviteId) }],
        };
      }
      return { status: "ready" };
    });
    await createPendingInvite(container);
    button(container, "Retry")!.click();
    button(container, "Retry")!.blur();
    await vi.waitFor(() =>
      expect(
        container.querySelector(".ocid-access__invite-card [role=alert] p")?.textContent,
      ).toContain(reason === "reserved" ? "already in use" : "This invitation expired"),
    );
    expect(button(container, "Retry")).toBeUndefined();
    expect(button(container, "Copy link")).toBeUndefined();
    expect(document.activeElement).toBe(button(container, "Invite someone"));
    expect(container.querySelector(".ocid-access__url")).toBeNull();
    expect(actions).toEqual(["register_invite", "retry_invite_publication"]);
    await vi.waitFor(() => expect(button(container, "Invite someone")?.disabled).toBe(false));
    const alert = container.querySelector(".ocid-access__invite-card [role=alert]")!;
    button(container, "Invite someone")!.blur();
    button(container, "Deny")!.click();
    await vi.waitFor(() =>
      expect(container.textContent).toContain("No one is waiting for approval."),
    );
    expect(button(container, "Retry")).toBeUndefined();
    expect(container.querySelector(".ocid-access__url")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(alert.isConnected).toBe(true);
    button(container, "Invite someone")!.click();
    flush();
    expect(button(container, "Create invite link")).toBeDefined();
    expect(container.querySelector(".ocid-access__invite-card [role=alert]")).toBeNull();
    expect(actions).toEqual(["register_invite", "retry_invite_publication", "submit"]);
  },
);
