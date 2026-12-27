/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { button, hostFor, linked } from "./people-page.test-support.tsx";
import { PeoplePage } from "./people-page.tsx";

// mock-isolation: the Control UI picker's menu is replaced by a select with the same selection contract.
vi.mock("../../components/solid/select-picker.tsx", async () => ({
  Picker: (await import("./role-picker.test-support.tsx")).TestPicker,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const identity = {
  clawId: "claw-1",
  hostname: "claw.example.test",
  generation: "gen-1",
  rootPin: "root-pin",
  accountId: "acct-a",
};
const head = { revision: 3, digest: "reviewed" };
function setup(member = false, review?: string) {
  const harness = hostFor([]);
  const { host, request } = harness;
  const summary = {
    ...linked(),
    owner: !member,
    link: { linked: true, clawId: identity.clawId },
    connection: member
      ? { kind: "member", accountId: identity.accountId, role: "viewer" }
      : { kind: "owner" },
  };
  const expiresAtMs = Date.now() + 60_000;
  const inventory = {
    ...identity,
    ...head,
    role: member ? "member" : "owner",
    roles: linked().link.roles,
    existingProfiles: [{ id: "profile-1", displayName: "Friend" }],
    currentPeerKey: "current",
    members: [
      {
        accountId: identity.accountId,
        role: "viewer",
        grantId: "grant-a",
        hasKit: false,
        devices: [
          { peerKey: "first", label: "First browser", enrolledAtMs: 10000 },
          {
            peerKey: "current",
            label: "Current browser",
            approvedByPeerKey: "first",
            enrolledAtMs: 20000,
          },
          { peerKey: "other", label: "Other browser", enrolledAtMs: 30000 },
        ],
      },
      {
        accountId: "other-account",
        role: "operator",
        grantId: "grant-b",
        devices: [],
        hasKit: true,
      },
    ],
    nodes: [],
    invites: [
      {
        inviteId: "inv-a",
        label: "invited@example.test",
        role: "viewer",
        kind: "member",
        expiresAtMs,
        pending: {
          code: "ABCD-2345",
          request: { target: { role: "member", accountId: "acct-b", label: "Firefox" } },
        },
      },
      {
        inviteId: "inv-b",
        kind: "node",
        label: "Builder",
        expiresAtMs,
        pending: {
          code: "PQRS-2345",
          request: {
            peerKey: "node",
            target: {
              role: "node",
              description: {
                display_name: "Builder",
                platform: "linux",
                commands: ["system.run"],
                caps: ["browser"],
              },
            },
          },
        },
      },
    ],
  };
  const mutate = vi.fn(async (_params: unknown): Promise<unknown> => ({ ok: true }));
  const list = vi.fn(async () => structuredClone(inventory));
  request.mockImplementation(async (method: string, params?: { action?: string }) => {
    if (method === "openclawId.status") {
      return summary;
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected request");
    }
    return params?.action === "list" ? list() : mutate(params);
  });
  const { container } = mountSolid(() => <PeoplePage host={host} params={{ request: review }} />);
  return { ...harness, inventory, mutate, list, container };
}

it("approves the displayed member, code and revision without re-reading or signing as a legacy owner", async () => {
  const { request, container, mutate, inventory } = setup(false, "member:inv-a");
  await waitForSolid(() => expect(container.textContent).toContain("ABCD-2345"));
  expect(container.textContent).toContain("acct-b");
  expect(container.textContent).not.toContain("Builder");
  Object.assign(inventory, { revision: 4, digest: "replacement", invites: [] });
  button(container, "Codes match — approve")!.click();
  await waitForSolid(() => expect(container.textContent).toContain("no longer available"));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "approve",
    inviteId: "inv-a",
    code: "ABCD-2345",
  });
  expect(request.mock.calls.map(([method]) => method)).not.toContain("openclawId.authority");
});

it("directs a native member to an approved browser instead of opening a local kit popup", async () => {
  vi.stubGlobal("webkit", {
    messageHandlers: { openclawIdSignMembership: { postMessage: vi.fn() } },
  });
  const { container } = setup(true);
  await waitForSolid(() =>
    expect(container.textContent).toContain(
      "open claw.example.test in a browser approved for your account",
    ),
  );
  expect(button(container, "Save recovery kit")).toBeUndefined();
  expect(button(container, "Get a new recovery kit")).toBeUndefined();
});

it("offers both service commands for a v2 node invitation", async () => {
  const { container, mutate, inventory } = setup();
  const url = "openclaw-node://claw.example.test/join#v=2&inviteId=node";
  mutate.mockResolvedValue({
    inviteId: "node",
    url,
    version: "1.2.3",
    discoveryUrl: "https://discovery.example.test",
  });
  await waitForSolid(() => expect(button(container, "Add node")).toBeDefined());
  button(container, "Add node")!.click();
  await waitForSolid(() =>
    expect(document.querySelector(".ocid-node-dialog input")).not.toBeNull(),
  );
  const input = document.querySelector<HTMLInputElement>(".ocid-node-dialog input")!;
  input.value = "Builder";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  Object.assign(inventory, {
    invites: [
      ...inventory.invites,
      { inviteId: "node", kind: "node", label: "Builder", expiresAtMs: Date.now() + 60_000 },
    ],
  });
  button(document.body, "Create invite")!.click();
  const suffix = `node join '${url}' --discovery-url 'https://discovery.example.test' --service`;
  await waitForSolid(() =>
    expect(document.body.textContent).toContain(`npx -y 'openclaw@1.2.3' ${suffix}`),
  );
  expect(document.body.textContent).toContain(`openclaw ${suffix}`);
});

it("keeps a created node invitation's link when the refresh after creation fails", async () => {
  const { container, mutate, list } = setup();
  const url = "openclaw-node://claw.example.test/join#v=2&inviteId=node";
  await waitForSolid(() => expect(button(container, "Add node")).toBeDefined());
  button(container, "Add node")!.click();
  await waitForSolid(() =>
    expect(document.querySelector(".ocid-node-dialog input")).not.toBeNull(),
  );
  const input = document.querySelector<HTMLInputElement>(".ocid-node-dialog input")!;
  input.value = "Builder";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  mutate.mockImplementationOnce(async () => {
    list.mockRejectedValue(new Error("Gateway unavailable"));
    return { inviteId: "node", url };
  });
  button(document.body, "Create invite")!.click();
  await waitForSolid(() => expect(document.body.textContent).toContain("Gateway unavailable"));
  expect(document.querySelector(".ocid-node-dialog__command code")?.textContent).toBe(url);
  expect(button(document.body, "Copy invite link")).toBeDefined();
});

it("reviews the node’s full code and commands and submits the reviewed node request", async () => {
  const { container, mutate } = setup(false, "node:inv-b");
  await waitForSolid(() => expect(button(container, "Review node")).toBeDefined());
  button(container, "Review node")!.click();
  await waitForSolid(() => expect(document.body.textContent).toContain("PQRS-2345"));
  expect(document.body.textContent).toContain("system.run");
  expect(document.body.textContent).not.toContain("ABCD-2345");
  button(document.body, "Codes match — approve node")!.click();
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "approve",
    inviteId: "inv-b",
    code: "PQRS-2345",
  });
});

it("issues a scoped link, preserving the selected existing profile", async () => {
  const { container, mutate } = setup();
  mutate.mockResolvedValue({ inviteId: "fresh", url: "https://example.test/join#synthetic" });
  await waitForSolid(() => expect(button(container, "Create invite link")).toBeDefined());
  const profile = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Existing person on this claw"]',
  )!;
  profile.value = "profile-1";
  profile.dispatchEvent(new Event("change", { bubbles: true }));
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "FRIEND@example.test";
  email.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  button(container, "Create invite link")!.click();
  await waitForSolid(() =>
    expect(container.textContent).toContain("https://example.test/join#synthetic"),
  );
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "inviteMember",
    audience: { kind: "email", value: "friend@example.test" },
    role: "operator",
    profileId: "profile-1",
    expiresAtMs: expect.any(Number),
  });
});

it("uses the selected language for the enrollment date on an open device list", async () => {
  const restore = captureI18nStateForTesting();
  try {
    const { container } = setup(true);
    await waitForSolid(() => expect(container.textContent).toContain("Other browser"));
    await i18n.setLocale("de");
    await waitForSolid(() =>
      expect(container.textContent).toContain(new Date(30000).toLocaleString("de")),
    );
  } finally {
    await restore();
  }
});

it("limits a member to self and prevents removal of the current device or its ancestor", async () => {
  const { host, container, mutate, connect } = setup(true);
  Object.assign(host.connection, { canAdmin: false });
  await waitForSolid(() => expect(container.textContent).toContain("Your role: Viewer"));
  expect(container.textContent).not.toMatch(
    /other-account|Builder|invited@example|Create invite|Change role/,
  );
  expect(
    [...container.querySelectorAll("button")].filter((el) => el.textContent === "Remove device"),
  ).toHaveLength(1);
  button(container, "Remove device")!.click();
  flush();
  button(container, "Remove Other browser")!.click();
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "removeDevice",
    peerKey: "other",
  });
  connect(false);
  flush();
  expect(container.textContent).not.toContain("Other browser");
});

it("accepts only the bound loader popup, sending only the public key once", async () => {
  const { container, mutate } = setup(true);
  const popup = document.createElement("iframe");
  document.body.append(popup);
  const source = popup.contentWindow!;
  const open = vi.spyOn(window, "open").mockReturnValue(source);
  await waitForSolid(() => expect(button(container, "Save recovery kit")).toBeDefined());
  button(container, "Save recovery kit")!.click();
  expect(open).toHaveBeenCalledWith(
    new URL("/_loader/v2.html?member-kit", location.href).href,
    "_blank",
  );
  const recoveryKey = "A".repeat(3456);
  const data = {
    ...identity,
    grantId: "grant-a",
    type: "ocl-v2-member-kit",
    recoveryKey,
    unrelated: "not sent",
  };
  window.dispatchEvent(
    new MessageEvent("message", { data, origin: location.origin, source: window }),
  );
  window.dispatchEvent(
    new MessageEvent("message", { data, origin: "https://other.example", source }),
  );
  expect(mutate).not.toHaveBeenCalled();
  window.dispatchEvent(new MessageEvent("message", { data, origin: location.origin, source }));
  await waitForSolid(() => expect(container.textContent).toContain("ready to use"));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "setRecoveryKey",
    recoveryKey,
  });
  popup.remove();
});

it("requires an explicit role change and refreshes after a stale refusal without resubmitting", async () => {
  const { container, mutate, inventory } = setup();
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
  const picker = container.querySelector<HTMLSelectElement>(
    '.ocid-access__row--member select[aria-label="Role"]',
  )!;
  picker.value = "operator";
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  expect(mutate).not.toHaveBeenCalled();
  mutate.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "seq_conflict" }));
  Object.assign(inventory, { revision: 4, digest: "new-head" });
  button(container, "Change role")!.click();
  await waitForSolid(() => expect(container.textContent).toContain("review the current access"));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "setRole",
    accountId: "acct-a",
    role: "operator",
  });
});

it("does not register a kit created for a previous membership grant", async () => {
  const { container, mutate } = setup(true);
  const popup = document.createElement("iframe");
  document.body.append(popup);
  const source = popup.contentWindow!;
  vi.spyOn(window, "open").mockReturnValue(source);
  await waitForSolid(() => expect(button(container, "Save recovery kit")).toBeDefined());
  button(container, "Save recovery kit")!.click();
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: location.origin,
      source,
      data: {
        ...identity,
        grantId: "old-grant",
        type: "ocl-v2-member-kit",
        recoveryKey: "A".repeat(3456),
      },
    }),
  );
  await waitForSolid(() => expect(container.textContent).toContain("could not be registered"));
  expect(mutate).not.toHaveBeenCalled();
  popup.remove();
});

it("expires an open member review at the Gateway deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const { container, mutate } = setup(false, "member:inv-a");
    await waitForSolid(() => expect(container.textContent).toContain("ABCD-2345"));
    await vi.advanceTimersByTimeAsync(60_001);
    await waitForSolid(() => expect(container.textContent).toContain("no longer available"));
    expect(button(container, "Codes match — approve")).toBeUndefined();
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("clears only the reviewed member kit after owner confirmation", async () => {
  const { container, mutate } = setup();
  await waitForSolid(() => expect(button(container, "Turn off recovery kit")).toBeDefined());
  button(container, "Turn off recovery kit")!.click();
  flush();
  expect(mutate).not.toHaveBeenCalled();
  button(container, "Turn off this recovery kit")!.click();
  await waitForSolid(() =>
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      ...head,
      action: "clearMemberKit",
      accountId: "other-account",
    }),
  );
});

it("says what getting a new kit and turning one off do, only when there is a kit", async () => {
  const lines = ["Your old kit stops working.", "you won’t have one until you make a new one."];
  const without = setup(true);
  await waitForSolid(() => expect(button(without.container, "Save recovery kit")).toBeDefined());
  for (const line of lines) {
    expect(without.container.textContent).not.toContain(line);
  }
  const { container, inventory, emit } = setup(true);
  Object.assign(inventory.members[0]!, { hasKit: true });
  emit();
  await waitForSolid(() => expect(button(container, "Get a new recovery kit")).toBeDefined());
  for (const line of lines) {
    expect(container.textContent).toContain(line);
  }
});
