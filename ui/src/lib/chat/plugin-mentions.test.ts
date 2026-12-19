// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import {
  readInstalledPlugins,
  readLeadingPluginMention,
  resetInstalledPluginsForTest,
  subscribeInstalledPlugins,
} from "./plugin-mentions.ts";

describe("readLeadingPluginMention", () => {
  it.each([
    ["@workboard list my cards", { pluginId: "workboard", start: 0, end: 10 }],
    ["@openbar-com.openbar.app go", { pluginId: "openbar-com.openbar.app", start: 0, end: 24 }],
    ["@workboard\nnext line", { pluginId: "workboard", start: 0, end: 10 }],
  ])("reads %j like the plugin prompt slot", (text, expected) => {
    expect(readLeadingPluginMention(text)).toEqual(expected);
  });

  it.each(["@workboard", " @workboard list", "hi @workboard list", "@-x list", "workboard list"])(
    "ignores %j",
    (text) => {
      expect(readLeadingPluginMention(text)).toBeUndefined();
    },
  );
});

describe("readInstalledPlugins", () => {
  afterEach(() => resetInstalledPluginsForTest());

  function application(request: ReturnType<typeof vi.fn>, revision = 1) {
    const client = { request };
    return {
      gateway: {
        connectionRevision: revision,
        snapshot: {
          client,
          phase: "connected",
          hello: {
            features: { methods: ["plugins.list"] },
            auth: { role: "operator", scopes: ["operator.read"] },
          },
        },
      },
    } as unknown as ApplicationContext;
  }

  it("fetches once per connection, keeps installed plugins and notifies subscribers", async () => {
    const request = vi.fn(async () => ({
      plugins: [
        { id: "workboard", name: "Workboard", installed: true },
        { id: "unused", name: "Unused", installed: false },
      ],
    }));
    const app = application(request);
    const listener = vi.fn();
    subscribeInstalledPlugins(listener);
    expect(readInstalledPlugins(app)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    const plugins = readInstalledPlugins(app);
    expect([...(plugins?.values() ?? [])]).toEqual([{ id: "workboard", name: "Workboard" }]);
    readInstalledPlugins(app);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("plugins.list", {});
  });

  it("refetches after a reconnect", async () => {
    const request = vi.fn(async () => ({ plugins: [] }));
    readInstalledPlugins(application(request, 1));
    readInstalledPlugins(application(request, 2));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("returns nothing without an application", () => {
    expect(readInstalledPlugins(undefined)).toBeUndefined();
  });
});
