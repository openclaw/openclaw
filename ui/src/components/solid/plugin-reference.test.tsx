/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import {
  createClient,
  createContext,
  createGateway,
} from "../../pages/plugins/plugins-page.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "./plugin-reference.tsx";

const iconFetch = vi.hoisted(() => ({ plugin: vi.fn() }));
vi.mock("../../pages/plugins/icon-loader.ts", () => ({
  fetchCatalogIconBlobUrl: vi.fn(async () => null),
  fetchPluginIconBlobUrl: (...args: unknown[]) => iconFetch.plugin(...args),
}));

type PluginReferenceElement = HTMLElementTagNameMap["openclaw-plugin-reference"];

beforeEach(async () => {
  await i18n.setLocale("en");
  iconFetch.plugin.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function createReference(
  parent: HTMLElement,
  props: { pluginId: string; name?: string; hasIcon?: string },
) {
  const host = document.createElement("openclaw-plugin-reference");
  host.setAttribute("data-plugin-id", props.pluginId);
  if (props.name) {
    host.setAttribute("data-plugin-name", props.name);
  }
  if (props.hasIcon) {
    host.setAttribute("data-plugin-has-icon", props.hasIcon);
  }
  parent.append(host);
  await (host as PluginReferenceElement).updateComplete;
  flush();
  return host;
}

function mountApplication() {
  const { client } = createClient(async () => ({}));
  const harness = createGateway(client);
  const context = createContext(harness.gateway);
  const provider = document.createElement("div");
  document.body.append(provider);
  const view = mountSolid(() => <ApplicationProvider host={provider} value={context} />, {
    container: provider,
  });
  return { provider, view };
}

it("renders the plugin icon fetched through the authenticated loader", async () => {
  iconFetch.plugin.mockResolvedValue("blob:canvas-icon");
  const { provider, view } = mountApplication();
  try {
    const host = await createReference(provider, { pluginId: "canvas", name: "Canvas" });
    await waitForSolid(() => {
      expect(host.querySelector("img.markdown-plugin-reference__icon")?.getAttribute("src")).toBe(
        "blob:canvas-icon",
      );
    });
    expect(iconFetch.plugin).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "canvas" }));
    expect(host.querySelector(".markdown-plugin-reference")?.getAttribute("title")).toBe("Canvas");
    expect(host.textContent).toBe("@canvas");
  } finally {
    provider.remove();
    view.unmount();
  }
});

it("falls back to the monogram tile when the plugin has no icon", async () => {
  const { provider, view } = mountApplication();
  try {
    const host = await createReference(provider, {
      pluginId: "calendar-plus",
      name: "Calendar Plus",
      hasIcon: "false",
    });
    expect(iconFetch.plugin).not.toHaveBeenCalled();
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector(".plugins-tile--fallback")?.textContent).toBe("CP");
    expect(host.textContent).toBe("CP@calendar-plus");
  } finally {
    provider.remove();
    view.unmount();
  }
});

it("falls back to the monogram tile when the icon fetch fails", async () => {
  iconFetch.plugin.mockRejectedValue(new Error("offline"));
  const { provider, view } = mountApplication();
  try {
    const host = await createReference(provider, { pluginId: "canvas", name: "Canvas" });
    await waitForSolid(() => expect(iconFetch.plugin).toHaveBeenCalled());
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector(".plugins-tile--fallback")?.textContent).toBe("CA");
  } finally {
    provider.remove();
    view.unmount();
  }
});

it("renders a monogram tile without an application context", async () => {
  const host = await createReference(document.body, { pluginId: "canvas", name: "Canvas" });
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector(".plugins-tile--fallback")?.textContent).toBe("CA");
  expect(host.querySelector(".markdown-plugin-reference__prefix")?.textContent?.trim()).toBe("@");
});
