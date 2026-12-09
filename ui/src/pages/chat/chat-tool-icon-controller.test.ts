import { createRoot, createSignal, flush, untrack } from "solid-js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayBrowserClient, type GatewayHelloOk } from "../../api/gateway.ts";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import * as iconLoader from "../plugins/icon-loader.ts";
import { createChatToolIcons } from "./chat-tool-icon-controller.ts";

const plugins: PluginListResult = {
  plugins: ["meetings", "iconless", "unused"].map((id) => ({
    id,
    name: id,
    installed: true,
    enabled: true,
    state: "enabled",
    hasIcon: true,
    hasActivityIcon: id !== "iconless",
  })),
  diagnostics: [],
  mutationAllowed: false,
};
const catalog: ToolsEffectiveResult = {
  agentId: "main",
  profile: "full",
  groups: [
    {
      id: "plugin",
      label: "Tools",
      source: "plugin",
      tools: [
        { id: "meeting_status", pluginId: "meetings", source: "plugin" },
        { id: "meeting_list", pluginId: "meetings", source: "plugin" },
        { id: "other", pluginId: "iconless", source: "plugin" },
        { id: "unseen_status", pluginId: "unused", source: "plugin" },
        { id: "read", source: "core" },
      ].map((tool) =>
        Object.assign({}, tool, {
          source: tool.source as "plugin" | "core",
          label: tool.id,
          description: "",
          rawDescription: "",
        }),
      ),
    },
  ],
};

function setup(
  url = window.location.origin.replace(/^http/u, "ws"),
  hello = gatewayHelloForMethods(["plugins.list", "tools.effective"]),
) {
  const client = new GatewayBrowserClient({ url });
  const request = vi.spyOn(client, "request").mockImplementation(async (method) => {
    if (method === "plugins.list") {
      return plugins;
    }
    if (method === "tools.effective") {
      return catalog;
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const snapshot: ApplicationGatewaySnapshot = createApplicationGatewaySnapshot({
    client,
    phase: "connected",
    assistantAgentId: "main",
    sessionKey: "agent:main:main",
    hello,
  });
  const context = {
    resourceBasePath: "",
    gateway: {
      snapshot,
      connectionRevision: 1,
      connection: {
        gatewayUrl: window.location.origin.replace(/^http/u, "ws"),
        token: "",
        password: "",
        bootstrapToken: "",
      },
    },
  };
  const fetch = vi
    .spyOn(iconLoader, "fetchPluginActivityIconBlobUrl")
    .mockResolvedValue("blob:plugin-icon");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  let session: { sessionKey: string; agentId: string } | undefined = {
    sessionKey: "agent:main:main",
    agentId: "main",
  };
  const { icons, notify, dispose } = createRoot((disposeRoot) => {
    const [revision, setRevision] = createSignal(0);
    return {
      icons: createChatToolIcons(() => {
        revision();
        return { context, session };
      }),
      notify: () => setRevision((value) => value + 1),
      dispose: disposeRoot,
    };
  });
  const update = () => {
    notify();
    flush();
  };
  flush();
  onTestFinished(dispose);
  return {
    icon: (name: string) => untrack(() => icons.get(name)),
    update,
    dispose,
    context,
    request,
    fetch,
    revoke,
    setSession: (sessionKey: string | undefined, agentId = "main") => {
      session = sessionKey ? { sessionKey, agentId } : undefined;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("chat tool icon ownership", () => {
  it("revalidates plugin and effective-tool artwork separately after reconnect", async () => {
    const revalidation = createDeferred<void>();
    const pluginValidator = "p".repeat(43);
    const toolsValidator = "t".repeat(43);
    const original = gatewayHelloForMethods(["plugins.list", "tools.effective"]);
    const hello: GatewayHelloOk = {
      ...original,
      server: { bootId: "same-boot" },
      features: { ...original.features, capabilities: ["conditional-gateway-read"] },
      auth: { ...original.auth!, recoveryScope: "same-owner" },
    };
    const { icon, context, update, request, fetch } = setup("ws://gateway.test", hello);
    request.mockImplementation(async (method, params) => {
      const isPlugins = method === "plugins.list";
      const validator = isPlugins ? pluginValidator : toolsValidator;
      if ((params as { ifResponse?: string }).ifResponse === validator) {
        if (isPlugins) {
          await revalidation.promise;
        }
        return { validator, unchanged: true };
      }
      return { validator, value: isPlugins ? plugins : catalog };
    });
    update();
    icon("meeting_status");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["tools.effective", { agentId: "main", sessionKey: "agent:main:main", ifResponse: "" }],
      ["plugins.list", { ifResponse: "" }],
    ]);
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
    expect(fetch).toHaveBeenCalledTimes(1);

    context.gateway.snapshot.phase = "reconnecting";
    update();
    expect(icon("meeting_status")).toBeUndefined();
    context.gateway.snapshot.phase = "connected";
    context.gateway.snapshot.hello = { ...hello };
    context.gateway.connectionRevision++;
    update();
    expect(icon("meeting_status")).toBeUndefined();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    expect(request.mock.calls.slice(2).map(([method, params]) => [method, params])).toEqual([
      [
        "tools.effective",
        { agentId: "main", sessionKey: "agent:main:main", ifResponse: toolsValidator },
      ],
      ["plugins.list", { ifResponse: pluginValidator }],
    ]);
    expect(icon("meeting_status")).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    revalidation.resolve();
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
  });

  it("keeps fallback icons without broad read access and retires artwork when access changes", async () => {
    const { icon, context, update, request, fetch } = setup();
    const setScopes = (scopes: string[]) => {
      context.gateway.snapshot.hello = gatewayHelloForMethods(
        ["plugins.list", "tools.effective"],
        scopes,
      );
      update();
    };
    setScopes(["operator.sessions.read"]);
    for (const name of ["meeting_status", "meeting_list", "other"]) {
      expect(icon(name)).toBeUndefined();
      await Promise.resolve();
    }
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    setScopes(["operator.read"]);
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
    setScopes(["operator.sessions.read"]);
    expect(icon("meeting_status")).toBeUndefined();
    const calls = request.mock.calls.length;
    icon("new_tool");
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(calls);
    setScopes(["operator.read"]);
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
  });

  it("uses third-party logos only for plugin-owned tools and falls back through activity artwork", async () => {
    const { icon, request, fetch } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:brand");
    request.mockImplementation(async (method) =>
      method === "plugins.list"
        ? {
            ...plugins,
            plugins: plugins.plugins.map((plugin) =>
              Object.assign({}, plugin, { hasToolBrandIcon: true }),
            ),
          }
        : {
            ...catalog,
            groups: [
              {
                ...catalog.groups[0]!,
                tools: [
                  ...catalog.groups[0]!.tools.map((tool) =>
                    tool.id === "meeting_list" ? Object.assign({}, tool, { source: "mcp" }) : tool,
                  ),
                  { ...catalog.groups[0]!.tools[0]!, id: "web_search", source: "core" },
                ],
              },
            ],
          },
    );
    icon("meeting_status");
    icon("meeting_list");
    icon("web_search");
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:brand"));
    expect(icon("meeting_list")?.url).toBe("blob:brand");
    expect(icon("web_search")).toBeUndefined();
    expect(logo).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    icon("meeting_status")?.onError();
    flush();
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
    expect(icon("meeting_list")?.url).toBe("blob:plugin-icon");
    expect(fetch).toHaveBeenCalledOnce();
    icon("meeting_status")?.onError();
    flush();
    expect(icon("meeting_status")).toBeUndefined();
    expect(icon("meeting_list")).toBeUndefined();
  });

  it("keeps activity SVGs for canonical tools even when plugin-owned, without treating namespaced tools as core", async () => {
    const { icon, request, fetch } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:brand");
    request.mockImplementation(async (method) =>
      method === "plugins.list"
        ? {
            ...plugins,
            plugins: plugins.plugins.map((plugin) =>
              Object.assign({}, plugin, { hasToolBrandIcon: true }),
            ),
          }
        : {
            ...catalog,
            groups: [
              {
                ...catalog.groups[0]!,
                tools: [
                  "browser",
                  "canvas",
                  "web_search",
                  "mcp__notes__browser",
                  "search",
                  "structured_output",
                ].map((id) => Object.assign({}, catalog.groups[0]!.tools[0]!, { id })),
              },
            ],
          },
    );
    for (const name of ["browser", "canvas", "web_search"]) {
      await vi.waitFor(() => expect(icon(name)?.url).toBe("blob:plugin-icon"));
      expect(icon(name)?.branding).toBe(false);
    }
    for (const name of ["mcp__notes__browser", "search", "structured_output"]) {
      await vi.waitFor(() => expect(icon(name)?.url).toBe("blob:brand"));
    }
    expect(logo).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("uses an installed MCP wrapper’s icon when it has no activity artwork", async () => {
    const { icon, request } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:linear");
    const group = catalog.groups[0]!;
    const tool = { ...group.tools[0]!, source: "mcp" as const };
    request.mockImplementation(async (method) =>
      method === "plugins.list"
        ? {
            ...plugins,
            plugins: [
              ...plugins.plugins,
              { ...plugins.plugins[0]!, id: "linear-wrapper", hasActivityIcon: false },
            ],
          }
        : {
            ...catalog,
            groups: [
              {
                ...group,
                tools: [
                  { ...tool, id: "linear__list_issues", pluginId: "linear-wrapper" },
                  { ...tool, id: "unowned__list_issues", pluginId: "bundle-mcp" },
                  { ...tool, id: "wrapper_native", pluginId: "linear-wrapper", source: "plugin" },
                  { ...tool, id: "meetings__list", pluginId: "meetings" },
                  { ...tool, id: "web_search", pluginId: "linear-wrapper" },
                ],
              },
            ],
          },
    );
    await vi.waitFor(() => expect(icon("linear__list_issues")?.url).toBe("blob:linear"));
    expect(logo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "linear-wrapper" }),
    );
    expect(icon("unowned__list_issues")).toBeUndefined();
    expect(icon("wrapper_native")).toBeUndefined();
    expect(icon("web_search")).toBeUndefined();
    await vi.waitFor(() => expect(icon("meetings__list")?.branding).toBe(false));
  });

  it("uses activity artwork when a third-party logo cannot be fetched", async () => {
    const { icon, request, fetch } = setup();
    vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue(null);
    request.mockImplementation(async (method) =>
      method === "plugins.list"
        ? {
            ...plugins,
            plugins: plugins.plugins.map((plugin) =>
              Object.assign({}, plugin, { hasToolBrandIcon: true }),
            ),
          }
        : catalog,
    );
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("invalidates rendered fallbacks when the session identity first becomes available", async () => {
    const { icon, update, setSession } = setup();
    setSession(undefined);
    update();
    expect(icon("meeting_status")).toBeUndefined();
    setSession("agent:main:main");
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
  });

  it("recovers a failed plugin-list read when another tool needs ownership", async () => {
    const { icon, update, request, fetch } = setup();
    let pluginRequests = 0;
    request.mockImplementation(async (method) => {
      if (method !== "plugins.list") {
        return catalog;
      }
      if (++pluginRequests === 1) {
        throw new Error("temporary metadata failure");
      }
      return plugins;
    });
    update();
    icon("meeting_status");
    await vi.waitFor(() => expect(pluginRequests).toBe(1));
    expect(icon("meeting_status")).toBeUndefined();
    await vi.waitFor(() => expect(icon("meeting_list")).toBeDefined());
    expect(icon("meeting_status")).toBeDefined();
    expect(pluginRequests).toBe(2);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("discovers newly visible tools in the same session without downloading their cached icon again", async () => {
    const { icon, update, request, fetch } = setup();
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    request.mockImplementation(async (method) =>
      method === "plugins.list"
        ? plugins
        : {
            ...catalog,
            groups: catalog.groups.map((group) =>
              Object.assign({}, group, {
                tools: [
                  ...group.tools,
                  ...["meeting_join", "meeting_leave"].map((id) => ({
                    id,
                    label: id,
                    description: "",
                    rawDescription: "",
                    source: "plugin",
                    pluginId: "meetings",
                  })),
                ],
              }),
            ),
          },
    );
    expect(icon("meeting_join")).toBeUndefined();
    expect(icon("meeting_leave")).toBeUndefined();
    expect(icon("unavailable")).toBeUndefined();
    await vi.waitFor(() => expect(icon("meeting_join")).toBeDefined());
    expect(icon("meeting_leave")?.url).toBe(icon("meeting_status")?.url);
    expect(icon("unavailable")).toBeUndefined();
    await Promise.resolve();
    expect(request.mock.calls.filter(([method]) => method === "tools.effective")).toHaveLength(2);
    expect(request.mock.calls.filter(([method]) => method === "plugins.list")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("shares an icon only across tools owned by its plugin and keeps failed images on the fallback", async () => {
    const { icon, update, request, fetch, revoke } = setup();
    update();
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    expect(icon("meeting_list")?.url).toBe(icon("meeting_status")?.url);
    expect(icon("read")).toBeUndefined();
    expect(icon("other")).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toMatchObject({ pluginId: "meetings", tool: undefined });
    update();
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    icon("meeting_status")?.onError();
    flush();
    expect(icon("meeting_status")).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
  });

  it.each([true])(
    "uses exact per-tool overrides with default availability %s",
    async (defaultAvailable) => {
      const { icon, update, request, fetch } = setup();
      const names = ["mcp__meetings__browser", "mcp__meetings__list", "mcp__meetings__cancel"];
      request.mockImplementation(async (method) =>
        method === "plugins.list"
          ? {
              ...plugins,
              plugins: plugins.plugins.map((plugin) =>
                Object.assign({}, plugin, {
                  hasActivityIcon: defaultAvailable,
                  activityIconTools: [names[2]!, "browser"],
                }),
              ),
            }
          : {
              ...catalog,
              groups: [
                {
                  ...catalog.groups[0]!,
                  tools: names.map((id) => Object.assign({}, catalog.groups[0]!.tools[0]!, { id })),
                },
              ],
            },
      );
      fetch.mockImplementation(async ({ tool }) =>
        tool ? "blob:cancel-glyph" : "blob:default-glyph",
      );
      update();
      for (const name of names) {
        icon(name);
      }
      await vi.waitFor(() => expect(icon(names[2]!)?.url).toBe("blob:cancel-glyph"));
      expect(icon(names[0]!)?.url).toBe(defaultAvailable ? "blob:default-glyph" : undefined);
      expect(icon(names[1]!)?.url).toBe(defaultAvailable ? "blob:default-glyph" : undefined);
      expect(fetch.mock.calls.map(([params]) => [params.pluginId, params.tool])).toEqual([
        ...(defaultAvailable ? [["meetings", undefined]] : []),
        ["meetings", names[2]],
      ]);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps unavailable activity artwork on the neutral fallback without fetching the package logo", async () => {
    const { icon, update, fetch } = setup();
    fetch.mockResolvedValue(null);
    update();
    icon("meeting_status");
    icon("other");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(icon("meeting_status")).toBeUndefined();
    expect(icon("meeting_list")).toBeUndefined();
    expect(icon("other")).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["session", "agent"])(
    "ignores retired %s ownership and releases images when the connection leaves",
    async (change) => {
      const { icon, update, request, context, setSession, fetch, revoke } = setup();
      if (change === "agent") {
        setSession("global", "first");
      }
      const pending = createDeferred<ToolsEffectiveResult>();
      request.mockImplementationOnce(() => pending.promise);
      update();
      icon("meeting_status");
      await Promise.resolve();
      setSession(change === "agent" ? "global" : "second", "second");
      update();
      await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
      pending.resolve({
        ...catalog,
        groups: [
          {
            ...catalog.groups[0]!,
            tools: [{ ...catalog.groups[0]!.tools[0]!, id: "retired_tool" }],
          },
        ],
      });
      await pending.promise;
      await Promise.resolve();
      expect(icon("retired_tool")).toBeUndefined();
      expect(fetch).toHaveBeenCalledOnce();
      context.gateway.snapshot.phase = "offline";
      update();
      expect(icon("meeting_status")).toBeUndefined();
      expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
    },
  );

  it("retires icons and pending ownership when the same client changes credentials", async () => {
    const { icon, update, context, request, revoke } = setup();
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    const pending = createDeferred<ToolsEffectiveResult>();
    request.mockImplementationOnce(() => pending.promise);
    context.gateway.connectionRevision++;
    update();
    expect(icon("meeting_status")).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
    await Promise.resolve();
    context.gateway.connectionRevision++;
    pending.resolve(catalog);
    await pending.promise;
    await Promise.resolve();
    expect(icon("meeting_status")).toBeUndefined();
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
  });

  it("discards an icon response that finishes after the pane disconnects", async () => {
    const { icon, update, dispose, fetch, revoke } = setup();
    const response = createDeferred<string | null>();
    fetch.mockReturnValueOnce(response.promise);
    update();
    icon("meeting_status");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    dispose();
    response.resolve("blob:plugin-icon");
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:plugin-icon"));
    expect(icon("meeting_status")).toBeUndefined();
  });
});
