/* @vitest-environment jsdom */
import { createRoot, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { openClawIdMenuEntries } from "../../components/openclaw-id/account-menu.tsx";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { button, hostFor, linked } from "./people-page.test-support.tsx";
import { PeoplePage } from "./people-page.tsx";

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
  const { host, request } = hostFor([]);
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
  const { container } = mountSolid(() => <PeoplePage host={host} params={{}} />);
  return { container, mutate, head, inventory };
}

it("protects the owner chain and confirms descendant tools before submitting the reviewed device", async () => {
  const { container, mutate, head, inventory } = setup();
  await waitForSolid(() => expect(container.textContent).toContain("Office Mac"));
  const list = container.querySelector<HTMLElement>('ul[aria-label="Your devices"]')!;
  expect(list.textContent).toContain("This device");
  expect(list.textContent).toContain("Runs tools");
  const rows = [...list.querySelectorAll("li")];
  expect(
    rows
      .filter((row) => button(row, "Remove device"))
      .map((row) => row.querySelector(".ocid-access__title")?.textContent),
  ).toEqual(["Old browser", "Office Mac"]);
  button(list, "Remove device")!.click();
  flush();
  expect(list.textContent).toContain("2 devices will be removed");
  expect(list.textContent).toContain("Office Mac stops running tools");
  expect(mutate).not.toHaveBeenCalled();
  Object.assign(inventory, {
    revision: 6,
    digest: "next",
    ownerDevices: inventory.ownerDevices.slice(0, 2),
    nodes: [],
  });
  button(list, "Remove Old browser")!.click();
  await waitForSolid(() => expect(container.textContent).not.toContain("Office Mac"));
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    ...head,
    action: "removeDevice",
    peerKey: "old",
  });
});

it("does not display owner devices in member self-service", async () => {
  const { container } = setup(true);
  await waitForSolid(() => expect(container.textContent).toContain("Your devices"));
  expect(container.textContent).not.toMatch(/Home Mac|Office Mac|Old browser/);
});

it.each([false, true])(
  "explains a misused recovery kit whenever the account has one (member: %s)",
  async (member) => {
    const advice = member
      ? "Get a new recovery kit first, or turn yours off, so the old one stops working. Then remove the device"
      : "Reset remote access on the computer that runs this claw";
    const show = (hasKit: boolean) => {
      const view = setup(member);
      const device = { ...view.inventory.ownerDevices[2]!, approval: "owner" };
      Object.assign(
        view.inventory,
        member
          ? {
              members: [
                {
                  accountId: "member",
                  grantId: "grant",
                  role: "viewer",
                  hasKit,
                  devices: [device],
                },
              ],
            }
          : { ownerDevices: [...view.inventory.ownerDevices.slice(0, 2), device] },
      );
      return view.container;
    };
    const withKit = show(true);
    await waitForSolid(() => expect(withKit.textContent).toContain(advice));
    const details = withKit.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("What to do");
    expect(details.parentElement!.textContent).toContain("removing the device isn’t enough");
    if (member) {
      const withoutKit = show(false);
      await waitForSolid(() => expect(withoutKit.textContent).toContain("Old browser"));
      expect(withoutKit.textContent).not.toContain(advice);
    }
  },
);
