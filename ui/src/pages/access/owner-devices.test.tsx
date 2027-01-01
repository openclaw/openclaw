/* @vitest-environment jsdom */
import { createRoot, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { openClawIdMenuEntries } from "../../components/openclaw-id/account-menu.tsx";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { button, hostFor, linked, mountRouted } from "./people-page.test-support.tsx";

// mock-isolation: the Control UI picker's menu is replaced by a select with the same selection contract.
vi.mock("../../components/solid/select-picker.tsx", async () => ({
  Picker: (await import("./role-picker.test-support.tsx")).TestPicker,
}));

const link = { linked: true, clawId: "claw-1" };

it("offers Signed-in devices on a v2 owner tunnel", () => {
  const status: OpenClawIdStatusResult = {
    link,
    status: { state: "on" },
    channel: "tunnel",
    owner: true,
    remoteAccessSetup: null,
    connection: { kind: "owner", deviceLabel: "Laptop", ownerAccountId: "owner" },
    accountSignIn: null,
    services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null, clientId: null },
  };
  createRoot((dispose) => {
    try {
      expect(openClawIdMenuEntries(status)).toContainEqual(
        expect.objectContaining({
          id: "openclaw-id:devices",
          label: "Signed-in devices",
        }),
      );
    } finally {
      dispose();
    }
  });
});

function setup(member = false) {
  const { emit, host, request } = hostFor([]);
  const device = (
    peerKey: string,
    label: string,
    removable: boolean,
    approvedByPeerKey?: string,
  ) => ({
    peerKey,
    label,
    removable,
    approvedByPeerKey,
    enrolledAtMs: 1000,
  });
  const head = { revision: 5, digest: "reviewed" };
  const inventory = {
    ...head,
    clawId: link.clawId,
    accountId: member ? "member" : "owner",
    role: member ? "member" : "owner",
    currentPeerKey: "current",
    roles: linked().link.roles,
    invites: [],
    members: [],
    ownerDevices: [
      device("parent", "Home Mac", false),
      device("current", "Laptop", false, "parent"),
      device("old", "Old browser", true),
      device("child", "Office Mac", true, "old"),
    ],
    nodes: [
      {
        nodeId: "node",
        peerKey: "tools",
        parentPeerKey: "child",
        description: { display_name: "Office tools", platform: "macOS", commands: [], caps: [] },
      },
    ],
  };
  const mutate = vi.fn((_params: unknown) => ({ ok: true }));
  request.mockImplementation(async (method: string, params?: { action?: string }) => {
    if (method === "openclawId.status") {
      return {
        ...linked(),
        link,
        owner: !member,
        connection: member
          ? { kind: "member", accountId: "member", role: "viewer" }
          : { kind: "owner" },
      };
    }
    if (method !== "openclawId.membership") {
      throw new Error("Unexpected request");
    }
    return params?.action === "list" ? structuredClone(inventory) : mutate(params);
  });
  return { emit, ...mountRouted(host), mutate, head, inventory };
}

it("protects the owner chain and confirms descendant tools before submitting the reviewed device", async () => {
  const { container, open, mutate, head, inventory, params } = setup();
  await waitForSolid(() => expect(container.textContent).toContain("Office Mac"));
  const list = container.querySelector<HTMLElement>('[aria-label="Your devices"]')!;
  expect(list.querySelector('a[href*="current"]')!.textContent).toContain("This device");
  for (const [name, reason] of [
    ["Laptop", "To remove this device, open Remote access on another one of yours."],
    ["Home Mac", "This device approved the one you’re using."],
  ] as const) {
    await open(name);
    expect(container.textContent).toContain(reason);
    expect(button(container, "Remove this device")).toBeUndefined();
  }
  await open("Office Mac");
  expect(button(container, "Remove this device")).toBeDefined();
  expect(container.textContent).toContain(
    "Your claw can’t run anything new on Office Mac. Work that’s using it now may fail.",
  );
  await open("Old browser");
  expect(container.textContent).toContain("This also removes devices it approved: Office Mac.");
  expect(container.textContent).toContain(
    "Your claw can’t run anything new on Office Mac. Work that’s using it now may fail.",
  );
  button(container, "Remove this device")!.click();
  flush();
  expect(container.textContent).toContain("Remove Old browser?");
  expect(container.textContent).toContain(
    "It’s signed out right away. What it already started isn’t stopped. Conversations stay.",
  );
  expect(mutate).not.toHaveBeenCalled();
  Object.assign(inventory, {
    revision: 6,
    digest: "next",
    ownerDevices: inventory.ownerDevices.slice(0, 2),
    nodes: [],
  });
  button(container, "Remove")!.click();
  await waitForSolid(() => expect(container.textContent).not.toContain("Office Mac"));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "removeDevice",
    peerKey: "old",
  });
  expect(params()).toEqual({});
  const done = container.querySelector('.access-page__messages [role="status"]')!;
  expect(done.textContent).toBe(
    "Old browser was removed. What it started isn’t stopped and runs under your account. How to check and stop it",
  );
  expect(done.querySelector("a")!.href).toBe(
    "https://docs.openclaw.ai/cli/id#after-you-remove-a-device",
  );
});

it.each(["I lost a device", "I don’t recognize a device"])(
  "says after the removal step that work goes on and where to stop it: %s",
  async (problem) => {
    const { container, open } = setup();
    await open("Something wrong?");
    await open(problem);
    const steps = [...container.querySelectorAll(".access-step")];
    const last = steps.at(-1)!;
    expect(last.querySelector("h3")!.textContent).toBe("Stop what it started");
    expect(last.textContent).toContain("Removing a device doesn’t stop what it already started.");
    expect(last.querySelector("a")!.textContent).toBe("How to check and stop it");
  },
);

it("does not display owner devices in member self-service", async () => {
  const { container } = setup(true);
  await waitForSolid(() => expect(container.textContent).toContain("Your devices"));
  expect(container.textContent).not.toMatch(/Home Mac|Office Mac|Old browser/);
});

it("sends an owner to the computer that can reset when someone has their kit", async () => {
  const { container, open } = setup();
  await open("Something wrong?");
  await open("Someone has my recovery kit");
  expect(container.textContent).toContain("The kit works until you do this.");
  expect(container.textContent).toContain("On the computer that runs this claw");
});

it.each([false, true])(
  "tells a member to stop a misused kit before removing devices, only when they have one (kit: %s)",
  async (hasKit) => {
    const { container, open, inventory, emit } = setup(true);
    Object.assign(inventory, {
      members: [
        {
          accountId: "member",
          grantId: "grant",
          role: "viewer",
          hasKit,
          devices: [{ ...inventory.ownerDevices[2]!, approval: "owner" }],
        },
      ],
    });
    await open("Something wrong?");
    if (!hasKit) {
      expect(container.textContent).not.toContain("Someone has my recovery kit");
      return;
    }
    await open("Someone has my recovery kit");
    const steps = [...container.querySelectorAll(".access-step h3")].map(
      (step) => step.textContent,
    );
    expect(steps).toEqual([
      "Stop the old kit",
      "Remove devices you don’t recognize",
      "Stop what it started",
    ]);
    expect(button(container, "Get a new recovery kit")).toBeDefined();
    Object.assign(inventory.members[0]!, { hasKit: false });
    emit();
    await waitForSolid(() => expect(button(container, "Get a new recovery kit")).toBeUndefined());
    expect(container.querySelector(".access-step h3")?.textContent).toBe(
      "Remove devices you don’t recognize",
    );
    expect(container.querySelector(".access-step a")).not.toBeNull();
  },
);
