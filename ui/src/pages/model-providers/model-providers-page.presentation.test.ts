/* @vitest-environment jsdom */

import { createRouter } from "@openclaw/uirouter";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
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

it.each([
  { name: "no direct login", expected: "Ready" },
  { name: "a direct login the page cannot list", expected: "Ready", unlisted: true },
  { name: "a missing direct login", expected: "A credential needs attention", auth: "missing" },
  { name: "an expired direct login", expected: "Ready", auth: "expired" },
  { name: "a refreshing model list", expected: "Ready", auth: "expired", pending: true },
  { name: "an expiring CLI login", expected: "Expiring", auth: "expired", cli: "expiring" },
  { name: "a model on the direct route", expected: "Expired", auth: "expired", direct: true },
  { name: "a failed model list", expected: "Expired", auth: "expired", catalog: "unavailable" },
  { name: "an unconfirmed model list", expected: "Expired", auth: "expired", catalog: null },
] as const)("shows $expected on a native route with $name", async (state) => {
  const { expected, auth, cli = "ok", catalog = "ready", direct, pending, unlisted } = state;
  const { context, request, setUsageStatus } = createHarness("main");
  if (auth === "expired") {
    setUsageStatus({
      updatedAt: 1,
      providers: [
        { provider: "anthropic", displayName: "Anthropic", windows: [], error: "expired" },
      ],
    });
  }
  const login = (provider: string, status: "ok" | "missing" | "expired" | "expiring") => ({
    provider,
    status,
    profiles:
      status === "expired" || status === "expiring"
        ? [{ profileId: `${provider}:saved`, type: "token" as const, status }]
        : [],
  });
  const original = request.getMockImplementation()!;
  const model = { provider: "anthropic", name: "Model" };
  request.mockImplementation(async (method) => {
    if (method === "models.list") {
      return {
        models: [
          { ...model, id: "native", available: true, agentRuntime: { id: "claude-cli" } },
          ...(direct
            ? [{ ...model, id: "direct", available: true, agentRuntime: { id: "openclaw" } }]
            : []),
        ],
        providerOutcomes: [
          ...(catalog ? [{ provider: "claude-cli", status: catalog }] : []),
          ...(unlisted ? [{ provider: "anthropic", status: "ready" }] : []),
        ],
        ...(pending ? { pendingProviders: ["anthropic"] } : {}),
      };
    }
    if (method === "models.authStatus") {
      return createAuthStatus([
        ...(auth ? [login("anthropic", auth)] : []),
        login("claude-cli", cli),
      ]);
    }
    return original(method);
  });
  const page = appendPage(context);
  await waitForProviders(page);
  const row = await expandProvider(page, "anthropic");
  expect(row.querySelector(".provider-row__status")?.textContent?.trim()).toBe(expected);
  expect(row.querySelector(".provider-row__footer")?.textContent?.includes("Test access")).toBe(
    auth === "expired" || unlisted === true,
  );
  if (auth === "expired" && expected !== "Expired") {
    expect(row.querySelector(".model-providers__profile-status")?.textContent).toContain("Expired");
  }
});
