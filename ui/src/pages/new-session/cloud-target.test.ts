/* @vitest-environment jsdom */

import { createComponent, createSignal, merge } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { SessionMenuItem } from "./cloud-target-view.tsx";
import { mountCloudProfiles } from "./cloud-target.test-support.ts";
import { requestPlaceCatalog } from "./cloud-target.ts";
import {
  projectDevicePlacements,
  resolveAutomaticDevicePlacementDisabledReason,
} from "./device-placement.ts";

type SessionItem = Parameters<typeof SessionMenuItem>[0]["item"];
type CloudParams = Parameters<typeof mountCloudProfiles>[0];
function cloud(params: Partial<CloudParams>) {
  const container = document.createElement("div");
  const initial = {
    selectedId: "aws",
    submitting: false,
    onSelect: vi.fn(),
    profiles: [],
    ...params,
  };
  const mounted = mountCloudProfiles(initial, container);
  return {
    container,
    find: (value: string) => container.querySelector<HTMLButtonElement>(`[data-value="${value}"]`),
    update: (changes: Partial<CloudParams>) => mounted.update({ ...initial, ...changes }),
  };
}

describe("cloud target menu", () => {
  it("orders Gateway catalogs while retaining placement facts and omitting unsupported kinds", async () => {
    const machine = { id: "small", label: "Small", cpu: 2, memoryGb: 4 };
    const profile = { id: "zeta", providerId: "crabbox", machines: [machine] };
    const environment = { id: "node:zeta", type: "node", status: "available" };
    const request = vi.fn().mockResolvedValue({
      profiles: [
        profile,
        { id: "alpha", providerId: "crabbox" },
        { id: "denied", providerId: "crabbox" },
      ],
      dispatchableProfileIds: ["alpha", "zeta"],
      environments: [
        environment,
        { id: "node:alpha", type: "node", status: "available" },
        { id: "future", type: "future", status: "available" },
      ],
    });
    const catalog = await requestPlaceCatalog({ request }, "openclaw");
    expect(request).toHaveBeenCalledExactlyOnceWith("environments.list", { runtimeId: "openclaw" });
    expect(catalog.profiles.map((entry) => entry.id)).toEqual(["alpha", "zeta"]);
    expect(catalog.environments.map((entry) => entry.id)).toEqual(["node:alpha", "node:zeta"]);
    expect(catalog.profiles[1]).toEqual({
      id: "zeta",
      providerId: "crabbox",
      machines: [{ id: "small", label: "Small", cpu: 2, memoryGb: 4 }],
    });
  });

  it("renders saved-pairing remediation commands without redeeming a new join URL", () => {
    const { container } = mountSolid(() =>
      createComponent(SessionMenuItem, {
        item: {
          value: "device:disabled",
          label: "Device",
          compact: true,
          disabled: true,
          checked: false,
          onSelect: vi.fn(),
          title: "Hosting disabled",
          remediation: "enable-session-hosting",
        },
        submitting: false,
      }),
    );
    const card = container.querySelector('[slot="content"]');
    expect(card?.textContent).toContain(
      "Session hosting is disabled. Run these commands on the paired device:",
    );
    expect(Array.from(card!.querySelectorAll("code"), (command) => command.textContent)).toEqual([
      "openclaw config set nodeHost.workerRuns.enabled true",
      "openclaw node install --force",
    ]);
  });

  function updateCard(options: Partial<SessionItem>) {
    const { container } = mountSolid(() =>
      createComponent(SessionMenuItem, {
        item: merge(
          {
            value: "device:old",
            label: "Device",
            compact: true,
            disabled: true,
            checked: false,
            onSelect: vi.fn(),
            title: "Update required",
            remediation: "update-device" as const,
          },
          options,
        ),
        submitting: false,
      }),
    );
    const card = container.querySelector('[slot="content"]')!;
    return { card, button: () => card.querySelector<HTMLButtonElement>("button") };
  }

  const commands = (card: Element) =>
    Array.from(card.querySelectorAll("code"), (command) => command.textContent);

  it("requests a device update and shows the refusal with a retry", async () => {
    const refused = createDeferred();
    const onUpdate = vi.fn(() => refused.promise);
    const { card, button } = updateCard({ onUpdate });
    expect(card.querySelector("code")).toBeNull();
    button()?.click();
    expect(onUpdate).toHaveBeenCalledOnce();
    await waitForSolid(() => expect(card.textContent).toContain("Preparing the update"));
    expect(button()).toBeNull();
    refused.reject(new Error("This device is offline."));
    await waitForSolid(() => expect(card.textContent).toContain("Update failed"));
    expect(card.textContent).toContain("This device is offline.");
    expect(button()?.textContent).toBe("Update");
    expect(commands(card)).toEqual([
      "openclaw node stop",
      "openclaw update",
      "openclaw node start",
    ]);
    expect(card.querySelector("a")?.getAttribute("href")).toBe(
      "https://docs.openclaw.ai/install/updating/automatic-updates#update-a-node-by-hand",
    );
  });

  it("drops a request error once a newer update reports its result", async () => {
    const [updateStatus, setUpdateStatus] = createSignal<SessionItem["updateStatus"]>();
    const { card, button } = updateCard({
      onUpdate: () => Promise.reject(new Error("The request timed out.")),
      get updateStatus() {
        return updateStatus();
      },
    });
    button()?.click();
    await waitForSolid(() => expect(card.textContent).toContain("The request timed out."));
    setUpdateStatus({ requestId: "request-1", phase: "done", targetVersion: "2026.12.17" });
    await waitForSolid(() => expect(card.textContent).toContain("Updated to 2026.12.17"));
    expect(card.textContent).not.toContain("The request timed out.");
  });

  it.each([
    ["waiting", "Waiting for active work.", "Waiting for active work.", false],
    ["restarting", undefined, "Restarting into 2026.12.17…", false],
    ["failed", "state schema 9 is not supported", "Update failed: state schema 9", true],
    ["done", "Already on the newest usable version.", "Already on the newest", true],
  ] as const)("shows the %s step of a device update", (phase, reason, text, retry) => {
    const { card, button } = updateCard({
      onUpdate: vi.fn(),
      updateStatus: { requestId: "request-1", phase, targetVersion: "2026.12.17", reason },
    });
    expect(card.textContent).toContain(text);
    expect(button() !== null).toBe(retry);
    expect(commands(card)).toEqual(
      retry ? ["openclaw node stop", "openclaw update", "openclaw node start"] : [],
    );
  });

  it("offers an update on an older device that stays selectable", () => {
    const { card, button } = updateCard({
      disabled: false,
      title: undefined,
      remediation: undefined,
      onUpdate: vi.fn(),
    });
    expect(card.textContent).toContain("older OpenClaw version than the Gateway");
    expect(button()?.textContent).toBe("Update");
    expect(card.querySelector("a")).toBeNull();
  });

  it.each(["refused", "failed"] as const)(
    "links to the update guide when a selectable device's update is %s",
    async (outcome) => {
      const { card, button } = updateCard({
        disabled: false,
        title: undefined,
        remediation: undefined,
        onUpdate: () => Promise.reject(new Error("Only an admin can update another device.")),
        updateStatus:
          outcome === "failed"
            ? { requestId: "request-1", phase: "failed", targetVersion: "2026.12.17" }
            : undefined,
      });
      if (outcome === "refused") {
        button()?.click();
      }
      await waitForSolid(() =>
        expect(card.querySelector("a")?.getAttribute("href")).toBe(
          "https://docs.openclaw.ai/install/updating/automatic-updates#update-a-node-by-hand",
        ),
      );
      expect(commands(card)).toEqual([]);
    },
  );

  it.each([
    ["no free slots", undefined, "No session slots are available."],
    ["hosting off", "enable-session-hosting", "Session hosting is disabled."],
    ["update still required", "update-device", "This device needs an update."],
  ] as const)("shows a finished update beside another blocker (%s)", (_, remediation, blocker) => {
    const { card } = updateCard({
      title: blocker,
      remediation,
      updateStatus: { requestId: "request-1", phase: "done", targetVersion: "2026.12.17" },
    });
    expect(card.textContent).toContain("Updated to 2026.12.17");
    expect(card.textContent).toContain(blocker);
    expect(card.textContent?.includes("openclaw update")).toBe(remediation === "update-device");
  });

  it("keeps the update commands for a device that cannot update itself", () => {
    const { card, button } = updateCard({});
    expect(button()).toBeNull();
    expect(Array.from(card.querySelectorAll("code"), (command) => command.textContent)).toEqual([
      "openclaw node stop",
      "openclaw update",
      "openclaw node start",
    ]);
  });

  it("explains missing hosting without claiming a connected device is unpaired", () => {
    const environments = [
      {
        id: "node:paired",
        type: "node" as const,
        status: "available" as const,
        sessionHost: false,
      },
    ];
    expect(
      resolveAutomaticDevicePlacementDisabledReason(
        environments,
        projectDevicePlacements(environments),
      ),
    ).toBe(
      "No devices have session hosting enabled. Connect a device with session hosting enabled, or enable it on a paired device.",
    );
  });

  it("selects suggested defaults before editing provider configuration and disables submission edits", () => {
    const onSelect = vi.fn();
    const onSelectOs = vi.fn();
    const onSelectMachine = vi.fn();
    const { update, find, container } = cloud({
      profiles: [
        {
          id: "aws",
          providerId: "aws",
          operatingSystems: [
            { id: "linux", label: "Linux", default: true },
            { id: "windows", label: "Windows" },
          ],
          machines: [
            { id: "small", label: "Small", default: true },
            { id: "standard", label: "Standard" },
          ],
        },
      ],
      selectedId: "",
      onSelect,
      onSelectOs,
      onSelectMachine,
    });
    const suggested = find("os:linux")!;
    expect(suggested.dataset.suggested).toBe("true");
    expect(suggested.getAttribute("aria-pressed")).toBe("true");
    expect(find("machine:small")?.getAttribute("aria-pressed")).toBe("true");
    suggested.click();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("aws", true);
    expect(onSelectOs).toHaveBeenCalledExactlyOnceWith("linux", "aws");
    update({ selectedId: "aws" });
    expect(find("os:linux")?.getAttribute("data-suggested")).toBeNull();
    expect(find("os:linux")?.getAttribute("aria-pressed")).toBe("true");
    onSelectOs.mockClear();
    find("machine:standard")!.click();
    find("os:windows")!.click();
    expect(onSelectMachine).toHaveBeenCalledExactlyOnceWith("standard", "aws");
    expect(onSelectOs).toHaveBeenCalledExactlyOnceWith("windows", "aws");
    update({ selectedId: "aws", submitting: true });
    expect([...container.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);
  });

  it.each([
    [{ cpu: 32, memoryGb: 64 }, "32 vCPU · 64 GB"],
    [{ cpu: 48 }, "48 vCPU"],
    [{ memoryGb: 256 }, "256 GB"],
    [{}, "Custom"],
  ] as const)("renders a single machine as fixed configuration: %j", (shape, expected) => {
    const machine = { id: "fixed", label: "Custom", ...shape };
    const { find } = cloud({
      profiles: [{ id: "aws", providerId: "aws", machines: [machine] }],
      selectedMachine: machine.id,
    });
    const machineLabel = find(`machine:${machine.id}`);
    expect(machineLabel?.classList.contains("new-session-page__fixed-machine")).toBe(true);
    expect(machineLabel?.textContent).toContain(expected);
    expect(machineLabel?.tagName).toBe("SPAN");
  });

  it("omits unavailable OS choices even when they are the current selection", () => {
    const { find, container } = cloud({
      profiles: [
        {
          id: "aws",
          providerId: "aws",
          operatingSystems: [
            { id: "linux", label: "Linux" },
            { id: "windows", label: "Windows", disabledReason: "Install WSL2" },
          ],
        },
      ],
      selectedOs: "windows",
    });
    const fixedOs = find("os:linux");
    expect(fixedOs?.textContent).toBe("Linux");
    expect(fixedOs?.tagName).toBe("SPAN");
    expect(fixedOs?.hasAttribute("aria-pressed")).toBe(false);
    expect(find("os:windows")).toBeNull();
    expect(
      container.querySelector('.new-session-page__cloud-configuration [aria-pressed="true"]'),
    ).toBeNull();
  });

  it.each([true, false])("disables cloud profiles with a runtime-wide blocker: %s", (global) => {
    const reason = "This runtime cannot use the cloud worker.";
    const { find } = cloud({
      profiles: [
        { id: "aws", providerId: "crabbox" },
        { id: "ssh", providerId: "static-ssh" },
      ],
      selectedId: "",
      disabled: global,
      disabledReason: reason,
      profileDisabledReason: global
        ? undefined
        : (profile) => (profile.id === "aws" ? reason : undefined),
    });

    const disabled = find("cloud:aws");
    const enabled = find("cloud:ssh");
    expect(disabled?.getAttribute("aria-disabled")).toBe("true");
    expect(disabled?.getAttribute("aria-description")).toContain(reason);
    expect(enabled?.disabled).toBe(false);
    expect(enabled?.getAttribute("aria-disabled")).toBe(global ? "true" : null);
    expect(enabled?.getAttribute("aria-description")).toBe(
      `Cloud provider: static-ssh${global ? `, ${reason}` : ""}`,
    );
  });
});
