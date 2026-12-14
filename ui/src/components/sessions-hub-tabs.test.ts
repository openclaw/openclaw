/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../i18n/index.ts";
import { cleanupSolid } from "../test-helpers/mount-solid.ts";
import { mountSolid } from "../test-helpers/solid-render.tsx";
import { HubTabs } from "./solid/hub-tabs.tsx";

type Tab = "sessions" | "worktrees";

async function mount(active: Tab, onSelect: (tab: Tab) => void = () => undefined) {
  const props = {
    id: "sessions",
    tabs: [
      { value: "sessions", label: "Sessions" },
      { value: "worktrees", label: "Worktrees" },
    ] as const,
    ariaLabel: "Sessions",
    panelId: "sessions-hub-panel",
    onSelect,
  };
  const view = mountSolid(
    HubTabs<Tab>,
    { ...props, active },
    document.body.appendChild(document.createElement("div")),
  );
  await Promise.resolve();
  return {
    container: view.container,
    dispose: view.dispose,
    select: async (next: Tab) => {
      view.update({ ...props, active: next });
      await Promise.resolve();
    },
  };
}

function findTab(container: Element, value = "worktrees") {
  return container.querySelector<HTMLElement>(`#sessions-tab-${value}`);
}

function activate(container: Element, value = "worktrees") {
  findTab(container, value)?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true }),
  );
  container.remove();
}

describe("Sessions hub navigation", () => {
  beforeEach(async () => {
    await i18n.setLocale("en");
  });

  afterEach(() => {
    cleanupSolid();
    document.body.innerHTML = "";
  });

  it("renders the route hub with manual activation and a shared panel target", async () => {
    const { container } = await mount("worktrees");
    const group = container.querySelector('[role="tablist"]');
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];

    expect(group?.getAttribute("aria-orientation")).toBe("horizontal");
    expect(tabs.map((tab) => tab.id)).toEqual(["sessions-tab-sessions", "sessions-tab-worktrees"]);
    expect(tabs.map((tab) => tab.getAttribute("aria-controls"))).toEqual([
      "sessions-hub-panel",
      "sessions-hub-panel",
    ]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
  });

  it("delegates cross-route selection", async () => {
    const onSelect = vi.fn();
    const { container } = await mount("sessions", onSelect);

    container
      .querySelector("#sessions-tab-worktrees")
      ?.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));

    expect(onSelect).toHaveBeenLastCalledWith("worktrees");
  });

  it("does not echo controlled selection changes as navigation", async () => {
    const onSelect = vi.fn();
    const { container, select } = await mount("sessions", onSelect);
    await select("worktrees");
    expect(container.querySelector('[role="tab"][active]')?.id).toBe("sessions-tab-worktrees");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each(["queued", "before mount"] as const)(
    "does not steal deliberate focus established %s",
    async (stage) => {
      const { container: source } = await mount("sessions");
      if (stage === "before mount") {
        findTab(source)?.focus();
      }
      activate(source);
      if (stage === "queued") {
        await mount("worktrees");
      }
      const outside = document.createElement("button");
      document.body.append(outside);
      outside.focus();
      if (stage === "before mount") {
        await mount("worktrees");
      }
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 0);
      });
      expect(document.activeElement).toBe(outside);
    },
  );

  it("keeps only the latest cross-route keyboard focus handoff", async () => {
    const { container: first } = await mount("sessions");
    activate(first);
    const { container: intermediate } = await mount("worktrees");
    activate(intermediate, "sessions");
    const { container: destination } = await mount("sessions");

    await vi.waitFor(() => expect(document.activeElement).toBe(findTab(destination, "sessions")));
  });
  it("hands keyboard focus from a retiring route to the Solid destination", async () => {
    const { container: source, dispose } = await mount("sessions");
    findTab(source)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    dispose();
    source.remove();
    const { container: destination } = await mount("worktrees");
    expect(document.activeElement).toBe(findTab(destination));
  });
});
