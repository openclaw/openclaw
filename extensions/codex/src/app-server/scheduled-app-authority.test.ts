import { describe, expect, it, vi } from "vitest";
import { appMetadata } from "./app-inventory.test-helpers.js";
import { codexPluginConfig } from "./plugin-inventory.test-helpers.js";
import {
  buildPluginAppPolicyContext,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";
import {
  buildLegacyScheduledCodexAppRecoveryPrompt,
  buildScheduledCodexAppAuthorityInputFingerprint,
  captureScheduledCodexAppAuthority,
  intersectCodexPluginThreadConfigWithScheduledAuthority,
  readCurrentCodexScheduledAppPolicy,
  resolveScheduledCodexAppCreatorCaptureDecision,
} from "./scheduled-app-authority.js";
import { scheduledAppApprovalPolicyCases } from "./scheduled-app-authority.test-support.js";
import { readCodexManagedRequirementsFingerprint } from "./thread-requests.js";

function appPolicy(
  appName: string,
  destructiveApprovalMode: "allow" | "ask" | "deny" | "auto" = "allow",
  allow = true,
) {
  return {
    source: "account" as const,
    appName,
    allowDestructiveActions: allow,
    allowOpenWorld: allow,
    destructiveApprovalMode,
    mcpServerNames: [],
  };
}

function policyContext() {
  return buildPluginAppPolicyContext(
    { calendar: appPolicy("Calendar"), disabled: appPolicy("Disabled", "deny", false) },
    {},
  );
}

const preparedAuth = {
  kind: "prepared-profile" as const,
  profileId: "openai:work",
  accountId: "acct-1",
};

function capture(
  request: (
    method: string,
    params: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => Promise<unknown>,
  options: Partial<Omit<Parameters<typeof captureScheduledCodexAppAuthority>[0], "client">> = {},
) {
  return captureScheduledCodexAppAuthority({
    client: { request } as never,
    threadId: "thread-final",
    readFreshAppSummaries: async (appIds) =>
      (
        (await request("app/read", { appIds, includeTools: true })) as {
          apps: ReturnType<typeof appMetadata>[];
        }
      ).apps,
    policyContext: policyContext(),
    auth: preparedAuth,
    ...options,
  });
}

function toolsByApp(...tools: string[]) {
  return new Map([["calendar", new Map(tools.map((tool) => [tool, {}]))]]);
}

function expectCalendarTools(config: CodexPluginThreadConfig, tools: Record<string, unknown>) {
  expect(config.configPatch).toMatchObject({ apps: { calendar: { tools } } });
}

function connectorTool(destructiveHint?: boolean, openWorldHint?: boolean) {
  return {
    _meta: { connector_id: "calendar" },
    ...(destructiveHint === undefined ? {} : { annotations: { destructiveHint, openWorldHint } }),
  };
}

function toolConfig(default_tools_enabled: boolean, tools: Record<string, unknown> = {}) {
  return { default_tools_enabled, tools };
}

function policyClient({
  tools = {},
  config = {},
  requirements,
  inventory,
  apps = [{ id: "calendar", enabled: true, callable: true }],
  observe = () => {},
}: {
  tools?: Record<string, unknown>;
  config?: Record<string, unknown>;
  requirements?: unknown;
  inventory?: Array<ReturnType<typeof appMetadata>>;
  apps?: Array<{ id: string; enabled: boolean; callable: boolean }>;
  observe?: (method: string, params: unknown, options?: { timeoutMs?: number }) => void;
} = {}) {
  return vi.fn(async (method: string, params: unknown, options?: { timeoutMs?: number }) => {
    observe(method, params, options);
    switch (method) {
      case "app/installed":
        return { apps };
      case "app/read":
        if (!inventory) {
          throw new Error(`unexpected method ${method}`);
        }
        return { apps: inventory, missingAppIds: [] };
      case "mcpServerStatus/list":
        return { data: [{ name: "codex_apps", tools }], nextCursor: null };
      case "config/read":
        return { config, layers: [] };
      case "configRequirements/read":
        if (requirements === undefined) {
          throw new Error(`unexpected method ${method}`);
        }
        return { requirements };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
}

function scheduledProvider(request: Parameters<typeof capture>[0], requestTimeoutMs = 2_000) {
  return preparePluginThreadConfigForTest(
    {},
    "account-1",
    authority(),
  )({
    requestTimeoutMs,
    signal: new AbortController().signal,
    client: { request } as never,
    scheduledRuntimeAuthority: authority(),
  });
}

function capturedApp(
  tools: Record<string, string> = { list: "auto", edit: "approve" },
  allow = true,
  destructiveApprovalMode = "allow",
) {
  return {
    id: "calendar",
    allowDestructiveActions: allow,
    allowOpenWorld: allow,
    destructiveApprovalMode,
    tools,
  };
}

function authority(overrides?: Record<string, unknown>) {
  return {
    version: 1 as const,
    runtimeId: "codex",
    namespace: "codex.apps",
    payload: {
      version: 1,
      auth: { profileId: "openai:work", accountId: "acct-1" },
      apps: [capturedApp()],
      ...overrides,
    },
  };
}

function threadConfig(unrestricted = false): CodexPluginThreadConfig {
  const context = buildPluginAppPolicyContext(
    {
      calendar: appPolicy("Calendar", "ask", false),
      newly_connected: appPolicy("New"),
    },
    {},
  );
  return {
    enabled: true,
    fingerprint: "current-fingerprint",
    inputFingerprint: "current-input",
    configPatch: { apps: {} },
    provisionalAppIds: ["calendar", "newly_connected"],
    policyContext: unrestricted ? policyContext() : context,
    diagnostics: [],
  };
}

function intersect(
  config: Record<string, unknown> = {},
  {
    thread = threadConfig(),
    tools = toolsByApp("edit"),
  }: {
    thread?: CodexPluginThreadConfig;
    tools?: NonNullable<
      Parameters<typeof intersectCodexPluginThreadConfigWithScheduledAuthority>[2]
    >["toolsByApp"];
  } = {},
) {
  return intersectCodexPluginThreadConfigWithScheduledAuthority(thread, authority(), {
    config,
    toolsByApp: tools,
  });
}

describe("scheduled Codex app authority", () => {
  it.each([
    [{ authenticatedScheduledMode: true }, "scheduled Codex continuation"],
    [{ usesSupervisionConnection: true }, "supervised connection"],
    [{ homeScope: "user" }, "user-home runtime"],
    [{ hasPreparedAccountIdentity: false }, "configured app-server identity"],
  ] as const)("refuses creator capture for %j before mutation", (overrides, message) => {
    const decision = resolveScheduledCodexAppCreatorCaptureDecision({
      appsMayBeVisible: true,
      authenticatedScheduledMode: false,
      usesSupervisionConnection: false,
      homeScope: "agent",
      hasPreparedAccountIdentity: true,
      hasConfiguredAppServerIdentity: false,
      ...overrides,
    });

    expect(decision).toMatchObject({ required: true, supported: false });
    expect(decision.unavailableReason).toContain(message);
    expect(decision.unavailableReason).toContain("no automation changes were saved");
  });

  it.each([
    ["prepared profile", true, false],
    ["configured app-server", false, true],
  ])("supports creator capture with a %s identity", (_name, prepared, configured) => {
    expect(
      resolveScheduledCodexAppCreatorCaptureDecision({
        appsMayBeVisible: true,
        authenticatedScheduledMode: false,
        usesSupervisionConnection: false,
        homeScope: "agent",
        hasPreparedAccountIdentity: prepared,
        hasConfiguredAppServerIdentity: configured,
      }),
    ).toEqual({ required: true, supported: true });
  });

  it.each(["prepared profile", "configured server", "no connector"] as const)(
    "captures exact-thread authority with %s",
    async (kind) => {
      const configured = kind === "configured server";
      const request = policyClient({
        apps: [
          { id: "calendar", enabled: true, callable: true },
          ...(configured ? [] : [{ id: "disabled", enabled: false, callable: true }]),
        ],
        tools:
          kind === "no connector"
            ? {}
            : configured
              ? { list: connectorTool() }
              : {
                  list: { title: "List events", ...connectorTool() },
                  create: connectorTool(),
                  unrelated: { _meta: { connector_id: "other" } },
                },
        config: configured
          ? {}
          : { apps: { calendar: { tools: { "List events": { approval_mode: "writes" } } } } },
        requirements: configured
          ? { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command" }] }] } }
          : undefined,
        observe: (method, params) => {
          if (method === "app/installed" || method === "mcpServerStatus/list") {
            expect(params).toMatchObject({ threadId: "thread-final" });
          }
        },
      });
      const auth = configured
        ? {
            kind: "configured-app-server" as const,
            connectionFingerprint: "configured-connection",
          }
        : preparedAuth;
      const managedRequirementsFingerprint = configured
        ? await readCodexManagedRequirementsFingerprint({ request } as never)
        : undefined;
      const captured = await capture(request, { auth, configCwd: "/workspace" });
      if (kind === "no connector") {
        expect(captured).toBeUndefined();
      } else {
        expect(captured).toEqual(
          authority({
            apps: [capturedApp(configured ? {} : { list: "writes" })],
            ...(configured ? { auth: { ...auth, managedRequirementsFingerprint } } : {}),
          }),
        );
      }
      expect(request).toHaveBeenCalledWith(
        "config/read",
        { includeLayers: false, cwd: "/workspace" },
        expect.any(Object),
      );
    },
  );

  const read = {
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: {
      connector_id: "calendar",
      connector_name: "Calendar",
      _codex_apps: { resource_uri: "/calendar/link/list" },
    },
  };
  const requestedTools = ["read", "mcp__codex_apps__calendar_list"];
  function withReads(id: string, ...names: string[]) {
    return {
      ...appMetadata(id),
      toolSummaries: names.map((name) => ({
        name,
        title: null,
        description: "",
        disabledReason: null,
        isEnabled: true,
        isReadOnly: true,
      })),
    };
  }

  it("does not reinterpret a v1 configured MCP tool as an exact native selector", () => {
    const config = threadConfig(true);
    const current = { config: {}, toolsByApp: toolsByApp("calendar-list") };
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(config, authority(), current, [
        "mcp__codex_apps__list_sources",
      ]),
    ).not.toThrow();
  });

  it("refuses the same callable name in native and configured tools instead of saving a whole app", async () => {
    const request = policyClient({ tools: { "calendar-list": read } });
    await expect(
      capture(request, { requestedTools, configuredTools: new Set(requestedTools) }),
    ).rejects.toThrow(/ambiguous|both a configured/i);
  });

  it("rejects a native selector mixed with wildcard defaults and diagnoses shortened names", async () => {
    const request = policyClient({ tools: { "calendar-list": read } });
    await expect(capture(request, { requestedTools: [...requestedTools, "*"] })).rejects.toThrow(
      /wildcard/i,
    );
    await expect(
      capture(request, { requestedTools: ["mcp__codex_apps__calendar_xxxx_12345"] }),
    ).rejects.toThrow(/shorten|disambiguat/i);
  });

  it("replays only verified native names when a configured server shares the prefix", async () => {
    const inventory = [withReads("calendar", "list")];
    const request = policyClient({ inventory, tools: { "calendar-list": read } });
    const configured = "mcp__codex_apps__list_sources";
    const mixed = [...requestedTools, configured];
    const captured = await capture(request, {
      requestedTools: mixed,
      configuredTools: new Set([configured]),
    });
    const stored = structuredClone(captured);
    if (!stored) {
      throw new Error("missing mixed grant");
    }
    const current = await readCurrentCodexScheduledAppPolicy({ request, appInventory: inventory });
    const replay = (names: string[], grant = stored) =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(
        threadConfig(true),
        grant,
        current,
        names,
      );
    expectCalendarTools(replay(mixed), { "calendar-list": { enabled: true } });
    expect(stored.payload.nativeTools).toEqual(["mcp__codex_apps__calendar_list"]);
    expect(() => replay([configured])).toThrow(/saved grant/);
    const changed = (nativeTools: string[]) => ({
      ...stored,
      payload: { ...stored.payload, nativeTools },
    });
    expect(() => replay(mixed, changed([configured]))).toThrow(/cannot verify|saved grant/i);
    expect(() => replay(mixed, changed([]))).toThrow(/invalid/i);
  });

  it("rejects a cached enabled summary if the authoritative read is disabled or unavailable", async () => {
    const inventory = [withReads("calendar", "list")];
    const request = policyClient({ inventory, tools: { "calendar-list": read } });
    const disabled = withReads("calendar", "list");
    disabled.toolSummaries[0]!.isEnabled = false;
    const readFreshAppSummaries = vi.fn(async () => [disabled]);
    await expect(capture(request, { requestedTools, readFreshAppSummaries })).rejects.toThrow(
      /cannot verify/i,
    );
    expect(readFreshAppSummaries).toHaveBeenCalledOnce();
    await expect(
      capture(request, { requestedTools, readFreshAppSummaries: undefined }),
    ).rejects.toThrow(/fresh/i);
  });

  it("refuses a retained scheduled thread after a fresh refusal with unchanged cached inputs", async () => {
    const inventory = [withReads("calendar", "list")];
    const request = policyClient({ inventory, tools: { "calendar-list": read } });
    const captured = await capture(request, { requestedTools });
    const live = structuredClone(inventory);
    const readFreshAppSummaries = vi.fn(async () => live);
    const provider = preparePluginThreadConfigForTest(
      codexPluginConfig({ allow_all_plugins: true }),
      "cached-enabled",
      captured,
    )({
      requestTimeoutMs: 5000,
      signal: new AbortController().signal,
      client: { request } as never,
      scheduledRuntimeAuthority: captured,
      requestedTools,
      readFreshAppSummaries,
    });
    const thread = { threadId: "retained" };
    expectCalendarTools(await provider.build(thread), { "calendar-list": { enabled: true } });
    live[0]!.toolSummaries[0]!.isEnabled = false;
    await expect(provider.build(thread)).rejects.toThrow(/no longer available/);
    expect(readFreshAppSummaries).toHaveBeenCalledTimes(2);
    expect(inventory[0]!.toolSummaries[0]!.isEnabled).toBe(true);
  });

  it("binds the callable Calendar selector to the raw MCP action on the creator thread", async () => {
    const request = policyClient({
      inventory: [withReads("calendar", "list")],
      tools: { "calendar-list": read },
    });
    const captured = await capture(request, { requestedTools });
    expect(captured?.payload).toMatchObject({
      apps: [{ id: "calendar", tools: { "calendar-list": "auto" } }],
    });
    expect(request).toHaveBeenCalledWith(
      "app/read",
      { threadId: "thread-final", appIds: ["calendar"], includeTools: true },
      expect.any(Object),
    );
  });

  it.each([
    ["writes", "auto", "auto", "auto"],
    ["auto", "writes", "auto", "auto"],
    ["prompt", "writes", "prompt", "prompt"],
    ["writes", "prompt", "auto", "prompt"],
  ])("preserves the exact read approval from %s to %s", async (before, after, stored, active) => {
    const inventory = [withReads("calendar", "list")];
    const client = (approval_mode: string) =>
      policyClient({
        inventory,
        tools: { "calendar-list": read },
        config: { apps: { calendar: { tools: { "calendar-list": { approval_mode } } } } },
      });
    const captured = await capture(client(before), { requestedTools });
    expect(captured?.payload).toMatchObject({
      apps: [{ tools: { "calendar-list": stored } }],
    });
    const current = await readCurrentCodexScheduledAppPolicy({
      request: client(after),
      appInventory: inventory,
    });
    const replay = intersectCodexPluginThreadConfigWithScheduledAuthority(
      threadConfig(true),
      captured,
      current,
      requestedTools,
    );
    expectCalendarTools(replay, { "calendar-list": { enabled: true, approval_mode: active } });
  });

  it("checks the selected summary again on a retained scheduled thread", async () => {
    const tools = { "calendar-list": read };
    const current = policyClient({ inventory: [withReads("calendar", "list")], tools });
    const removed = policyClient({ inventory: [appMetadata("calendar")], tools });
    const captured = await capture(current, { requestedTools });
    let request = current;
    const provider = preparePluginThreadConfigForTest(
      codexPluginConfig({ allow_all_plugins: true }),
      "scheduled-retained",
      captured,
    )({
      requestTimeoutMs: 5_000,
      signal: new AbortController().signal,
      client: { request: (...args: Parameters<typeof current>) => request(...args) } as never,
      scheduledRuntimeAuthority: captured,
      readFreshAppSummaries: async () => [withReads("calendar", "list")],
      requestedTools,
    });
    const thread = { threadId: "retained" };
    expectCalendarTools(await provider.build(thread), { "calendar-list": { enabled: true } });
    request = removed;
    await expect(provider.build(thread)).rejects.toThrow(/no longer available/);
    expect(removed).toHaveBeenCalledWith(
      "app/read",
      { threadId: "retained", appIds: ["calendar"], includeTools: true },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  it("uses the displayed connector namespace and strips a raw connector ID prefix", async () => {
    const calendar = { ...read, _meta: { ...read._meta, connector_name: "Work Calendar" } };
    const request = policyClient({
      inventory: [withReads("calendar", "list")],
      tools: { "calendar-List": calendar },
    });
    const captured = await capture(request, {
      requestedTools: ["mcp__codex_apps__work_calendar_list"],
    });
    expect(captured?.payload).toMatchObject({
      apps: [{ id: "calendar", tools: { "calendar-List": "auto" } }],
    });
  });

  it.each([
    { resource_uri: "/calendar/other/list" },
    { resource_uri: "/calendar/link/search" },
    { resource_uri: "/calendar/link/list", requires_explicit_link_id: true },
  ])("refuses a changed connection or action: %o", async (resource) => {
    const inventory = [withReads("calendar", "list", "search")];
    const fixed = policyClient({ inventory, tools: { "calendar-list": read } });
    const captured = await capture(fixed, { requestedTools });
    const request = policyClient({
      inventory,
      tools: {
        "calendar-list": { ...read, _meta: { ...read._meta, _codex_apps: resource } },
      },
    });
    const current = await readCurrentCodexScheduledAppPolicy({ request, appInventory: inventory });
    const replay = () =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(
        threadConfig(true),
        captured,
        current,
        requestedTools,
      );
    if (resource.requires_explicit_link_id) {
      expect(replay).toThrow(/calendar_list/i);
      await expect(capture(request, { requestedTools })).rejects.toThrow(/calendar_list.*retry/i);
    } else {
      expect(replay).toThrow(/saved grant.*reauthorize/i);
    }
  });

  it.each(["missing", "different", "disabled", "write"])(
    "does not save a callable read with a %s summary",
    async (fault) => {
      const app = withReads("calendar", fault === "different" ? "search" : "list");
      app.toolSummaries[0]!.isEnabled = fault !== "disabled";
      app.toolSummaries[0]!.isReadOnly = fault !== "write";
      const request = policyClient({
        tools: { "calendar.list": read },
        inventory: [fault === "missing" ? appMetadata("calendar") : app],
      });
      await expect(capture(request, { requestedTools })).rejects.toThrow(/calendar_list.*retry/i);
    },
  );

  it("restricts a mixed selection to its five apps and fourteen native reads", async () => {
    const apps = Array.from({ length: 6 }, (_, i) => ({
      id: `app${i}`,
      enabled: true,
      callable: true,
    }));
    const context = buildPluginAppPolicyContext(
      Object.fromEntries(apps.map(({ id }) => [id, appPolicy(id)])),
      {},
    );
    const tools = Object.fromEntries(
      apps.flatMap(({ id }) =>
        ["profile", "search", "list"].map((action) => [
          `${id}.${action}`,
          {
            ...read,
            _meta: {
              connector_id: id,
              connector_name: id,
              _codex_apps: { resource_uri: `/${id}/link/${action}` },
            },
          },
        ]),
      ),
    );
    const names = Object.keys(tools)
      .slice(0, 14)
      .map((key) => `mcp__codex_apps__${key.replace(".", "_")}`);
    const inventory = apps.map(({ id }) => withReads(id, "profile", "search", "list"));
    const stored = await capture(policyClient({ apps, tools, inventory }), {
      requestedTools: ["local_report", ...names],
      policyContext: context,
    });
    expect(stored).toEqual(
      authority({
        version: 2,
        selectionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
        apps: apps.slice(0, 5).map(({ id }) => ({
          id,
          readOnly: true,
          allowDestructiveActions: false,
          allowOpenWorld: false,
          destructiveApprovalMode: "deny",
          tools: {
            [`${id}.profile`]: "auto",
            [`${id}.search`]: "auto",
            ...(id === "app4" ? {} : { [`${id}.list`]: "auto" }),
          },
        })),
      }),
    );
  });

  it("captures only the selected native read and keeps new reads disabled on replay", async () => {
    const captured = await capture(
      policyClient({
        apps: ["calendar", "disabled"].map((id) => ({ id, enabled: true, callable: true })),
        inventory: [withReads("calendar", "list")],
        tools: {
          "calendar.list": read,
          "calendar.edit": connectorTool(true, false),
          "other.list": { ...read, _meta: { connector_id: "disabled" } },
        },
      }),
      { requestedTools },
    );
    expect(captured).toEqual(
      authority({
        version: 2,
        selectionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
        apps: [{ ...capturedApp({ "calendar.list": "auto" }, false, "deny"), readOnly: true }],
      }),
    );
    const inventory = [withReads("calendar", "list", "new")];
    const request = policyClient({
      inventory,
      tools: {
        "calendar.list": read,
        "calendar.new": {
          ...read,
          _meta: {
            connector_id: "calendar",
            connector_name: "Calendar",
            _codex_apps: { resource_uri: "/calendar/link/new" },
          },
        },
      },
    });
    const serialized = JSON.stringify(captured);
    const stored: typeof captured = JSON.parse(serialized);
    const widened = JSON.parse(serialized);
    widened.payload.apps[0].allowOpenWorld = true;
    expect(() => buildScheduledCodexAppAuthorityInputFingerprint("base", widened)).toThrow(
      /Stored Codex app authority is invalid/,
    );
    const replay = await preparePluginThreadConfigForTest(
      codexPluginConfig({ allow_all_plugins: true }),
      "scheduled-selected",
      stored,
    )({
      requestTimeoutMs: 5_000,
      signal: new AbortController().signal,
      client: { request } as never,
      scheduledRuntimeAuthority: stored,
      readFreshAppSummaries: async () => inventory,
      requestedTools,
    }).build({ threadId: "scheduled-thread" });
    expectCalendarTools(replay, {
      "calendar.list": { enabled: true },
      "calendar.new": { enabled: false },
    });
    expect(replay.policyContext.apps.calendar?.readOnlyTools?.["calendar.new"]?.enabled).toBe(
      false,
    );
    const current = await readCurrentCodexScheduledAppPolicy({ request, appInventory: inventory });
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(threadConfig(true), stored, current),
    ).toThrow(/exact tool list/);
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(
        threadConfig(true),
        captured,
        current,
        ["mcp__codex_apps__calendar_new"],
      ),
    ).toThrow(/saved grant/);
  });

  it.each([
    ["unknown", {}],
    [
      "write",
      { "calendar.list": { ...read, annotations: { ...read.annotations, destructiveHint: true } } },
    ],
    [
      "different namespace",
      { "calendar.list": { ...read, _meta: { ...read._meta, connector_name: "Notes" } } },
    ],
    [
      "ambiguous namespace",
      {
        "calendar.list": read,
        "calendar.search": { ...read, _meta: { ...read._meta, connector_id: "disabled" } },
      },
    ],
    [
      "hidden from the model",
      { "calendar.list": { ...read, _meta: { ...read._meta, ui: { visibility: ["app"] } } } },
    ],
    ["unverified", { "calendar.list": { ...read, annotations: { readOnlyHint: true } } }],
    ["ambiguous", { "calendar.list": read, calendar_list: read }],
    [
      "open world",
      { "calendar.list": { ...read, annotations: { ...read.annotations, openWorldHint: true } } },
    ],
    ["disabled", { "calendar.list": read }],
  ] as const)("refuses a native read before saving: %s", async (kind, tools) => {
    const config = kind === "disabled" ? { apps: { calendar: { enabled: false } } } : {};
    const inventory = [withReads("calendar", "list")];
    await expect(
      capture(policyClient({ tools, config, inventory }), { requestedTools }),
    ).rejects.toThrow(/mcp__codex_apps__calendar_list/);
  });

  it("fits a large tool catalog in the cron authority budget without losing approval limits", async () => {
    const list = (i: number) => `mcp__codex_apps__calendar__list_events_for_calendar_${i}`;
    const tools = {
      ...Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [list(i), connectorTool()])),
      constructor: connectorTool(),
      edit: connectorTool(),
    };
    const captured = await capture(
      policyClient({
        tools,
        config: { apps: { calendar: { tools: { edit: { approval_mode: "prompt" } } } } },
      }),
      {
        policyContext: buildPluginAppPolicyContext({ calendar: appPolicy("Calendar", "auto") }, {}),
      },
    );

    expect(Buffer.byteLength(JSON.stringify(captured))).toBeLessThanOrEqual(64 * 1024);
    const relaxed = intersectCodexPluginThreadConfigWithScheduledAuthority(
      threadConfig(true),
      captured,
      {
        config: {},
        toolsByApp: toolsByApp(list(0), "constructor", "edit"),
      },
    );
    expectCalendarTools(relaxed, {
      [list(0)]: { enabled: true, approval_mode: "auto" },
      constructor: { enabled: true, approval_mode: "auto" },
      edit: { enabled: true, approval_mode: "prompt" },
    });
  });

  it("keeps an explicit prompt for ask apps even when it matches the app ceiling", async () => {
    const captured = await capture(policyClient({ tools: { edit: connectorTool(true, false) } }), {
      policyContext: buildPluginAppPolicyContext({ calendar: appPolicy("Calendar", "ask") }, {}),
    });
    expect(captured).toMatchObject({ payload: { apps: [{ tools: { edit: "prompt" } }] } });
  });

  it("does not hide a blank tool name by omitting its default approval", async () => {
    const captured = await capture(policyClient({ tools: { " ": connectorTool() } }));
    expect(() => buildScheduledCodexAppAuthorityInputFingerprint("base", captured)).toThrow(
      /Stored Codex app authority is invalid/,
    );
  });

  it.each(["page deadline", "RPC timeout", "clock rewind"] as const)(
    "bounds creator capture under %s",
    async (scenario) => {
      const clock = scenario === "clock rewind";
      const budget = clock ? 5_000 : 100;
      let wallClockReads = 0;
      const monotonic = clock ? vi.spyOn(performance, "now").mockReturnValue(500) : undefined;
      const wall = clock
        ? vi.spyOn(Date, "now").mockImplementation(() => (wallClockReads++ === 0 ? 500 : -89_500))
        : undefined;
      const timeouts: number[] = [];
      const base = policyClient({
        apps:
          scenario === "page deadline" ? [{ id: "calendar", enabled: true, callable: true }] : [],
        observe: (method, _params, options) => {
          if (method === "app/installed") {
            timeouts.push(options?.timeoutMs ?? -1);
          }
        },
      });
      let page = 0;
      const request = vi.fn(
        async (method: string, params: unknown, options?: { timeoutMs?: number }) => {
          if (method === "mcpServerStatus/list" && !clock) {
            if (scenario === "RPC timeout") {
              throw Object.assign(new Error("mcpServerStatus/list timed out"), {
                code: "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED",
                reason: "timed out",
                mayHaveWritten: false,
              });
            }
            if (++page === 1) {
              return { data: [], nextCursor: "page-2" };
            }
            return await new Promise<never>(() => {});
          }
          return base(method, params, options);
        },
      );
      const started = clock ? 0 : Date.now();
      try {
        const operation = capture(request, { timeoutMs: budget });
        if (clock) {
          await expect(operation).resolves.toBeUndefined();
          expect(timeouts).toEqual([budget]);
        } else {
          await expect(operation).rejects.toThrow("No automation changes were saved");
          if (scenario === "page deadline") {
            expect(page).toBe(2);
            expect(Date.now() - started).toBeLessThan(1_000);
          }
        }
      } finally {
        monotonic?.mockRestore();
        wall?.mockRestore();
      }
    },
  );

  it.each([
    { current: "ask", captured: "allow" },
    { current: "allow", captured: "ask" },
  ] as const)(
    "keeps link approvals with the user for current $current and captured $captured policy",
    ({ current, captured }) => {
      const config = threadConfig();
      config.policyContext.apps.calendar = appPolicy("Calendar", current);
      const intersected = intersectCodexPluginThreadConfigWithScheduledAuthority(
        config,
        authority({
          apps: [capturedApp({ edit: "approve", blocked: "approve" }, true, captured)],
        }),
        {
          config: {
            apps: {
              calendar: {
                enabled: true,
                links: {
                  account: {
                    approvals_reviewer: "auto_review",
                    default_tools_approval_mode: "approve",
                  },
                },
                tools: {
                  edit: { approval_mode: "approve" },
                  blocked: { enabled: false, approval_mode: "approve" },
                },
              },
              newly_connected: { enabled: true },
            },
          },
          toolsByApp: toolsByApp("edit", "blocked"),
        },
      );

      expect(intersected.provisionalAppIds).toEqual(["calendar"]);
      expect(intersected.configPatch).toMatchObject({
        apps: {
          calendar: {
            approvals_reviewer: "user",
            links: {
              account: { approvals_reviewer: "user", default_tools_approval_mode: "auto" },
            },
            tools: {
              edit: { enabled: true, approval_mode: "prompt" },
              blocked: { enabled: false, approval_mode: "prompt" },
            },
          },
          newly_connected: { enabled: false },
          _default: { enabled: false, destructive_enabled: false, open_world_enabled: false },
        },
      });
    },
  );

  it.each<[string, Record<string, unknown>, boolean]>([
    ["tool deny", toolConfig(true, { edit: { enabled: false } }), false],
    ["default deny", toolConfig(false), false],
    ["destructive hint", { destructive_enabled: false }, false],
    ["open-world hint", { open_world_enabled: false }, false],
    ["tool over default", toolConfig(false, { edit: { enabled: true } }), true],
    [
      "tool over hints",
      { destructive_enabled: false, open_world_enabled: false, tools: { edit: { enabled: true } } },
      true,
    ],
    ["title allow", toolConfig(false, { "Edit event": { enabled: true } }), true],
    ["title deny", toolConfig(true, { "Edit event": { enabled: false } }), false],
    [
      "name over title",
      toolConfig(true, { edit: { enabled: false }, "Edit event": { enabled: true } }),
      false,
    ],
    [
      "name entry shadows title",
      toolConfig(false, { edit: { approval_mode: "prompt" }, "Edit event": { enabled: true } }),
      false,
    ],
  ])("preserves %s from current config", (_name, appConfig, enabled) => {
    expectCalendarTools(
      intersect(
        { apps: { calendar: appConfig } },
        {
          thread: threadConfig(true),
          tools: new Map([["calendar", new Map([["edit", { title: "Edit event" }]])]]),
        },
      ),
      { edit: { enabled } },
    );
  });

  it.each(["stored", "current"] as const)(
    "keeps %s app caps authoritative over explicit tool enablement",
    async (owner) => {
      const config = threadConfig();
      if (owner === "stored") {
        config.policyContext = policyContext();
      }
      const stored = authority();
      if (owner === "stored") {
        for (const app of stored.payload.apps) {
          app.allowDestructiveActions = false;
          app.allowOpenWorld = false;
        }
      }
      const currentPolicy = await readCurrentCodexScheduledAppPolicy({
        request: policyClient({
          config: {
            apps: {
              calendar: { default_tools_enabled: true, tools: { destructive: { enabled: true } } },
            },
          },
          tools: {
            newly_benign: connectorTool(false, false),
            destructive: connectorTool(true, false),
            open_world: connectorTool(false, true),
            unannotated: connectorTool(),
          },
        }),
      });

      const intersected = intersectCodexPluginThreadConfigWithScheduledAuthority(
        config,
        stored,
        currentPolicy,
      );

      expectCalendarTools(intersected, {
        newly_benign: { enabled: true },
        destructive: { enabled: false },
        open_world: { enabled: false },
        unannotated: { enabled: false },
      });
    },
  );

  it.each(scheduledAppApprovalPolicyCases)(
    "preserves approval $name during capture and continuation",
    async ({ app, expected, toolMetadata }) => {
      const request = policyClient({
        config: { apps: { _default: { default_tools_approval_mode: "prompt" }, calendar: app } },
        tools: {
          edit: { title: "Edit event", _meta: { connector_id: "calendar", ...toolMetadata } },
        },
      });
      const captured = await capture(request);
      const config = threadConfig(true);
      const currentPolicy = await readCurrentCodexScheduledAppPolicy({ request });
      const intersected = intersectCodexPluginThreadConfigWithScheduledAuthority(
        config,
        authority(),
        currentPolicy,
      );
      expectCalendarTools(intersected, { edit: { approval_mode: expected } });
      const relaxed = intersectCodexPluginThreadConfigWithScheduledAuthority(config, captured, {
        ...currentPolicy,
        config: { apps: { calendar: { default_tools_approval_mode: "approve" } } },
      });
      expectCalendarTools(relaxed, { edit: { approval_mode: expected } });
    },
  );

  it("removes tools missing from current inventory and rotates the fingerprint", () => {
    const full = intersect({}, { tools: toolsByApp("list", "edit") });
    const narrowed = intersect({}, { tools: toolsByApp("list") });

    expectCalendarTools(narrowed, { list: expect.any(Object) });
    const narrowedApps = narrowed.configPatch?.apps as
      | Record<string, { tools?: unknown }>
      | undefined;
    expect(narrowedApps?.calendar?.tools).not.toHaveProperty("edit");
    expect(narrowed.fingerprint).not.toBe(full.fingerprint);
  });

  it("fails before execution when a captured app has no current connector tools", () => {
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(threadConfig(), authority(), {
        config: {},
        toolsByApp: new Map(),
      }),
    ).toThrow("Scheduled Codex apps are unavailable under the current policy or account: calendar");
  });

  it("caps headless tools at the current app's auto approval mode", () => {
    const thread = threadConfig(true);
    thread.policyContext.apps.calendar = appPolicy("Calendar", "auto");
    expectCalendarTools(intersect({}, { thread }), {
      edit: { enabled: true, approval_mode: "auto" },
    });
  });

  it("rotates the input fingerprint when the stored cap changes", () => {
    const first = buildScheduledCodexAppAuthorityInputFingerprint("base", authority());
    const second = buildScheduledCodexAppAuthorityInputFingerprint(
      "base",
      authority({
        apps: [capturedApp({}, false, "deny")],
      }),
    );

    expect(first).not.toBe("base");
    expect(second).not.toBe(first);
    expect(buildScheduledCodexAppAuthorityInputFingerprint("base", undefined)).toBe("base");
  });

  it("fails closed for unknown or malformed Codex authority", () => {
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(threadConfig(), {
        ...authority(),
        namespace: "codex.unknown",
      }),
    ).toThrow(/Unsupported Codex scheduled authority namespace/);
    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(
        threadConfig(),
        authority({ apps: [{ id: "calendar" }] }),
      ),
    ).toThrow(/Stored Codex app authority is invalid/);
  });

  it("reports captured app ids omitted by current policy without exposing the envelope", () => {
    const config = threadConfig();
    delete config.policyContext.apps.calendar;

    expect(() =>
      intersectCodexPluginThreadConfigWithScheduledAuthority(config, authority()),
    ).toThrow(
      "Scheduled Codex apps are unavailable under the current policy or account: calendar. Restore access or reauthorize the automation from a fresh authenticated Codex owner turn.",
    );
  });

  it("gives legacy scheduled caps a bounded operator recovery instruction", () => {
    const prompt = buildLegacyScheduledCodexAppRecoveryPrompt({
      trigger: "cron",
      scheduledRuntimeAuthorityRecoveryRequired: true,
    });

    expect(prompt).toContain("recreate or reauthorize");
    expect(prompt).toContain("authenticated Codex owner turn");
    expect(prompt).not.toContain("account-1");
    expect(
      buildLegacyScheduledCodexAppRecoveryPrompt({
        trigger: "user",
        scheduledRuntimeAuthorityRecoveryRequired: true,
      }),
    ).toBeUndefined();
  });

  it.each([true, false])("checks current-policy inventory with hanging=%s", async (hanging) => {
    const base = policyClient({ tools: { list: connectorTool() } });
    const request = async (method: string, params: Record<string, unknown>) => {
      if (method === "mcpServerStatus/list") {
        if (hanging) {
          return await new Promise<never>(() => {});
        }
        expect(params).toMatchObject({ threadId: "thread-existing", detail: "toolsAndAuthOnly" });
      }
      return base(method, params);
    };
    const provider = scheduledProvider(request, hanging ? 400 : 2_000);
    const startedAt = Date.now();
    await expect(
      provider.build(hanging ? undefined : { threadId: "thread-existing" }),
    ).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      message: expect.stringContaining(
        hanging
          ? "Codex app policy verification exceeded"
          : "Scheduled Codex apps are unavailable under the current policy or account: calendar",
      ),
    });
    if (hanging) {
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    }
  });
});
