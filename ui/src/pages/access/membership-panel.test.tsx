/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { accessPageView } from "../../lib/openclaw-id/access-page-view.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { rolesByAccess } from "./access-format.ts";
import type { AccessParams } from "./access-location.ts";
import { ChoiceText } from "./access-parts.tsx";
import {
  button,
  hostFor,
  link,
  linked,
  mountRouted,
  rolePicker,
} from "./people-page.test-support.tsx";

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
function setup(member = false, params: AccessParams = {}) {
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
          request: { target: { role: "member", accountId: "acct-b", label: "Web browser" } },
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
  request.mockImplementation(async (method: string, change?: { action?: string }) => {
    if (method === "openclawId.status") {
      return { ...summary };
    }
    if (method === "openclawId.people") {
      return { link: linked().link };
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected request");
    }
    if (change?.action === "list") {
      return list();
    }
    const result = await mutate(change);
    if (change?.action === "inviteMember") {
      // SAFETY: tests that create an invite resolve with its ID.
      const { inviteId } = result as { inviteId: string };
      inventory.invites.push({
        inviteId,
        label: "new@example.test",
        role: "viewer",
        kind: "member",
        expiresAtMs,
      } as (typeof inventory.invites)[number]);
    }
    return result;
  });
  return { ...harness, ...mountRouted(host, params), inventory, mutate, list, summary };
}

it("approves the displayed member, code and revision without re-reading or signing as a legacy owner", async () => {
  const { request, container, mutate, inventory } = setup(false, { request: "member:inv-a" });
  await waitForSolid(() => expect(container.textContent).toContain("ABCD-2345"));
  expect(container.textContent).toContain("acct-b");
  expect(container.querySelector(".access-detail")!.textContent).not.toContain("Builder");
  Object.assign(inventory, { revision: 4, digest: "replacement", invites: [] });
  button(container, "Codes match, approve")!.click();
  await waitForSolid(() =>
    expect(container.textContent).toContain("invited@example.test can use this claw now."),
  );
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
  const { container } = setup(true, { view: "kit" });
  await waitForSolid(() =>
    expect(container.textContent).toContain(
      "open claw.example.test in a browser approved for your account",
    ),
  );
  expect(button(container, "Get a recovery kit")).toBeUndefined();
  expect(button(container, "Get a new recovery kit")).toBeUndefined();
});

it("offers both service commands for a v2 node invitation", async () => {
  const { container, mutate, inventory } = setup(false, { view: "add" });
  const url = "openclaw-node://claw.example.test/join#v=2&inviteId=node";
  mutate.mockResolvedValue({
    inviteId: "node",
    url,
    version: "1.2.3",
    discoveryUrl: "https://discovery.example.test",
  });
  await waitForSolid(() => expect(button(container, "Add a computer")).toBeDefined());
  button(container, "Add a computer")!.click();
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
  expect(document.body.textContent).toMatch(/expires in \d+:\d\d\./);
});

it.each([
  ["an owner", false, "Choose Approve with a code instead, and sign in with the same OpenClaw ID."],
  [
    "a member",
    true,
    "Choose Approve with a code instead, sign in with the same OpenClaw ID, then choose Use another of my devices.",
  ],
])("tells %s which choices the new device will show", async (_who, member, step) => {
  const { container } = setup(member, { view: "add" });
  await waitForSolid(() => expect(container.textContent).toContain(step));
});

it("keeps a created node invitation's link when the refresh after creation fails", async () => {
  const { container, mutate, list } = setup(false, { view: "add" });
  const url = "openclaw-node://claw.example.test/join#v=2&inviteId=node";
  await waitForSolid(() => expect(button(container, "Add a computer")).toBeDefined());
  button(container, "Add a computer")!.click();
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
  const { container, mutate } = setup(false, { request: "node:inv-b" });
  await waitForSolid(() =>
    expect(container.querySelector(".access-detail")?.textContent).toContain("Builder"),
  );
  button(container.querySelector<HTMLElement>(".access-detail")!, "Review")!.click();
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
  const { container, mutate } = setup(false, { view: "invite" });
  mutate.mockResolvedValue({ inviteId: "fresh", url: "https://example.test/join#synthetic" });
  await waitForSolid(() => expect(button(container, "Create invite link")).toBeDefined());
  const profile = container.querySelector<HTMLSelectElement>(".access-form select")!;
  profile.value = "profile-1";
  profile.dispatchEvent(new Event("change", { bubbles: true }));
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "FRIEND@example.test";
  email.dispatchEvent(new Event("input", { bubbles: true }));
  const operator = container.querySelector<HTMLInputElement>('input[value="operator"]')!;
  expect(container.querySelector<HTMLInputElement>('input[value="viewer"]')!.checked).toBe(true);
  operator.click();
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
    const { container } = setup(true, { device: "other" });
    await waitForSolid(() => expect(container.textContent).toContain("Other browser"));
    await i18n.setLocale("de");
    await waitForSolid(() =>
      expect(container.textContent).toContain(
        new Date(30000).toLocaleDateString("de", {
          day: "numeric",
          month: "long",
          year: "numeric",
        }),
      ),
    );
  } finally {
    await restore();
  }
});

it("limits a member to self and prevents removal of the current device or its ancestor", async () => {
  const { host, container, open, mutate, connect } = setup(true);
  Object.assign(host.connection, { canAdmin: false });
  await waitForSolid(() => expect(container.textContent).toContain("Your role: Viewer"));
  expect(container.textContent).not.toMatch(
    /other-account|Builder|invited@example|Invite|Change role/,
  );
  for (const kept of ["Current browser", "First browser"]) {
    await open(kept);
    expect(button(container, "Remove this device")).toBeUndefined();
  }
  await open("Other browser");
  button(container, "Remove this device")!.click();
  flush();
  expect(mutate).not.toHaveBeenCalled();
  button(container, "Remove")!.click();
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
  const { container, mutate } = setup(true, { view: "kit" });
  const popup = document.createElement("iframe");
  document.body.append(popup);
  const source = popup.contentWindow!;
  const open = vi.spyOn(window, "open").mockReturnValue(source);
  await waitForSolid(() => expect(button(container, "Get a recovery kit")).toBeDefined());
  button(container, "Get a recovery kit")!.click();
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
  const { container, mutate, inventory } = setup(false, { member: "acct-a" });
  await waitForSolid(() => expect(rolePicker(container)).not.toBeNull());
  const picker = rolePicker(container)!;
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
  const { container, mutate } = setup(true, { view: "kit" });
  const popup = document.createElement("iframe");
  document.body.append(popup);
  const source = popup.contentWindow!;
  vi.spyOn(window, "open").mockReturnValue(source);
  await waitForSolid(() => expect(button(container, "Get a recovery kit")).toBeDefined());
  button(container, "Get a recovery kit")!.click();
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
    const { container, mutate } = setup(false, { request: "member:inv-a" });
    await waitForSolid(() => expect(container.textContent).toContain("ABCD-2345"));
    await vi.advanceTimersByTimeAsync(60_001);
    await waitForSolid(() => expect(container.textContent).toContain("no longer available"));
    expect(button(container, "Codes match, approve")).toBeUndefined();
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("clears only the reviewed member kit after owner confirmation", async () => {
  const { container, mutate } = setup(false, { member: "other-account" });
  await waitForSolid(() => expect(button(container, "Turn off recovery kit")).toBeDefined());
  button(container, "Turn off recovery kit")!.click();
  flush();
  expect(mutate).not.toHaveBeenCalled();
  button(container, "Turn off")!.click();
  await waitForSolid(() =>
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      ...head,
      action: "clearMemberKit",
      accountId: "other-account",
    }),
  );
});

it("says what getting a new kit and turning one off do, only when there is a kit", async () => {
  const lines = ["The kit stops working right away. Your devices stay signed in."];
  const without = setup(true, { view: "kit" });
  await waitForSolid(() => expect(button(without.container, "Get a recovery kit")).toBeDefined());
  for (const line of lines) {
    expect(without.container.textContent).not.toContain(line);
  }
  const { container, inventory, emit } = setup(true, { view: "kit" });
  Object.assign(inventory.members[0]!, { hasKit: true });
  emit();
  await waitForSolid(() => expect(button(container, "Get a new recovery kit")).toBeDefined());
  for (const line of lines) {
    expect(container.textContent).toContain(line);
  }
  expect(container.textContent).toContain("Getting a new kit stops the old one from working.");
});

const administrator = {
  name: "admin",
  defined: true,
  sessions: "write" as const,
  requiresSandbox: false,
  admin: true,
};
const inviteAdministrator = async (view: ReturnType<typeof setup>) => {
  document.body.append(view.container);
  view.inventory.roles!.push(administrator);
  await waitForSolid(() => expect(button(view.container, "Create invite link")).toBeDefined());
  view.emit();
  await waitForSolid(() =>
    expect(view.container.querySelector('input[value="admin"]')).not.toBeNull(),
  );
  const email = view.container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "friend@example.test";
  email.dispatchEvent(new Event("input", { bubbles: true }));
  view.container.querySelector<HTMLInputElement>('input[value="admin"]')!.click();
  flush();
  button(view.container, "Create invite link")!.focus();
  button(view.container, "Create invite link")!.click();
  flush();
  await Promise.resolve();
};

it("starts the next invite from the safest role, with the keyboard in its first field", async () => {
  const view = setup(false, { view: "invite" });
  const { container, mutate } = view;
  mutate.mockResolvedValue({ inviteId: "fresh", url: "https://example.test/join#synthetic" });
  await inviteAdministrator(view);
  button(container, "Create invite link")!.click();
  await waitForSolid(() => expect(button(container, "Invite someone else")).toBeDefined());
  button(container, "Invite someone else")!.click();
  flush();
  await Promise.resolve();
  expect(container.querySelector<HTMLInputElement>('input[value="viewer"]')!.checked).toBe(true);
  expect(document.activeElement).toBe(container.querySelector('input[type="email"]'));
  container.remove();
});

it("keeps the keyboard focus while an administrator invite is confirmed or canceled", async () => {
  const view = setup(false, { view: "invite" });
  await inviteAdministrator(view);
  expect(document.activeElement).toBe(button(view.container, "Cancel"));
  button(view.container, "Cancel")!.click();
  flush();
  await Promise.resolve();
  expect(document.activeElement).toBe(button(view.container, "Create invite link"));
  expect(view.mutate).not.toHaveBeenCalled();
  view.container.remove();
});

it("stays where the person went while a removal was still being saved", async () => {
  const { container, open, mutate, params } = setup(false, { member: "acct-a" });
  const saved = Promise.withResolvers<unknown>();
  mutate.mockReturnValue(saved.promise);
  await waitForSolid(() => expect(button(container, "Remove acct-a")).toBeDefined());
  button(container, "Remove acct-a")!.click();
  flush();
  button(container, "Remove")!.click();
  await open("other-account");
  saved.resolve({ ok: true });
  await waitForSolid(() => expect(container.textContent).toContain("acct-a was removed"));
  expect(params()).toEqual({ member: "other-account" });
});

it.each<AccessParams>([{ member: "other-account" }, { member: "nobody" }, { view: "invite" }])(
  "tells a member that an owner's link isn't for them, whoever it names: %o",
  async (params) => {
    const { container } = setup(true, params);
    await waitForSolid(() =>
      expect(container.querySelector(".access-detail")?.textContent).toBe(
        "Only the owner can open this.",
      ),
    );
    expect(container.querySelector(".access-back")).not.toBeNull();
  },
);

it("shows what is running before a person or their device is removed", async () => {
  const { container, inventory, open } = setup(false, { member: "acct-a" });
  const runs = [{ sessionKey: "agent:main:trip" }, { sessionKey: "agent:main:other" }];
  Object.assign(inventory.members[0]!.devices[0]!, { runs: [runs[0]] });
  Object.assign(inventory.members[0]!.devices[2]!, { runs: [runs[1]] });
  await waitForSolid(() => expect(container.textContent).toContain("Running now2 tasks"));
  await open("First browser");
  await waitForSolid(() => expect(container.textContent).toContain("Running nowTrip ideas"));
});

it.each([false, true])(
  "shows button names in bold in the steps for a new device, member=%s",
  async (member) => {
    const { container } = setup(member, { view: "add" });
    await waitForSolid(() => expect(container.querySelector(".access-steps")).not.toBeNull());
    const step = container.querySelectorAll(".access-steps li")[1]!;
    expect([...step.querySelectorAll("strong")].map((name) => name.textContent)).toEqual([
      "Approve with a code instead",
      ...(member ? ["Use another of my devices"] : []),
    ]);
    expect(step.textContent).toContain("sign in with the same OpenClaw ID");
  },
);

it("shows only the new page while a claw that was just upgraded loads its list", async () => {
  const view = setup();
  const { container, summary, list } = view;
  const upgraded = structuredClone(summary);
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
  Object.assign(summary, linked());
  view.emit();
  await waitForSolid(() => expect(container.querySelector(".ocid-access__group")).not.toBeNull());
  list.mockRejectedValueOnce(new Error("unavailable"));
  Object.assign(summary, upgraded);
  view.emit();
  await waitForSolid(() => expect(button(container, "Retry")).toBeDefined());
  expect(container.querySelector(".ocid-access__group")).toBeNull();
  button(container, "Retry")!.click();
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
});

it("replaces the page when remote access is turned off while it is open", async () => {
  const view = setup();
  const { container, summary } = view;
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
  Object.assign(summary, { link: { linked: false } });
  view.emit();
  await waitForSolid(() => expect(container.textContent).toContain("Turn on remote access before"));
  expect(container.querySelector(".access-page")).toBeNull();
  expect(container.querySelector('[aria-label="Loading remote access"]')).toBeNull();
});

it("shows whether the claw can be reached now when loading is tried again", async () => {
  const { container, summary, list } = setup();
  list.mockRejectedValueOnce(new Error("unavailable"));
  await waitForSolid(() => expect(button(container, "Retry")).toBeDefined());
  expect(container.querySelector(".access-status")!.textContent).toContain("On");
  Object.assign(summary, {
    channel: "local_operator",
    status: { state: "on", tunnel: { state: "running", relayOnline: false } },
  });
  list.mockRejectedValueOnce(new Error("unavailable"));
  button(container, "Retry")!.click();
  await waitForSolid(() =>
    expect(container.querySelector(".access-status")!.textContent).toContain(
      "Can’t be reached right now",
    ),
  );
});

it("moves the keyboard to the page only from a control that an upgrade takes away", async () => {
  for (const focused of [true, false]) {
    const view = setup(false, { request: "member:inv-a" });
    const { container, summary, list } = view;
    document.body.append(container);
    const elsewhere = document.body.appendChild(document.createElement("button"));
    const upgraded = structuredClone(summary);
    await waitForSolid(() => expect(container.textContent).toContain("ABCD-2345"));
    Object.assign(summary, linked());
    view.emit();
    const group = () => container.querySelector<HTMLElement>(".ocid-access__group a");
    await waitForSolid(() => expect(group()?.textContent).toBe("All remote access"));
    const control = group()!;
    (focused ? control : elsewhere).focus();
    expect(document.activeElement).toBe(focused ? control : elsewhere);
    list.mockRejectedValueOnce(new Error("unavailable"));
    Object.assign(summary, upgraded);
    view.emit();
    await waitForSolid(() => expect(button(container, "Retry")).toBeDefined());
    expect(document.activeElement).toBe(
      focused ? container.querySelector(".ocid-access") : elsewhere,
    );
    elsewhere.remove();
    container.remove();
  }
});

it("bolds only the button name after the sentence around it changes", () => {
  const [text, setText] = createSignal("kitOwnerBody");
  const { container } = mountSolid(() => (
    <ChoiceText text={text()} choices={{ kit: "Get a recovery kit" }} />
  ));
  expect(container.querySelector("strong")?.textContent).toBe("Get a recovery kit");
  setText("kitSave");
  flush();
  expect(container.textContent).toBe("Get a recovery kit");
  expect(container.querySelector("strong")).toBeNull();
});

async function onPhone(
  view: ReturnType<typeof setup>,
  check: (list: () => HTMLElement, detail: () => HTMLElement) => Promise<void>,
) {
  const { container } = view;
  document.body.append(container);
  Object.defineProperty(HTMLElement.prototype, "checkVisibility", {
    configurable: true,
    value(this: HTMLElement) {
      const open = container.querySelector(".access-page--detail") !== null;
      return this.isConnected && Boolean(this.closest(".access-page__detail")) === open;
    },
  });
  try {
    await waitForSolid(() =>
      expect(container.querySelector(".access-page__detail")).not.toBeNull(),
    );
    await check(
      () => container.querySelector<HTMLElement>(".access-page__list")!,
      () => container.querySelector<HTMLElement>(".access-page__detail")!,
    );
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "checkVisibility");
    container.remove();
  }
}

const goBack = (detail: HTMLElement) => {
  const back = detail.querySelector<HTMLElement>(".access-back")!;
  back.focus();
  back.click();
  flush();
};

it.each([
  ["a device", 'a[href*="device=other"]'],
  ["a person", 'a[href*="member=acct-a"]'],
  ["Add", 'a[href*="view=add"]'],
  ["Invite", 'a[href*="view=invite"]'],
  ["a join request", 'button[aria-label="Review: invited@example.test"]'],
  ["Recovery kit", 'a[href*="view=kit"]'],
  ["Something wrong?", 'a[href*="view=help"]'],
])("returns the keyboard to %s in the list after Back", async (name, selector) => {
  await onPhone(setup(name === "a device"), async (list, detail) => {
    const control = () => list().querySelector<HTMLElement>(selector);
    await waitForSolid(() => expect(control()).not.toBeNull());
    control()!.click();
    flush();
    goBack(detail());
    await waitForSolid(() => expect(document.activeElement).toBe(control()));
  });
});

it("returns the keyboard to the list after visiting a device through help", async () => {
  await onPhone(setup(true), async (list, detail) => {
    link(list(), "Something wrong?")!.click();
    flush();
    link(detail(), "I lost a device")!.click();
    flush();
    link(detail(), "Other browser")!.click();
    flush();
    expect(detail().textContent).toContain("Remove this device");
    goBack(detail());
    await waitForSolid(() => expect(document.activeElement).toBe(link(list(), "Other browser")));
  });
});

it.each<AccessParams>([
  { device: "gone" },
  { member: "gone" },
  { invite: "gone" },
  { request: "member:gone" },
])("moves the keyboard to the page after Back from something that is gone: %o", async (params) => {
  const view = setup(false, params);
  await onPhone(view, async (_list, detail) => {
    goBack(detail());
    await waitForSolid(() =>
      expect(document.activeElement).toBe(view.container.querySelector(".ocid-access")),
    );
  });
});

it.each([
  ["removing a person", { member: "acct-a" }, ["Remove acct-a", "Remove"], false],
  ["turning off a kit", { member: "other-account" }, ["Turn off recovery kit", "Turn off"], false],
  ["approving a join request", { request: "member:inv-a" }, ["Codes match, approve"], false],
  ["denying a join request", { request: "member:inv-a" }, ["Deny"], false],
  ["a removal that fails", { member: "acct-a" }, ["Remove acct-a", "Remove"], true],
] as const)("moves the keyboard to the outcome after %s", async (_name, params, steps, fails) => {
  for (const phone of [true, false]) {
    const view = setup(false, params);
    const { container, inventory, mutate } = view;
    mutate.mockImplementation(async () => {
      if (fails) {
        throw new Error("unavailable");
      }
      inventory.members = [];
      inventory.invites = [];
      return { ok: true };
    });
    const act = async () => {
      await waitForSolid(() => expect(button(container, steps[0])).toBeDefined());
      for (const step of steps) {
        button(container, step)!.focus();
        button(container, step)!.click();
        flush();
        await Promise.resolve();
      }
      await waitForSolid(() => expect(view.list).toHaveBeenCalledTimes(2));
      const outcome = () => container.querySelector('.access-page__messages > [tabindex="-1"]');
      await waitForSolid(() => expect(outcome()).not.toBeNull());
      await waitForSolid(() => expect(document.activeElement).toBe(outcome()));
    };
    if (phone) {
      await onPhone(view, act);
    } else {
      document.body.append(container);
      await act();
      container.remove();
    }
  }
});

it.each([false, true])(
  "leaves the keyboard where the person moved it while a change saves, fails=%s",
  async (fails) => {
    const view = setup(false, { member: "other-account" });
    const { container, inventory, mutate } = view;
    inventory.members[1]!.devices = [{ peerKey: "spare", label: "Spare", enrolledAtMs: 10000 }];
    const saving = Promise.withResolvers<unknown>();
    mutate.mockImplementation(() => saving.promise);
    document.body.append(container);
    await waitForSolid(() => expect(button(container, "Turn off recovery kit")).toBeDefined());
    for (const step of ["Turn off recovery kit", "Turn off"]) {
      button(container, step)!.focus();
      button(container, step)!.click();
      flush();
      await Promise.resolve();
    }
    await waitForSolid(() => expect(mutate).toHaveBeenCalledOnce());
    const device = container.querySelector<HTMLElement>(
      '.access-page__detail a[href*="device=spare"]',
    )!;
    device.focus();
    if (fails) {
      saving.reject(new Error("unavailable"));
    } else {
      saving.resolve({ ok: true });
    }
    await waitForSolid(() => expect(view.list).toHaveBeenCalledTimes(2));
    await waitForSolid(() =>
      expect(container.querySelector('.access-page__messages > [tabindex="-1"]')).not.toBeNull(),
    );
    expect(document.activeElement).toBe(device);
    container.remove();
  },
);

it.each([false, true])(
  "moves the keyboard to a new invite link unless the person has moved on, moved=%s",
  async (moved) => {
    const { container, mutate } = setup(false, { view: "invite" });
    const saving = Promise.withResolvers<unknown>();
    mutate.mockImplementation(() => saving.promise);
    document.body.append(container);
    await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
    const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    email.value = "new@example.test";
    email.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    button(container, "Create invite link")!.focus();
    button(container, "Create invite link")!.click();
    await waitForSolid(() => expect(mutate).toHaveBeenCalledOnce());
    const add = container.querySelector<HTMLElement>('.access-page__list a[href*="view=add"]')!;
    if (moved) {
      add.focus();
    }
    saving.resolve({ inviteId: "inv-new", url: "https://claw.example.test/invite" });
    const copy = () => container.querySelector('button[aria-label="Copy link"]');
    await waitForSolid(() => expect(copy()).not.toBeNull());
    await waitForSolid(() => expect(document.activeElement).toBe(moved ? add : copy()));
    container.remove();
  },
);

it("keeps a new invite link for the owner who left the page while it was being made", async () => {
  const { container, mutate, open } = setup(false, { view: "invite" });
  const saving = Promise.withResolvers<unknown>();
  mutate.mockImplementation(() => saving.promise);
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "new@example.test";
  email.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  button(container, "Create invite link")!.click();
  await waitForSolid(() => expect(mutate).toHaveBeenCalledOnce());
  await open("Recovery kit");
  saving.resolve({ inviteId: "inv-new", url: "https://claw.example.test/invite" });
  await waitForSolid(() => expect(button(container, "Turn off recovery kit") ?? true).toBeTruthy());
  container.querySelector<HTMLElement>('.access-page__list a[href*="view=invite"]')!.click();
  await waitForSolid(() =>
    expect(container.textContent).toContain("https://claw.example.test/invite"),
  );
  button(container, "Done")!.click();
  flush();
  container.querySelector<HTMLElement>('.access-page__list a[href*="view=invite"]')!.click();
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  expect(container.textContent).not.toContain("https://claw.example.test/invite");
});

it("says which join requests a phone is showing", async () => {
  await onPhone(setup(), async (list, detail) => {
    const request = "?request=member%3Ainv-a";
    await waitForSolid(() => expect(accessPageView.requestView(request)).toBe("shown"));
    link(list(), "Recovery kit")!.click();
    flush();
    expect(accessPageView.requestView(request)).toBe("hidden");
    goBack(detail());
    expect(accessPageView.requestView(request)).toBe("shown");
    list().querySelector<HTMLElement>('button[aria-label="Review: invited@example.test"]')!.click();
    flush();
    expect(accessPageView.requestView(request)).toBe("shown");
    expect(accessPageView.requestView("?request=member%3Aother")).toBe("hidden");
  });
});

it.each(["backoff", "starting", "unavailable"])(
  "doesn't call the claw reachable while its tunnel is %s",
  async (tunnel) => {
    const { container, summary, emit } = setup();
    Object.assign(summary, {
      channel: "local_operator",
      status: { state: "on", tunnel: { state: tunnel } },
    });
    emit();
    await waitForSolid(() =>
      expect(container.querySelector(".access-status")?.textContent).toContain(
        "Can’t be reached right now",
      ),
    );
  },
);

it.each([
  ["invited", ["read", "suggest", "send", undefined]],
  ["view", ["read", "suggest", "send", undefined]],
  ["suggest", ["read", "suggest", "send", undefined]],
] as const)(
  "starts an invite from the %s role with the least access when invited",
  (sessions, order) => {
    const roles = order.map((maxInvitedAccess, index) => ({
      name: String(9 - index),
      defined: true as const,
      admin: false,
      requiresSandbox: false,
      sessions,
      maxInvitedAccess,
    }));
    expect(rolesByAccess(roles.toReversed())).toEqual(roles);
  },
);

it("leaves a join request to the popup when the list on screen doesn't have it", async () => {
  const { list, emit, container } = setup();
  const known = "?request=member%3Ainv-a";
  const added = "?request=member%3Ainv-new";
  await waitForSolid(() => expect(accessPageView.requestView(known)).toBe("shown"));
  await waitForSolid(() => expect(accessPageView.requestView(added)).toBe("hidden"));
  list.mockRejectedValueOnce(new Error("unavailable"));
  emit();
  expect(accessPageView.requestView(added)).toBe("loading");
  await waitForSolid(() => expect(button(container, "Retry")).toBeDefined());
  await waitForSolid(() => expect(accessPageView.requestView(added)).toBe("hidden"));
  expect(accessPageView.requestView(known)).toBe("shown");
});

it("leaves a join request to the popup when its link opens a request that is gone", async () => {
  setup(false, { request: "member:gone" });
  await waitForSolid(() =>
    expect(accessPageView.requestView("?request=member%3Ainv-a")).toBe("shown"),
  );
  await waitForSolid(() =>
    expect(accessPageView.requestView("?request=member%3Agone")).toBe("hidden"),
  );
});

it("leaves a join request to the popup after a failed refresh even while another one runs", async () => {
  const { list, emit, container } = setup();
  const added = "?request=member%3Ainv-new";
  await waitForSolid(() =>
    expect(accessPageView.requestView("?request=member%3Ainv-a")).toBe("shown"),
  );
  const first = Promise.withResolvers<never>();
  list.mockReturnValueOnce(first.promise);
  list.mockReturnValueOnce(new Promise<never>(() => {}));
  emit();
  await waitForSolid(() => expect(list).toHaveBeenCalledTimes(2));
  emit();
  expect(accessPageView.requestView(added)).toBe("loading");
  first.reject(new Error("unavailable"));
  await waitForSolid(() => expect(list).toHaveBeenCalledTimes(3));
  expect(button(container, "Retry")).toBeDefined();
  expect(accessPageView.requestView(added)).toBe("hidden");
});

it("updates whether the claw can be reached even if the list can't be refreshed", async () => {
  const { container, summary, list, emit } = setup();
  Object.assign(summary, {
    channel: "local_operator",
    status: { state: "on", tunnel: { state: "running", relayOnline: true } },
  });
  emit();
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
  const status = () => container.querySelector(".access-status")?.textContent;
  expect(status()).toContain("On");
  Object.assign(summary, { status: { state: "on", tunnel: { state: "backoff" } } });
  list.mockRejectedValueOnce(new Error("unavailable"));
  emit();
  await waitForSolid(() => expect(status()).toContain("Can’t be reached right now"));
  expect(container.textContent).toContain("other-account");
});

it("leaves join requests to the popup on a claw that keeps the old page", async () => {
  const { container, summary, emit } = setup();
  await waitForSolid(() => expect(container.textContent).toContain("other-account"));
  Object.assign(summary, linked());
  emit();
  await waitForSolid(() => expect(container.querySelector(".ocid-access__group")).not.toBeNull());
  expect(accessPageView.requestView("?request=member%3Ainv-a")).toBe("hidden");
});

it("starts an invite from the role that may do the least in invited conversations", () => {
  const roles = (["read-only", "guarded", undefined, "full"] as const).map(
    (invitedPermission, index) => ({
      name: String(9 - index),
      defined: true as const,
      admin: false,
      requiresSandbox: false,
      sessions: "invited" as const,
      maxInvitedAccess: "send" as const,
      invitedPermission,
    }),
  );
  expect(rolesByAccess(roles.toReversed())).toEqual(roles);
});

it.each([
  ["copies the address when sharing it fails", "NotAllowedError", 1],
  ["does nothing more when sharing is canceled", "AbortError", 0],
] as const)("%s", async (_name, reason, copies) => {
  const share = vi.fn(async () => {
    throw new DOMException("no", reason);
  });
  const writeText = vi.fn(async () => undefined);
  const originals = (["share", "clipboard"] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(navigator, name)] as const,
  );
  Object.defineProperty(navigator, "share", { configurable: true, value: share });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    const { container } = setup();
    const shareButton = () => container.querySelector<HTMLElement>(".access-share");
    await waitForSolid(() => expect(shareButton()).not.toBeNull());
    shareButton()!.click();
    await waitForSolid(() => expect(share).toHaveBeenCalledOnce());
    await waitForSolid(() => expect(writeText).toHaveBeenCalledTimes(copies));
    await waitForSolid(() =>
      expect(shareButton()!.getAttribute("aria-label")).toBe(copies ? "Copied" : "Share"),
    );
  } finally {
    for (const [name, original] of originals) {
      if (original) {
        Object.defineProperty(navigator, name, original);
      } else {
        Reflect.deleteProperty(navigator, name);
      }
    }
  }
});

async function createInvite(view: ReturnType<typeof setup>) {
  const { container, mutate } = view;
  mutate.mockResolvedValueOnce({
    inviteId: "inv-new",
    url: "https://claw.example.test/invite",
  });
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "new@example.test";
  email.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  button(container, "Create invite link")!.click();
  await waitForSolid(() => expect(view.list).toHaveBeenCalledTimes(2));
}

it.each([
  ["keeps a link that still works", false],
  ["starts a new invite once the link was used or revoked anywhere", true],
])("%s when Invite is opened again", async (_name, gone) => {
  const view = setup(false, { view: "invite" });
  const { container, inventory, emit, list, open } = view;
  await createInvite(view);
  await waitForSolid(() =>
    expect(container.textContent).toContain("https://claw.example.test/invite"),
  );
  await open("Recovery kit");
  if (gone) {
    inventory.invites = inventory.invites.filter((invite) => invite.inviteId !== "inv-new");
  }
  emit();
  await waitForSolid(() => expect(list).toHaveBeenCalledTimes(3));
  await waitForSolid(() => expect(container.textContent!.includes("new@example.test")).toBe(!gone));
  container.querySelector<HTMLElement>('.access-page__list a[href*="view=invite"]')!.click();
  flush();
  expect(container.textContent!.includes("https://claw.example.test/invite")).toBe(!gone);
  expect(container.querySelector('input[type="email"]') !== null).toBe(gone);
});

it("doesn't offer an invite link that has expired", async () => {
  const view = setup(false, { view: "invite" });
  const { container, inventory } = view;
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 30 * 86_400_000);
  try {
    await createInvite(view);
  } finally {
    clock.mockRestore();
  }
  expect(inventory.invites.some((invite) => invite.inviteId === "inv-new")).toBe(true);
  expect(container.textContent).not.toContain("https://claw.example.test/invite");
});

it.each([false, true])(
  "scrolls to a late error only if the person is still on that screen, moved=%s",
  async (moved) => {
    const view = setup(false, { member: "acct-a" });
    const { container, mutate, open } = view;
    const saving = Promise.withResolvers<unknown>();
    mutate.mockImplementation(() => saving.promise);
    const scroll = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scroll,
    });
    try {
      await waitForSolid(() => expect(button(container, "Remove acct-a")).toBeDefined());
      for (const step of ["Remove acct-a", "Remove"]) {
        button(container, step)!.click();
        flush();
      }
      await waitForSolid(() => expect(mutate).toHaveBeenCalledOnce());
      if (moved) {
        await open("Recovery kit");
      }
      scroll.mockClear();
      saving.reject(new Error("unavailable"));
      await waitForSolid(() => expect(view.list).toHaveBeenCalledTimes(2));
      expect(scroll).toHaveBeenCalledTimes(moved ? 0 : 1);
    } finally {
      if (original) {
        Object.defineProperty(Element.prototype, "scrollIntoView", original);
      } else {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      }
    }
  },
);

it("starts over with the safest role when the link on screen is used elsewhere", async () => {
  const view = setup(false, { view: "invite" });
  const { container, inventory, emit } = view;
  document.body.append(container);
  await waitForSolid(() =>
    expect(container.querySelector('input[value="operator"]')).not.toBeNull(),
  );
  container.querySelector<HTMLInputElement>('input[value="operator"]')!.click();
  flush();
  await createInvite(view);
  await waitForSolid(() =>
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Copy link"]')),
  );
  inventory.invites = inventory.invites.filter((invite) => invite.inviteId !== "inv-new");
  emit();
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  expect(container.querySelector<HTMLInputElement>('input[value="viewer"]')!.checked).toBe(true);
  expect(document.activeElement).toBe(container.querySelector(".ocid-access"));
  container.remove();
});

it("expires a new link even if the list couldn't be refreshed", async () => {
  const { container, list, mutate } = setup(false, { view: "invite" });
  await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
  list.mockRejectedValue(new Error("unavailable"));
  const saving = Promise.withResolvers<unknown>();
  mutate.mockImplementation(() => saving.promise);
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "new@example.test";
  email.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 7 * 86_400_000 + 1_500);
  try {
    button(container, "Create invite link")!.click();
    await waitForSolid(() => expect(mutate).toHaveBeenCalledOnce());
  } finally {
    clock.mockRestore();
  }
  saving.resolve({ inviteId: "inv-new", url: "https://claw.example.test/invite" });
  await waitForSolid(() =>
    expect(container.textContent).toContain("https://claw.example.test/invite"),
  );
  await vi.waitFor(
    () => expect(container.textContent).not.toContain("https://claw.example.test/invite"),
    { timeout: 4_000 },
  );
});

it("retires a link when the claw shortens its deadline, even if the next refresh fails", async () => {
  const view = setup(false, { view: "invite" });
  const { container, inventory, emit, list } = view;
  await createInvite(view);
  await waitForSolid(() =>
    expect(container.textContent).toContain("https://claw.example.test/invite"),
  );
  inventory.invites.find((invite) => invite.inviteId === "inv-new")!.expiresAtMs =
    Date.now() + 1_500;
  emit();
  await waitForSolid(() => expect(list).toHaveBeenCalledTimes(3));
  expect(container.textContent).toContain("https://claw.example.test/invite");
  list.mockRejectedValue(new Error("unavailable"));
  await vi.waitFor(
    () => expect(container.textContent).not.toContain("https://claw.example.test/invite"),
    { timeout: 4_000 },
  );
});

it.each([
  ["approved", "Codes match, approve"],
  ["denied", "Deny"],
])(
  "retires a link once its request is %s, even if the list can't refresh",
  async (_name, action) => {
    const view = setup(false, { view: "invite" });
    const { container, inventory, emit, list, mutate } = view;
    await createInvite(view);
    await waitForSolid(() =>
      expect(container.textContent).toContain("https://claw.example.test/invite"),
    );
    Object.assign(
      inventory.invites.find((invite) => invite.inviteId === "inv-new")!,
      {
        pending: {
          code: "WXYZ-6789",
          request: { target: { role: "member", accountId: "acct-new", label: "Web browser" } },
        },
      },
    );
    emit();
    const review = () =>
      container.querySelector<HTMLElement>('[aria-label="Review: new@example.test"]');
    await waitForSolid(() => expect(review()).not.toBeNull());
    review()!.click();
    await waitForSolid(() => expect(button(container, action)).toBeDefined());
    list.mockRejectedValue(new Error("unavailable"));
    button(container, action)!.click();
    await waitForSolid(() => expect(mutate).toHaveBeenCalledTimes(2));
    await waitForSolid(() =>
      expect(container.querySelector(".access-page__messages .success")).not.toBeNull(),
    );
    container.querySelector<HTMLElement>('.access-page__list a[href*="view=invite"]')!.click();
    await waitForSolid(() => expect(container.querySelector('input[type="email"]')).not.toBeNull());
    expect(container.textContent).not.toContain("https://claw.example.test/invite");
  },
);
