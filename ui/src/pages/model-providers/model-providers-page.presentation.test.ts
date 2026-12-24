/* @vitest-environment jsdom */

import { createRouter } from "@openclaw/uirouter";
import { describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../../../src/infra/provider-usage.types.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type {
  ModelAuthStatusProfile,
  ModelCatalogResult,
  ModelsProbeResult,
} from "../../api/types.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import * as providerData from "./data.ts";
import * as loginData from "./login-providers.ts";
import {
  appendPage,
  createApiKeyProviderData,
  createAuthStatus,
  createHarness,
  createPage,
  mountPage,
  unmountPage,
  drainPageUpdates,
  expandProvider,
  modelPicker,
  openApiKeyProvider,
  publishCatalog,
  publishRouteData,
  requestCount,
  waitForProviders,
} from "./model-providers-page.test-support.tsx";
import { page as modelsRoute, type ModelProvidersRouteData } from "./route.ts";

useMockCleanup({ clearBody: true });

it.each(["edit", "add"] as const)(
  "keeps %s credential typing independent of a 1,000-model presentation",
  async (mode) => {
    const { context, request } = createHarness("main");
    const models = Array.from({ length: 1_000 }, (_, index) => ({
      id: `synthetic-${index}`,
      name: `Synthetic ${index}`,
      provider: "openai",
      available: true,
    }));
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return { models };
      }
      if (method === "models.authStatus") {
        const auth = createApiKeyProviderData().authStatus!;
        auth.providers[0]!.profiles[0]!.source = "config";
        auth.providers[0]!.profiles[0]!.configuredForProvider = true;
        auth.providers[0]!.profiles[0]!.displayName = "Studio";
        auth.providers[0]!.profiles.push({
          profileId: "openai:backup",
          source: "config",
          type: "api_key",
          status: "static",
          displayName: "Studio",
        });
        return {
          ...auth,
          providerCapabilities: [
            ...auth.providerCapabilities!,
            { provider: "anthropic", apiKeySupported: true, quickApiKeySetup: true },
          ],
        };
      }
      if (method === "models.authSetApiKey") {
        throw new Error("Synthetic credential rejection");
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    if (mode === "edit") {
      const row = await expandProvider(page, "openai");
      row.querySelector<HTMLButtonElement>('button[aria-label="Set API key: OpenAI"]')!.click();
    } else {
      await openApiKeyProvider(page, "anthropic");
    }
    await drainPageUpdates(page);
    const form = mode === "edit" ? ".model-providers__inline-form" : "[data-models-key-dialog]";
    const input = page.querySelector<HTMLInputElement>(`${form} input`)!;
    const save = page.querySelector<HTMLButtonElement>(`${form} button.primary`)!;
    expect(input.value).toBe("");
    expect(save.disabled).toBe(true);
    const presentation = vi.spyOn(providerData, "buildModelProviderPresentation");
    const loginCatalog = vi.spyOn(loginData, "buildLoginProviders");

    for (const character of "abcdefghij") {
      input.value += character;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await page.updateComplete;
      if (mode === "edit" && input.value.length === 1) {
        expect(save.disabled).toBe(true);
        const account = page.querySelector<HTMLSelectElement>(`${form} select`)!;
        expect([...account.options].slice(1).map((option) => option.text)).toEqual([
          "Studio (key)",
          "Studio (backup)",
        ]);
        account.value = "openai:backup";
        account.dispatchEvent(new Event("change", { bubbles: true }));
        await page.updateComplete;
      }
    }
    if (mode === "edit") {
      expect(page.querySelector(form)?.textContent).toContain(
        "Replace the API key for Studio (backup)",
      );
    }
    expect(presentation).not.toHaveBeenCalled();
    expect(loginCatalog).not.toHaveBeenCalled();
    expect(input.value).toBe("abcdefghij");
    expect(save.disabled).toBe(false);
    save.click();
    await waitForSolid(() => {
      expect(request).toHaveBeenCalledWith("models.authSetApiKey", {
        agentId: "main",
        provider: mode === "edit" ? "openai" : "anthropic",
        ...(mode === "edit" ? { profileId: "openai:backup" } : {}),
        apiKey: "abcdefghij",
      });
      expect(page.renderRoot.textContent).toContain("Synthetic credential rejection");
      expect(input).toMatchObject({ value: "abcdefghij", disabled: false });
    });
  },
);

it("updates rendered facts from accepted catalog, auth, and notified mutable owners", async () => {
  const {
    context,
    request,
    runtimeConfig,
    notifyRuntimeConfig,
    settingsAgentSelection,
    notifySelection,
  } = createHarness("main");
  let notifyAgents = () => {};
  vi.spyOn(context.agents, "subscribe").mockImplementation((listener) => {
    notifyAgents = () => listener(context.agents.state);
    return () => {};
  });
  const original = request.getMockImplementation()!;
  const models = [
    { id: "first", name: "First model", provider: "openai", available: true },
    { id: "second", name: "Second model", provider: "openai", available: true },
  ];
  request.mockImplementation(async (method) => {
    if (method === "models.list") {
      return { models };
    }
    if (method === "config.get") {
      return { config: { agents: { defaults: { model: "openai/first" } } }, hash: "synthetic" };
    }
    return original(method);
  });
  const page = appendPage(context);
  await waitForProviders(page);
  await drainPageUpdates(page);
  page.querySelector<HTMLButtonElement>("[data-models-more-settings]")!.click();
  await page.updateComplete;
  const primary = modelPicker(page, "primary").querySelector(".picker-select__trigger")!;
  expect(primary.textContent).toContain("First model");

  const acceptedConfig = currentConfigObject(runtimeConfig.state)!;
  acceptedConfig.agents = { defaults: { model: "openai/second" } };
  acceptedConfig.models = { providers: { "synthetic-provider": {} } };
  notifyRuntimeConfig();
  await waitForSolid(() => {
    expect(primary.textContent).toContain("Second model");
    expect(page.querySelector('[data-provider-id="synthetic-provider"]')).not.toBeNull();
  });
  expect(currentConfigObject(runtimeConfig.state)).toBe(acceptedConfig);

  publishCatalog(context, "main", {
    models: models.map((model) => Object.assign({}, model, { name: `Published ${model.name}` })),
    defaultModels: { automaticUtilityModel: "openai/first" },
  });
  await waitForSolid(() => {
    expect(primary.textContent).toContain("Published Second model");
    expect(modelPicker(page, "utility").textContent).toContain("Auto · Published First model");
  });
  const connect = '[data-models-connect-provider="synthetic-provider"]';
  expect(page.querySelector(connect)).toBeNull();
  const data = createApiKeyProviderData();
  data.authStatus!.providers[0]!.displayName = "Published provider";
  data.authStatus!.providerCapabilities!.push({
    provider: "synthetic-provider",
    apiKeySupported: true,
    quickApiKeySetup: true,
  });
  publishRouteData(page, data);
  await waitForSolid(() =>
    expect(page.querySelector('[data-provider-id="openai"]')?.textContent).toContain(
      "Published provider",
    ),
  );

  expect(page.querySelector(connect)).not.toBeNull();

  context.agents.state.agentsList!.agents[0]!.name = "Renamed Main";
  notifyAgents();
  await waitForSolid(() => expect(page.renderRoot.textContent).toContain("Renamed Main"));
  settingsAgentSelection.state.selectedId = "writer";
  notifySelection();
  await waitForSolid(() => {
    expect(page.renderRoot.textContent).toContain("Accounts for Writer");
    expect(page.renderRoot.textContent).not.toContain("Renamed Main");
  });
});

it("filters providers while typing without rebuilding the provider presentation", async () => {
  const { context } = createHarness("main");
  const page = appendPage(context);
  await waitForProviders(page);
  publishRouteData(page, createApiKeyProviderData());
  page.routeData = { ...page.routeData!, provider: "openai" };
  await page.updateComplete;
  const search = page.querySelector<HTMLInputElement>(".model-providers__search input")!;
  const presentation = vi.spyOn(providerData, "buildModelProviderPresentation");

  for (const value of ["o", "op", "missing"]) {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await page.updateComplete;
  }

  await waitForSolid(() => expect(page.querySelectorAll("[data-provider-id]")).toHaveLength(0));
  expect(presentation).not.toHaveBeenCalled();
});

it.each(["settle", "retire"] as const)(
  "keeps credentials interactive during initial discovery and handles %s",
  async (completion) => {
    const { context, request } = createHarness("main");
    const catalog = createDeferred();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        await catalog.promise;
        return {
          models: [{ id: "known", name: "Known model", provider: "openai", available: true }],
        };
      }
      return method === "models.authStatus"
        ? createApiKeyProviderData().authStatus
        : original(method);
    });
    const router = createRouter<"model-providers", typeof context, null, ModelProvidersRouteData>({
      routes: [{ ...modelsRoute, component: () => null }],
    });
    const navigation = router.navigate("model-providers", context);
    const page = createPage(context);
    try {
      await vi.waitFor(() => expect(router.getState().matches[0]?.data).toBeDefined());
      page.routeData = { ...router.getState().matches[0]!.data!, provider: "openai" };
      mountPage(page);
      await waitForSolid(() => {
        expect(page.querySelector('[data-provider-id="openai"]')).not.toBeNull();
        expect(page.querySelector('.model-providers__catalog-progress[role="status"]')).toBeNull();
      });
      expect(page.querySelector("[data-model-readiness]")).toBeNull();
      const input = page.querySelector<HTMLInputElement>(".model-providers__search input")!;
      input.value = "openai";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await page.updateComplete;
      expect(input.value).toBe("openai");
      if (completion === "retire") {
        const controller = page.routeData!.catalog!.controller;
        unmountPage(page);
        expect(controller.signal.aborted).toBe(true);
        catalog.resolve();
        await expect(page.routeData!.catalog!.promise).resolves.toMatchObject({
          catalogRequestFailed: true,
        });
      } else {
        catalog.resolve();
        await waitForSolid(() => expect(page.view.props.configuredModels).toHaveLength(1));
        expect(page.querySelector(".model-providers__catalog-progress")).toBeNull();
        expect(input.value).toBe("openai");
      }
    } finally {
      catalog.resolve();
      await navigation;
      router.stop();
    }
  },
);

type NativeRouteCase = {
  name: string;
  header: string;
  badge?: string;
  logins?: Partial<ModelAuthStatusProfile>[];
  status?: "missing" | "expired" | "expiring" | "static";
  cli?: "expired" | "expiring";
  models?: Record<string, unknown>;
  catalog?: Partial<ModelCatalogResult>;
  usage?: Partial<ProviderUsageSnapshot> | "request failed";
  probe?: Partial<ModelsProbeResult>;
  defaults?: Record<string, unknown> | null;
};

const token = { type: "token", status: "expired" } as const;
const oauth = {
  type: "oauth",
  status: "expired",
  reasonCode: "refresh_failed",
  accountUsage: true,
} as const;
const cliList = { provider: "claude-cli", status: "ready" } as const;
const week = (usedPercent: number) => ({ windows: [{ label: "Week", usedPercent }] });
const nativeRouteCases: NativeRouteCase[] = [
  { name: "no direct login", header: "Ready" },
  {
    name: "a direct login the page cannot list",
    header: "Ready",
    catalog: { providerOutcomes: [cliList, { provider: "anthropic", status: "ready" }] },
  },
  { name: "a missing login", header: "A credential needs attention", status: "missing" },
  {
    name: "a saved API key",
    header: "Ready",
    status: "static",
    logins: [{ type: "api_key", status: "static" }],
    usage: {},
  },
  {
    name: "an expiring token",
    header: "Expiring",
    status: "expiring",
    logins: [{ type: "token", status: "expiring" }],
  },
  { name: "an expired token", header: "Ready", badge: "Expired", logins: [token] },
  {
    name: "an expired sign-in",
    header: "Ready",
    badge: "Access unconfirmed",
    logins: [oauth],
  },
  {
    name: "a sign-in that is being renewed",
    header: "Ready",
    logins: [{ type: "oauth", status: "expired", reasonCode: "expired" }],
    usage: week(10),
  },
  { name: "two expired logins", header: "Ready", badge: "Expired", logins: [token, token] },
  { name: "an expired saved CLI login", header: "Ready", badge: "Expired", cli: "expired" },
  {
    name: "an expired token and an expiring CLI login",
    header: "Expiring",
    badge: "Expired",
    logins: [token],
    cli: "expiring",
  },
  {
    name: "a model list being refreshed",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    catalog: { pendingProviders: ["anthropic"] },
  },
  {
    name: "another provider's failed model list",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    catalog: {
      refreshFailed: true,
      refreshFailures: [{ acquisition: "provider", provider: "ollama" }],
    },
  },
  {
    name: "a kept model list whose refresh failed",
    header: "Expired",
    logins: [token],
    catalog: {
      refreshFailed: true,
      refreshFailures: [{ acquisition: "provider", provider: "claude-cli" }],
    },
  },
  {
    name: "a failed refresh of unknown scope",
    header: "Expired",
    logins: [token],
    catalog: { refreshFailed: true, refreshFailures: [{ acquisition: "native" }] },
  },
  {
    name: "an unavailable model list",
    header: "Expired",
    logins: [token],
    catalog: { providerOutcomes: [{ ...cliList, status: "unavailable" }] },
  },
  {
    name: "an unconfirmed model list",
    header: "Expired",
    logins: [token],
    catalog: { providerOutcomes: [] },
  },
  {
    name: "a rejected model list",
    header: "Can’t access the provider’s model list",
    logins: [token],
    catalog: { providerOutcomes: [{ ...cliList, status: "auth-rejected" }] },
  },
  {
    name: "a model on the direct route",
    header: "Expired",
    logins: [token],
    models: { available: true, agentRuntime: { id: "openclaw" } },
  },
  {
    name: "a config that cannot be read",
    header: "Expired",
    logins: [token],
    defaults: null,
  },
  {
    name: "a subagent model on the direct route that is not in the list",
    header: "Expired",
    logins: [token],
    defaults: { subagents: { model: "anthropic/unlisted" } },
  },
  {
    name: "a heartbeat model on the direct route that is named by its alias",
    header: "Expired",
    logins: [token],
    defaults: {
      heartbeat: { model: "small" },
      models: { "anthropic/unlisted": { alias: "small" } },
    },
  },
  {
    name: "a subagent model pinned to the expired login",
    header: "Expired",
    logins: [token],
    defaults: { subagents: { model: "anthropic/native@anthropic:0" } },
  },
  {
    name: "a default model pinned to the expired login",
    header: "Expired",
    logins: [token],
    defaults: { model: { primary: "anthropic/native@anthropic:0" } },
  },
  {
    name: "a heartbeat model without a provider that is not in the list",
    header: "Expired",
    logins: [token],
    defaults: { heartbeat: { model: "unlisted" } },
  },
  {
    name: "a subagent model of another provider",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    defaults: { subagents: { model: "claude-cli/unlisted" } },
  },
  {
    name: "a subagent model that runs through the CLI",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    defaults: { subagents: { model: "anthropic/native" } },
  },
  {
    name: "an unavailable CLI model",
    header: "Expired",
    logins: [token],
    models: { available: false, agentRuntime: { id: "claude-cli" } },
  },
  {
    name: "a CLI model of unknown availability",
    header: "Expired",
    logins: [token],
    models: { agentRuntime: { id: "claude-cli" } },
  },
  ...[
    { kind: "token", login: token, badge: "Expired" },
    { kind: "sign-in", login: oauth, badge: "Access unconfirmed" },
  ].flatMap(({ kind, login, badge }): NativeRouteCase[] => [
    {
      name: `an expired ${kind} and little CLI usage left`,
      header: "Week 5% left",
      badge,
      logins: [login],
      usage: { ...week(95), usageSource: "provider" },
    },
    {
      name: `an expired ${kind} and a failed CLI usage check`,
      header: "Couldn’t check usage",
      badge,
      logins: [login],
      usage: { error: "HTTP 503" },
    },
    {
      name: `an old reading of the expired ${kind}`,
      header: "Ready",
      badge,
      logins: [login],
      usage: { ...week(95), usageSource: "profile" },
    },
  ]),
  {
    name: "a failed usage request",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    usage: "request failed",
  },
  {
    name: "a failed direct check",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    probe: { status: "auth" },
  },
  {
    name: "a partly failed direct check",
    header: "Ready",
    badge: "Expired",
    logins: [token],
    probe: { status: "ok" },
  },
];

function createNativeRoutePage(state: NativeRouteCase, scope = "operator.admin") {
  const { context, request, snapshot, setUsageStatus, failUsageStatus } = createHarness("main");
  snapshot.hello!.auth = { role: "operator", scopes: [scope] };
  const status = state.status ?? (state.logins ? "expired" : undefined);
  const usage = state.usage ?? { error: "sign-in expired", usageSource: "profile" };
  if (usage === "request failed") {
    failUsageStatus();
  } else if (state.logins || state.usage) {
    setUsageStatus({
      updatedAt: 1,
      providers: [{ provider: "anthropic", displayName: "Anthropic", windows: [], ...usage }],
    });
  }
  const model = { provider: "anthropic", name: "Model" };
  const catalog = {
    models: [
      { ...model, id: "native", available: true, agentRuntime: { id: "claude-cli" } },
      ...(state.models ? [{ ...model, id: "second", ...state.models }] : []),
    ],
    providerOutcomes: [cliList],
    ...state.catalog,
  };
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method) => {
    switch (method) {
      case "models.list":
        return catalog;
      case "models.authStatus":
        return createAuthStatus([
          ...(status
            ? [
                {
                  provider: "anthropic",
                  status,
                  profiles: (state.logins ?? []).map((login, index) =>
                    Object.assign({ profileId: `anthropic:${index}` }, token, login, {
                      accountUsage: scope === "operator.admin" ? login.accountUsage : undefined,
                    }),
                  ),
                },
              ]
            : []),
          {
            provider: "claude-cli",
            status: state.cli ?? "ok",
            profiles: state.cli
              ? [{ profileId: "claude-cli:saved", type: "token", status: state.cli }]
              : [],
          },
        ]);
      case "models.probe":
        return {
          provider: "anthropic",
          results: [{ label: "Saved login", status: "auth" }],
          ...state.probe,
        };
      case "usage.account":
        throw new Error("Account usage unavailable");
      case "config.get":
        if (state.defaults === null) {
          throw new Error("Config unavailable");
        }
        return { config: { agents: { defaults: state.defaults ?? {} } }, hash: "h", valid: true };
      default:
        return original(method);
    }
  });
  const page = appendPage(context);
  const row = () => page.querySelector<HTMLElement>('[data-provider-id="anthropic"]');
  const text = (selector: string) =>
    [...(row()?.querySelectorAll(selector) ?? [])]
      .map((node) => node.textContent?.trim())
      .join(",");
  return { page, request, catalog, row, header: () => text(".provider-row__status"), text };
}

describe.each(["operator.admin", "operator.read"])("native route status for %s", (scope) => {
  const reader = scope === "operator.read";
  it.each(nativeRouteCases.filter(({ probe }) => !reader || !probe))(
    "shows $header with $name",
    async (state) => {
      const { page, header, row, text } = createNativeRoutePage(state, scope);
      await waitForProviders(page);
      await waitForSolid(() => expect(header()).toBe(state.header));
      const summary = row()!.querySelector(".provider-row__summary")!;
      const opens = Boolean(state.badge) || !["Ready", "Expiring"].includes(state.header);
      expect(summary.getAttribute("aria-expanded")).toBe(String(opens));
      await expandProvider(page, "anthropic");
      if (state.probe) {
        row()!.querySelector<HTMLButtonElement>('button[aria-label^="Test access"]')!.click();
        await waitForSolid(() =>
          expect(text(".model-providers__probe")).toContain("Authentication not verified"),
        );
      }
      expect(header()).toBe(state.header);
      if (reader) {
        const warning = text(".model-providers__credentials .settings-status");
        expect(warning).toBe(state.badge ? "Expired" : "");
        expect(row()!.textContent).not.toContain("anthropic:0");
      } else if (state.badge) {
        expect(text(".model-providers__profile-status")).toContain(state.badge);
      }
      const nothingToTest = !state.logins && !state.cli && !state.catalog;
      expect(text(".provider-row__footer").includes("Test access")).toBe(!nothingToTest);
    },
  );
});

it.each(["refresh", "retry"] as const)(
  "shows an expired login again after a failed %s until a model list arrives",
  async (action) => {
    const { page, request, catalog, header } = createNativeRoutePage({
      name: "an expired token",
      header: "Ready",
      logins: [token],
    });
    await waitForProviders(page);
    await waitForSolid(() => expect(header()).toBe("Ready"));
    const answer = request.getMockImplementation()!;
    let list = createDeferred<unknown>();
    request.mockImplementation(async (method) =>
      method === "models.list" ? await list.promise : await answer(method),
    );
    const start = () =>
      action === "refresh" ? page.view.props.onRefresh() : page.view.props.onCatalogRetry();
    const reads = () => requestCount(request, "models.list");
    let before = reads();
    start();
    await waitForSolid(() => expect(reads()).toBeGreaterThan(before));
    await drainPageUpdates(page);
    expect(header()).toBe("Ready");
    list.reject(new Error("Synthetic outage"));
    await waitForSolid(() => expect(header()).toBe("Expired"));

    list = createDeferred<unknown>();
    before = reads();
    start();
    await waitForSolid(() => expect(reads()).toBeGreaterThan(before));
    await drainPageUpdates(page);
    expect(header()).toBe("Expired");
    list.resolve(catalog);
    await waitForSolid(() => expect(header()).toBe("Ready"));
  },
);
