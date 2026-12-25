// @vitest-environment jsdom
import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { PluginsHubHeader } from "./plugins-hub-header.tsx";
import type { PluginsHubTab } from "./plugins-hub.ts";

function mountHeader(
  templates?: boolean,
  renderHeader: () => JSX.Element = () => <PluginsHubHeader active="plugins" onSelect={() => {}} />,
) {
  const context = {
    runtimeConfig: {
      state: {
        configForm: null,
        configSnapshot: { config: { gateway: { controlUi: { experimental: { templates } } } } },
      },
      subscribe: () => () => undefined,
    },
  } as unknown as ApplicationContext;
  return mountSolid(renderHeader, {
    wrapper: (props: { children: JSX.Element }) => (
      <ApplicationProvider value={context}>{props.children}</ApplicationProvider>
    ),
  });
}

beforeEach(() => {
  Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: { platform: "ios", formFactor: "phone" } });
});
afterEach(() => {
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
});

it("leaves the Customize pages to the sidebar outside the native apps", () => {
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
  const view = mountHeader(true);
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Plugins");
  expect(view.queryAllByRole("tab")).toEqual([]);
});

it("lists Templates by default unless explicitly disabled", () => {
  const tabs = (templates?: boolean) =>
    mountHeader(templates)
      .getAllByRole("tab")
      .map((tab) => tab.textContent);
  expect(tabs(true)).toEqual(["Plugins", "Skills", "Skill workshop", "Templates"]);
  expect(tabs()).toEqual(["Plugins", "Skills", "Skill workshop", "Templates"]);
  expect(tabs(false)).toEqual(["Plugins", "Skills", "Skill workshop"]);
});

it("keeps Plugins hub tabs and actions live in the shared hub header", () => {
  const [active, setActive] = createSignal<PluginsHubTab>("plugins");
  const onSelect = vi.fn();
  const onSettings = vi.fn();
  const view = mountHeader(false, () => (
    <PluginsHubHeader
      active={active()}
      onSelect={onSelect}
      secondaryAction={{ label: "Manage plugins", onClick: onSettings }}
    />
  ));

  expect(view.container.querySelector(".plugins-hub-header.hub-page-header h1")?.textContent).toBe(
    "Plugins",
  );
  view.getByRole("tab", { name: "Skills" }).click();
  expect(onSelect).toHaveBeenCalledWith("skills");
  view.getByRole("button", { name: "Manage plugins" }).click();
  expect(onSettings).toHaveBeenCalledOnce();

  setActive("skills");
  flush();
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Skills");
  expect(view.getByRole("tab", { name: "Skills" }).getAttribute("aria-selected")).toBe("true");
  expect(view.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe(
    "https://docs.openclaw.ai/tools/skills",
  );
});

it("groups a page filter with the settings action and creates it once", () => {
  const filter = vi.fn(() => <button type="button">Filter plugins</button>);
  const plugins = mountHeader(false, () => (
    <PluginsHubHeader
      active="plugins"
      onSelect={() => {}}
      filter={filter}
      secondaryAction={{ label: "Plugin settings", onClick: () => {} }}
    />
  ));
  const group = plugins.container.querySelector(".plugins-hub-header__actions");
  expect(
    Array.from(group?.querySelectorAll("button") ?? [], (button) => button.textContent),
  ).toEqual(["Filter plugins", "Plugin settings"]);
  expect(filter).toHaveBeenCalledOnce();

  const skills = mountHeader(false, () => (
    <PluginsHubHeader
      active="skills"
      onSelect={() => {}}
      secondaryAction={{ label: "Skill settings", onClick: () => {} }}
    />
  ));
  expect(skills.getByRole("button", { name: "Skill settings" }).parentElement?.className).toBe(
    "hub-page-header__actions",
  );
});

it("restores keyboard focus to the destination tab when its route replaces the header", async () => {
  const [active, setActive] = createSignal<PluginsHubTab>("skills");
  const view = mountHeader(false, () => (
    <Show when={active()} keyed>
      {(tab) => <PluginsHubHeader active={tab} onSelect={setActive} />}
    </Show>
  ));
  const workshop = view.getByRole("tab", { name: "Skill workshop" });
  workshop.focus();
  workshop.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  await waitForSolid(() => {
    const destination = view.getByRole("tab", { name: "Skill workshop" });
    expect(destination).not.toBe(workshop);
    expect(destination.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(destination);
  });
});
