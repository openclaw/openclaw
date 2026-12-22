import { createComponent, createSignal } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SkillsLibraryListResult } from "../../../../packages/gateway-protocol/src/index.ts";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSnapshot, GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  ChatComposerCapabilityHost,
  ChatComposerCapabilityDialogs,
} from "./chat-composer-capability-host.tsx";
import type { ChatPageHost } from "./chat-state-host.ts";
import { makeCapabilities, makeMenu } from "./components/chat-composer-menu.test-support.ts";
import { ChatComposerPlusMenu } from "./components/chat-composer-plus-menu.tsx";
import { ComposerLibrarySession } from "./composer-library-session.ts";

function createContext(configSnapshot: ConfigSnapshot | null): ApplicationContext {
  return {
    gateway: {
      snapshot: {
        client: {} as GatewayBrowserClient,
        phase: "connected",
        hello: sessionMutationGatewayHello(["operator.admin", "operator.write"]),
      },
    },
    navigate: vi.fn(),
    runtimeConfig: {
      ensureLoaded: vi.fn(async () => undefined),
      state: { configLoading: false, configSnapshot },
    },
    sessions: { state: { modelOverrides: {} } },
  } as unknown as ApplicationContext;
}

function createState(): ChatPageHost {
  return {
    basePath: "",
    client: {} as GatewayBrowserClient,
    connected: true,
    sessionKey: "main",
  } as ChatPageHost;
}

function capabilityHarness(
  request: ReturnType<typeof vi.fn>,
  snapshot: ConfigSnapshot | null = { appliedConfigHash: "config-a", runtimeConfig: {} },
) {
  const host = new ChatComposerCapabilityHost(ComposerLibrarySession);
  const context = createContext(snapshot);
  const state = createState();
  state.client = { request } as unknown as GatewayBrowserClient;
  const session = { key: "main" } as GatewaySessionRow;
  return {
    host,
    context,
    state,
    session,
    props: () => host.props(context, state, session, "main"),
  };
}

function toolsHarness(request: Parameters<typeof capabilityHarness>[0], snapshot?: ConfigSnapshot) {
  const harness = capabilityHarness(request, snapshot);
  harness.context.gateway.snapshot.hello = gatewayHelloForMethods([
    "sessions.patch",
    "tools.effective",
  ]);
  return {
    ...harness,
    open: () => harness.props().onOpenToolAccess?.("github"),
    load: () => harness.props().onLoadView?.("connectors"),
    result: (profile: string) =>
      vi.waitFor(() => expect(harness.props().toolsEffectiveResult?.profile).toBe(profile)),
  };
}

function changeConfig(context: ApplicationContext, appliedConfigHash: string) {
  context.runtimeConfig.state.configSnapshot = { appliedConfigHash, runtimeConfig: {} };
}

function mountDialogs(
  host: ChatComposerCapabilityHost,
  context: ApplicationContext,
  state: ChatPageHost,
  session?: GatewaySessionRow,
) {
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  mountSolid(
    () => {
      const capabilities = projectOwner(host, (owner) => owner);
      return createComponent(ChatComposerCapabilityDialogs, {
        read: () => capabilities.read().dialogView(context, state, session),
      });
    },
    { container },
  );
  return container;
}

function replacedToolsHarness() {
  const [first, second, third] = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
  const request = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(third.promise);
  const harness = toolsHarness(request);
  harness.props().onOpenToolAccess?.("github");
  changeConfig(harness.context, "config-b");
  harness.props().onOpenToolAccess?.("github");
  changeConfig(harness.context, "config-a");
  harness.props().onOpenToolAccess?.("github");
  return { ...harness, first, second, third, request };
}

const toolsResult = (profile: string) => ({ agentId: "main", profile, groups: [] });
const discoveryResult = (profile: string) => ({
  ...toolsResult(profile),
  notices: [
    {
      id: "mcp-not-yet-connected",
      severity: "info" as const,
      message: "MCP tools will appear here after an agent run discovers them.",
      servers: ["github"],
    },
  ],
});
const disabledServer = { mcp: { servers: { docs: { command: "docs-mcp", enabled: false } } } };

function createAddServerHarness(options: {
  globalError?: string;
  throwGlobal?: boolean;
  sessionError?: string;
  refreshError?: string;
  navigateAfterSave?: boolean;
  pendingToolChange?: Promise<void>;
}) {
  const context = createContext({ runtimeConfig: {} });
  const state = createState();
  const session: GatewaySessionRow = {
    key: "main",
    kind: "direct",
    toolOverrides: { skills: { release: false } },
  };
  const events: string[] = [];
  const globalWrites: unknown[] = [];
  context.runtimeConfig.patchFromSnapshot = vi.fn(
    async (build: Parameters<ApplicationContext["runtimeConfig"]["patchFromSnapshot"]>[0]) => {
      events.push("global");
      if (options.throwGlobal) {
        throw new Error("config failed");
      }
      if (options.globalError) {
        context.runtimeConfig.state.lastError = options.globalError;
        return false;
      }
      const result = build({});
      if ("error" in result) {
        throw new Error(result.error);
      }
      globalWrites.push(result.options.raw);
      if (options.pendingToolChange) {
        host.props(context, state, session, "main").onPatchToolOverrides?.({ webSearch: false });
      }
      if (options.navigateAfterSave) {
        state.sessionKey = "other";
      }
      return true;
    },
  );
  context.runtimeConfig.refresh = vi.fn(async () => undefined);
  const refresh = vi.fn(async () => {
    events.push("load");
    if (options.refreshError) {
      throw new Error(options.refreshError);
    }
  });
  const patch = vi.fn(async () => {
    events.push("session");
    if (patch.mock.calls.length === 1 && options.pendingToolChange) {
      await options.pendingToolChange;
    }
    if (options.sessionError) {
      throw new Error(options.sessionError);
    }
    return { ok: true as const, key: session.key, path: "", entry: { sessionId: "test-session" } };
  });
  state.client = context.gateway.snapshot.client;
  const { gateway } = createGatewayHarness(state.client!);
  const sessions = createTestSessionCapability(gateway);
  Object.assign(sessions.state, {
    agentId: "main",
    result: sessionsResult([session]),
  });
  sessions.refresh = refresh;
  sessions.patch = patch;
  state.sessions = sessions;
  const host = new ChatComposerCapabilityHost(ComposerLibrarySession);
  const container = mountDialogs(host, context, state, session);
  const query = (selector: string) => container.querySelector(selector);
  host.props(context, state, session, "main").onAddServer?.();
  return {
    container,
    alert: () => query('[role="alert"]')?.textContent,
    events,
    globalWrites,
    async submit(scope: "session" | "everywhere" = "session") {
      await vi.dynamicImportSettled();
      await waitForSolid(() => expect(query("form")).not.toBeNull());
      const form = query("form");
      container
        .querySelector<HTMLInputElement>(`input.settings-segmented__input[value="${scope}"]`)!
        .click();
      expect(query("form")).toBe(form);
      container.querySelector<HTMLInputElement>('[name="mcp-name"]')!.value = "docs";
      container.querySelector<HTMLInputElement>('input[type="radio"][value="stdio"]')!.click();
      flush();
      container.querySelector<HTMLInputElement>('[name="mcp-target"]')!.value = "docs-mcp";
      query("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitForSolid(() => expect(host.dialogView(context, state, session).busy).toBe(false));
    },
  };
}

describe("ChatComposerCapabilityHost", () => {
  it("gates tool previews on session read access, including callbacks retained across revocation", async () => {
    const request = vi.fn().mockResolvedValue(toolsResult("readable"));
    const { context, props, open, load, result } = toolsHarness(request);
    const scopes = (values: string[]) => {
      context.gateway.snapshot.hello = gatewayHelloForMethods(["tools.effective"], values);
    };
    scopes([]);
    open();
    load();
    expect(request).not.toHaveBeenCalled();
    scopes(["operator.sessions.read"]);
    open();
    await result("readable");
    const retained = props().onOpenToolAccess;
    scopes([]);
    retained?.("github");
    expect(request).toHaveBeenCalledOnce();
    expect(props().toolsEffectiveResult).toBeNull();
    expect(props().onOpenToolAccess).toBeUndefined();
    scopes(["operator.sessions.read"]);
    open();
    await result("readable");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps unavailable plugin settings distinct from an empty configuration in the open menu", async () => {
    const { context, props } = capabilityHarness(vi.fn(), null);
    const guest = sessionMutationGatewayHello([
      "operator.sessions.read",
      "operator.sessions.write",
    ]);
    context.gateway.snapshot.hello = guest;
    const initialMenu = makeMenu({
      open: true,
      view: "connectors",
      capabilityMenu: makeCapabilities(props()),
    });
    let refresh!: () => void;
    const view = mountSolid(() => {
      const [menu, setMenu] = createSignal(initialMenu);
      refresh = () => {
        const capabilityMenu = makeCapabilities(props());
        setMenu((value) => ({ ...value, capabilityMenu }));
      };
      return createComponent(ChatComposerPlusMenu, {
        get menu() {
          return menu();
        },
      });
    });
    await import("./components/chat-composer-plus-menu-content.tsx");
    await import("./components/chat-composer-plus-menu-subview.tsx");
    const expectMessage = (message: string) =>
      waitForSolid(() =>
        expect(
          view.container.querySelector(".agent-chat__capability-menu-state")?.textContent,
        ).toBe(message),
      );
    const add = () => view.getByRole("menuitem", { name: "Add MCP server", hidden: true });
    await expectMessage("You need Gateway read access to see configured MCP servers.");
    expect(add().hasAttribute("disabled")).toBe(true);

    context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.read"]);
    context.runtimeConfig.state.configLoading = true;
    refresh();
    await expectMessage("Loading…");

    context.runtimeConfig.state.configLoading = false;
    context.runtimeConfig.state.configSnapshot = { config: {}, runtimeConfig: null };
    refresh();
    await expectMessage("The MCP server list isn’t available.");

    context.runtimeConfig.state.configSnapshot = { runtimeConfig: {} };
    refresh();
    await expectMessage("No MCP servers configured.");
    expect(add().hasAttribute("disabled")).toBe(true);

    context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.admin"]);
    refresh();
    await expectMessage("No MCP servers yet. Add one to give the agent new tools.");
    expect(add().hasAttribute("disabled")).toBe(false);

    context.runtimeConfig.state.configSnapshot = { runtimeConfig: disabledServer };
    refresh();
    await waitForSolid(() =>
      expect(
        view.getByRole("switch", { name: "docs", hidden: true }).getAttribute("aria-checked"),
      ).toBe("false"),
    );

    context.gateway.snapshot.hello = guest;
    refresh();
    await expectMessage("You need Gateway read access to see configured MCP servers.");
    expect(view.queryByRole("switch", { name: "docs", hidden: true })).toBeNull();
    expect(add().hasAttribute("disabled")).toBe(true);
  });

  it.each([
    [{ globalError: "duplicate" }, "session", "duplicate"],
    [{ throwGlobal: true }, "everywhere", "config failed"],
  ] as const)("stops after a failed global add: %j", async (options, scope, error) => {
    const harness = createAddServerHarness(options);
    await harness.submit(scope);
    expect(harness.alert()?.trim()).toBe(error);
    expect(harness.events).toEqual(["global"]);
  });

  it.each([
    [
      { sessionError: "gateway disconnected" },
      "gateway disconnected",
      ["global", "load", "session", "load"],
    ],
    [
      { navigateAfterSave: true },
      "The active session changed before OpenClaw could enable the server.",
      ["global"],
    ],
    [{ refreshError: "refresh failed" }, "refresh failed", ["global", "load"]],
  ] as const)(
    "retains the disabled global add after a session-stage failure: %j",
    async (options, error, events) => {
      const harness = createAddServerHarness(options);
      await harness.submit();
      expect(harness.globalWrites).toEqual([disabledServer]);
      expect(harness.alert()).toContain(
        "The server was saved but is still disabled. Couldn’t enable it for this session.",
      );
      expect(harness.alert()).toContain(error);
      expect(harness.events).toEqual(events);
      const form = harness.container.querySelector("form")!;
      const failure = harness.container.querySelector('[role="alert"]')!;
      const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(form.contains(failure)).toBe(true);
      expect(submit.form).toBe(form);
      expect(form.lastElementChild?.contains(submit)).toBe(true);
      expect(
        failure.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    },
  );

  it("reports the pending tool change after saving the server without enabling it", async () => {
    const pending = deferred();
    const harness = createAddServerHarness({ pendingToolChange: pending.promise });
    try {
      await harness.submit();
      expect(harness.globalWrites).toEqual([disabledServer]);
      expect(harness.events).toEqual(["global", "session", "load"]);
      expect(harness.alert()).toBe(
        "The server was saved but is still disabled. Couldn’t enable it for this session. " +
          "OpenClaw is still saving a tool change. Wait for it to finish.",
      );
    } finally {
      pending.resolve();
    }
  });

  it("blocks tool override patches without exact sessions.patch access", async () => {
    const request = vi.fn();
    const { context, props } = capabilityHarness(request, { runtimeConfig: {} });
    context.gateway.snapshot.hello = {
      auth: { role: "operator", scopes: ["operator.write"] },
      features: { methods: ["tools.effective"] },
    } as NonNullable<typeof context.gateway.snapshot.hello>;
    const blocked = props();
    expect(blocked.mutationBlockedReason).toBeTruthy();
    blocked.onPatchToolOverrides?.({ skills: { release: true } });
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps Everywhere selectable while a missing session row blocks session submit", async () => {
    const host = new ChatComposerCapabilityHost(ComposerLibrarySession);
    const context = createContext({ runtimeConfig: {} });
    const state = createState();
    host.props(context, state, undefined, "main").onAddServer?.();
    const container = mountDialogs(host, context, state);
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(container.querySelector("form")).not.toBeNull());

    const scope = container.querySelector<HTMLInputElement>(
      'input.settings-segmented__input[value="everywhere"]',
    );
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(scope?.disabled).toBe(false);
    expect(submit?.disabled).toBe(true);
  });

  it("derives capability defaults from the active runtime snapshot", () => {
    const { props } = capabilityHarness(vi.fn(), {
      sourceConfig: {
        mcp: { servers: { source: { command: "source-mcp", enabled: true } } },
        tools: { web: { search: { enabled: false } } },
      },
      runtimeConfig: {
        mcp: { servers: { runtime: { command: "runtime-mcp", enabled: false } } },
        tools: { web: { search: { enabled: true } } },
      },
    });

    expect(props().mcpServers.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
      { name: "runtime", enabled: false },
    ]);
    expect(props().webSearchBaseEnabled).toBe(true);
  });

  it("refetches effective tools when an active connector definition changes", async () => {
    const firstResult = toolsResult("full");
    const secondResult = toolsResult("minimal");
    const request = vi.fn().mockResolvedValueOnce(firstResult).mockResolvedValueOnce(secondResult);
    const { context, props } = capabilityHarness(request, {
      appliedConfigHash: "config-1",
      runtimeConfig: {
        mcp: { servers: { github: { url: "https://mcp.example.test", enabled: true } } },
      },
    });
    context.gateway.snapshot.hello = gatewayHelloForMethods(["tools.effective"]);
    props().onOpenToolAccess?.("github");
    await vi.waitFor(() => expect(props().toolsEffectiveResult).toBe(firstResult));

    context.runtimeConfig.state.configSnapshot = {
      appliedConfigHash: "config-2",
      runtimeConfig: {
        mcp: { servers: { github: { url: "https://new-mcp.example.test", enabled: true } } },
      },
    };
    expect(props().toolsEffectiveLoading).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    props().onLoadView?.("connectors");
    expect(props().toolsEffectiveLoading).toBe(true);

    await vi.waitFor(() => expect(props().toolsEffectiveResult).toBe(secondResult));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refreshes Tool access on reopen while sharing an in-flight request", async () => {
    const beforeRun = toolsResult("before-run");
    const afterRun = toolsResult("after-run");
    const second = deferred<unknown>();
    const request = vi.fn().mockResolvedValueOnce(beforeRun).mockReturnValueOnce(second.promise);
    const { props, open, load, result } = toolsHarness(request);

    open();
    await result("before-run");
    load();
    expect(request).toHaveBeenCalledTimes(1);

    open();
    open();
    expect(request).toHaveBeenCalledTimes(2);
    expect(props().toolsEffectiveLoading).toBe(true);
    second.resolve(afterRun);
    await result("after-run");
  });

  it.each(["before", "after"] as const)(
    "ignores a same-key predecessor finishing %s its replacement",
    async (order) => {
      const { first, second, third, request, props } = replacedToolsHarness();
      expect(request).toHaveBeenCalledTimes(3);
      if (order === "before") {
        first.resolve(toolsResult("stale-a"));
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
        await Promise.resolve();
        await Promise.resolve();
        expect(props()).toMatchObject({ toolsEffectiveResult: null, toolsEffectiveLoading: true });
      }
      third.resolve(toolsResult("newest-a"));
      await vi.waitFor(() => expect(props().toolsEffectiveResult?.profile).toBe("newest-a"));
      if (order === "after") {
        first.resolve(toolsResult("stale-a"));
        await first.promise;
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(props().toolsEffectiveResult?.profile).toBe("newest-a");
      }
      second.resolve(toolsResult("stale-b"));
    },
  );

  it("retires effective tools and requests across a same-client reconnect", async () => {
    const first = deferred<unknown>();
    const current = deferred<unknown>();
    const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(current.promise);
    const { state, props, open, result } = toolsHarness(request);
    state.connectionEpoch = 1;

    open();
    state.connectionEpoch = 2;
    const reconnected = props();
    expect(reconnected).toMatchObject({ toolsEffectiveResult: null, toolsEffectiveLoading: false });
    reconnected.onOpenToolAccess?.("github");
    expect(request).toHaveBeenCalledTimes(2);

    first.resolve(toolsResult("retired-connection"));
    await Promise.resolve();
    await Promise.resolve();
    expect(props()).toMatchObject({ toolsEffectiveResult: null, toolsEffectiveLoading: true });

    current.resolve(toolsResult("current-connection"));
    await result("current-connection");
  });

  it("retires cached skills and their requests across a same-client reconnect", async () => {
    const first = deferred<unknown>();
    const current = deferred<unknown>();
    const statusRequest = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(current.promise);
    const library: SkillsLibraryListResult = {
      entries: [],
      profileId: null,
      multipleProfiles: false,
      defaultTarget: "workspace",
      canManageWorkspace: true,
      defaultSelectionLimit: 64,
      session: { sessionKey: "main", selections: [], attachable: [] },
    };
    const request = vi.fn((method: string) => {
      if (method === "skills.status") {
        return statusRequest();
      }
      if (method === "skills.library.list") {
        return Promise.resolve(library);
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const { state, props } = capabilityHarness(request, { runtimeConfig: {} });
    state.connectionEpoch = 1;
    const skill = (name: string) => ({
      name,
      skillKey: name,
      disabled: false,
      blockedByAllowlist: false,
      missing: { anyBins: [], bins: [], env: [], config: [], os: [] },
    });

    props().onLoadSkills?.();
    state.connectionEpoch = 2;
    const reconnected = props();
    expect(reconnected).toMatchObject({ skills: null, skillsRead: null });
    reconnected.onLoadSkills?.();
    expect(statusRequest).toHaveBeenCalledTimes(2);

    first.resolve({ skills: [skill("retired")] });
    await Promise.resolve();
    await Promise.resolve();
    expect(props().skills).toBeNull();
    expect(props().skillsRead).toBeTruthy();

    current.resolve({ skills: [skill("current")] });
    await vi.waitFor(() => expect(props().skills?.map(({ name }) => name)).toEqual(["current"]));
  });

  it("waits until Tool access opens to reread a settled run, then caches the result", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(discoveryResult("pending"))
      .mockResolvedValueOnce(discoveryResult("discovered"));
    const { state, props, open, load, result } = toolsHarness(request);
    state.chatRunId = "run-1";

    open();
    await result("pending");
    load();
    load();
    expect(request).toHaveBeenCalledTimes(1);

    state.chatRunId = null;
    props();
    props();
    expect(request).toHaveBeenCalledTimes(1);
    open();
    load();
    load();
    expect(request).toHaveBeenCalledTimes(2);
    await result("discovered");
    await vi.waitFor(() => expect(props().toolsEffectiveLoading).toBe(false));
    load();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("ignores a read started during the run when it finishes after the settled reread", async () => {
    const duringRun = deferred<unknown>();
    const afterRun = deferred<unknown>();
    const request = vi
      .fn()
      .mockReturnValueOnce(duringRun.promise)
      .mockReturnValueOnce(afterRun.promise);
    const { state, props, open, load, result } = toolsHarness(request);
    state.chatRunId = "run-1";
    open();

    state.chatRunId = null;
    load();
    expect(request).toHaveBeenCalledTimes(2);

    afterRun.resolve(discoveryResult("discovered"));
    await result("discovered");
    duringRun.resolve(discoveryResult("pending"));
    await duringRun.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(props().toolsEffectiveResult?.profile).toBe("discovered");
  });

  it("shows effective-tools request failures and allows an explicit retry", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("tools unavailable"))
      .mockResolvedValue(toolsResult("full"));
    const { props } = toolsHarness(request, { runtimeConfig: {} });

    props().onOpenToolAccess?.("github");
    await vi.waitFor(() => expect(props().toolsEffectiveError).toBe(true));

    expect(props().toolAccessMutationBlockedReason).toBe("Couldn’t load tools. Try again.");

    props().onOpenToolAccess?.("github");
    await vi.waitFor(() => expect(props().toolsEffectiveResult).not.toBeNull());
  });

  it("refetches effective tools for connectors view after same-client reconnect or settled run", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(toolsResult("initial"))
      .mockResolvedValueOnce(toolsResult("reconnected"))
      .mockResolvedValueOnce(toolsResult("after-run"));
    const { state, props, open, load, result } = toolsHarness(request);
    state.connectionEpoch = 1;

    open();
    await result("initial");
    expect(request).toHaveBeenCalledTimes(1);

    // Same-client reconnect must invalidate cached tools even for non-forced connectors view loads.
    state.connectionEpoch = 2;
    expect(props().toolsEffectiveResult).toBeNull();
    load();
    await result("reconnected");
    expect(request).toHaveBeenCalledTimes(2);

    // Settled run must invalidate cached tools for subsequent connectors view loads.
    state.chatRunId = "run-1";
    props();
    state.chatRunId = null;
    props();
    load();
    await result("after-run");
    expect(request).toHaveBeenCalledTimes(3);
  });
});
