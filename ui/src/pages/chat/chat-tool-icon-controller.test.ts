import { createRoot, createSignal, flush, untrack } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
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

const group = catalog.groups[0]!;
const branded = plugins.plugins.map((plugin) => ({ ...plugin, hasToolBrandIcon: true }));
const namedTool = (id: string) => ({ ...group.tools[0]!, id });

function setup(isPresented?: () => boolean) {
  const client = new GatewayBrowserClient({ url: window.location.origin.replace(/^http/u, "ws") });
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
    hello: {
      ...gatewayHelloForMethods(["plugins.list", "tools.effective"]),
      server: { bootId: "stable-boot" },
    },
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
      }, isPresented),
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
    setInventory: (tools = group.tools, entries = plugins.plugins) => {
      request.mockImplementation(async (method) =>
        method === "plugins.list"
          ? { ...plugins, plugins: entries }
          : { ...catalog, groups: [{ ...group, tools }] },
      );
    },
    icon: (name: string, mode?: "cached") => untrack(() => icons.get(name, mode)),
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

useMockCleanup({ unstubGlobals: true });

describe("chat tool icon ownership", () => {
  it("retires old artwork when a tool changes plugins on the same connection", async () => {
    const { icon, context, update, setInventory, fetch, revoke } = setup();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    setInventory([{ ...namedTool("meeting_status"), pluginId: "unused" }]);
    context.gateway.snapshot.pluginCapabilities = { ok: true, descriptors: [], generation: 2 };
    update();
    expect(icon("meeting_status")).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    expect(fetch.mock.calls.map(([params]) => params.pluginId)).toEqual(["meetings", "unused"]);
  });

  it("retries interrupted images without rediscovering tools after reconnect", async () => {
    let visible = true;
    const { icon, request, context, update, setInventory, fetch } = setup(() => visible);
    context.gateway.snapshot.pluginCapabilities = { ok: true, descriptors: [], generation: 2 };
    update();
    const image = createDeferred<string | null>();
    fetch.mockReturnValueOnce(image.promise);
    icon("read");
    icon("meeting_status");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const snapshot = context.gateway.snapshot;
    visible = false;
    snapshot.phase = "reconnecting";
    update();
    expect(fetch.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    image.reject(new Error("offline"));
    await vi.dynamicImportSettled();
    snapshot.phase = "connected";
    snapshot.hello = { ...snapshot.hello! };
    update();
    expect(icon("meeting_status")).toBeUndefined();
    visible = true;
    expect(icon("read")).toBeUndefined();
    await vi.waitFor(() => expect(icon("meeting_status")?.url).toBe("blob:plugin-icon"));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
    icon("meeting_join");
    visible = false;
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    visible = true;
    setInventory(
      [...group.tools, { ...namedTool("meeting_join"), pluginId: "calendar" }],
      [{ ...plugins.plugins[0]!, id: "calendar" }],
    );
    await vi.waitFor(() => expect(icon("meeting_join")).toBeDefined());
    const owners = fetch.mock.calls.map(([params]) => params.pluginId);
    expect(owners).toEqual(["meetings", "meetings", "calendar"]);
  });

  it("cancels pending artwork when hidden and reuses the mapping on return", async () => {
    const [visible, show] = createSignal(true);
    const { icon, request, fetch, revoke } = setup(visible);
    const image = createDeferred<string | null>();
    fetch.mockReturnValueOnce(image.promise);
    icon("meeting_status");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    show(false);
    flush();
    expect(fetch.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    image.resolve("blob:retired");
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:retired"));
    show(true);
    flush();
    await vi.waitFor(() => expect(icon("meeting_status", "cached")?.url).toBe("blob:plugin-icon"));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retires unverifiable artwork without looking up unknown names until opened", async () => {
    const { icon, request, context, update, revoke, setInventory, fetch } = setup();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    expect(icon("unseen_status", "cached")).toBeUndefined();
    await vi.dynamicImportSettled();
    expect(fetch).toHaveBeenCalledOnce();
    setInventory([{ ...namedTool("meeting_status"), pluginId: "unused" }]);
    const snapshot = context.gateway.snapshot;
    snapshot.hello = { ...snapshot.hello! };
    update();
    expect(icon("meeting_status", "cached")).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
    expect(icon("new_tool", "cached")).toBeUndefined();
    await vi.dynamicImportSettled();
    expect(request).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    expect(fetch.mock.calls.map(([params]) => params.pluginId)).toEqual(["meetings", "unused"]);
  });

  it("discards discovery that arrives from the old socket after reconnect", async () => {
    const { icon, request, context, update, fetch } = setup();
    const previous = createDeferred<ToolsEffectiveResult>();
    request.mockImplementationOnce(() => previous.promise);
    icon("meeting_status");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    context.gateway.snapshot.hello = { ...context.gateway.snapshot.hello! };
    update();
    previous.resolve(catalog);
    expect(icon("meeting_status", "cached")).toBeUndefined();
    await vi.dynamicImportSettled();
    expect(request).toHaveBeenCalledTimes(2);
    expect(icon("meeting_status")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    expect(icon("meeting_list")).toBeDefined();
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("retires artwork when a reconnect changes the recovery scope", async () => {
    const { icon, context, update, revoke } = setup();
    const snapshot = context.gateway.snapshot;
    snapshot.hello!.auth!.recoveryScope = "reader-one";
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    snapshot.phase = "reconnecting";
    update();
    snapshot.phase = "connected";
    snapshot.hello = {
      ...snapshot.hello!,
      auth: { ...snapshot.hello!.auth!, recoveryScope: "reader-two" },
    };
    update();
    expect(icon("meeting_status")).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:plugin-icon");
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
    const { icon, setInventory, fetch } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:brand");
    setInventory(
      [
        ...group.tools.map((tool) =>
          tool.id === "meeting_list" ? { ...tool, source: "mcp" as const } : tool,
        ),
        { ...namedTool("web_search"), source: "core" },
      ],
      branded,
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
    const { icon, setInventory, fetch } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:brand");
    setInventory(
      ["browser", "canvas", "web_search", "mcp__notes__browser", "search", "structured_output"].map(
        namedTool,
      ),
      branded,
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
    const { icon, setInventory } = setup();
    const logo = vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue("blob:linear");
    const tool = { ...group.tools[0]!, source: "mcp" as const };
    setInventory(
      [
        { ...tool, id: "linear__list_issues", pluginId: "linear-wrapper" },
        { ...tool, id: "unowned__list_issues", pluginId: "bundle-mcp" },
        { ...tool, id: "wrapper_native", pluginId: "linear-wrapper", source: "plugin" },
        { ...tool, id: "meetings__list", pluginId: "meetings" },
        { ...tool, id: "web_search", pluginId: "linear-wrapper" },
      ],
      [
        ...plugins.plugins,
        { ...plugins.plugins[0]!, id: "linear-wrapper", hasActivityIcon: false },
      ],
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
    const { icon, setInventory, fetch } = setup();
    vi.spyOn(iconLoader, "fetchPluginIconBlobUrl").mockResolvedValue(null);
    setInventory(group.tools, branded);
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
    await vi.dynamicImportSettled();
    expect(pluginRequests).toBe(1);
    await vi.waitFor(() => expect(icon("meeting_list")).toBeDefined());
    expect(icon("meeting_status")).toBeDefined();
    expect(pluginRequests).toBe(2);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("discovers newly visible tools in the same session without downloading their cached icon again", async () => {
    const { icon, update, request, setInventory, fetch } = setup();
    update();
    await vi.waitFor(() => expect(icon("meeting_status")).toBeDefined());
    setInventory([
      ...group.tools,
      ...["meeting_join", "meeting_leave"].map((id) => Object.assign(namedTool(id), { label: id })),
    ]);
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
      const { icon, update, request, setInventory, fetch } = setup();
      const names = ["mcp__meetings__browser", "mcp__meetings__list", "mcp__meetings__cancel"];
      setInventory(
        names.map(namedTool),
        plugins.plugins.map((plugin) =>
          Object.assign({}, plugin, {
            hasActivityIcon: defaultAvailable,
            activityIconTools: [names[2]!, "browser"],
          }),
        ),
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
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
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
