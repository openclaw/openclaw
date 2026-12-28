/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { ModelsProbeResult } from "../../api/types.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { SelectPicker } from "../../components/select-picker.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import "../../lib/toast-host.tsx";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { getRenderedModalDialog } from "../../test-helpers/modal-dialog.ts";
import { capability, loginOption, profile } from "../../test-helpers/model-providers.ts";
import { choosePickerValue, openPicker, updatePickers } from "../../test-helpers/select-picker.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { EMPTY_MODEL_PROVIDERS_DATA } from "./load.ts";
import {
  appendPage,
  createPage,
  mountPage,
  unmountPage,
  createApiKeyProviderData,
  createAuthStatus,
  createEmptyModelProvidersRouteData,
  createHarness,
  drainPageUpdates,
  waitForProviders,
  publishRouteData,
  requestCount,
  saveKey,
  openApiKeyProvider,
  expandProvider,
} from "./model-providers-page.test-support.tsx";

function createPendingConfigHarness() {
  const harness = createHarness("main");
  const config = deferred<unknown>();
  const original = harness.request.getMockImplementation()!;
  harness.request.mockImplementation((method) =>
    method === "config.get" ? config.promise : original(method),
  );
  return { ...harness, config };
}

function createProviderAddHarness() {
  const harness = createHarness("main");
  const original = harness.request.getMockImplementation()!;
  harness.request.mockImplementation(async (method) => {
    if (method === "config.get") {
      return { config: { agents: { defaults: { model: "openai/existing" } } }, hash: "existing" };
    }
    if (method === "models.authSetApiKey") {
      return { provider: "anthropic", profileId: "anthropic:manual" };
    }
    return original(method);
  });
  return harness;
}

useMockCleanup({ clearBody: true, realTimers: true });

describe("ModelProvidersPage agent scope", () => {
  it("recovers a failed preload provider usage result on the next page activation", async () => {
    const { context, request, snapshot, config } = createPendingConfigHarness();
    const loading = context.runtimeConfig.ensureLoaded();
    await waitForSolid(() => expect(context.runtimeConfig.state.configLoading).toBe(true));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const page = createPage(context);
    page.routeData = {
      gateway: context.gateway,
      gatewaySnapshot: snapshot,
      selectionIntentRevision: context.settingsAgentSelection.intentRevision,
      data: {
        ...EMPTY_MODEL_PROVIDERS_DATA,
        providerUsage: null,
        providerUsageFailed: true,
        updatedAt: Date.now(),
      },
      client: snapshot.client,
      agentId: "main",
    };

    mountPage(page);
    await waitForSolid(() => expect(page.view.props.providerUsageFailed).toBe(true));
    expect(page.renderRoot.textContent).toContain(
      "Couldn’t load provider usage. Refresh to try again.",
    );
    expect(page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled).toBe(
      false,
    );
    const previousCalls = requestCount(request, "usage.status");

    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() => {
      expect(requestCount(request, "usage.status")).toBe(previousCalls + 1);
    });
    await waitForSolid(() => expect(page.view.props.providerUsageFailed).toBe(false));
    expect(context.runtimeConfig.state.configLoading).toBe(true);
    config.resolve({ config: {}, hash: "empty", valid: true });
    await loading;
  });

  it("defers failed provider usage recovery while hidden until page activation", async () => {
    const { context, request, snapshot, gatewaySource: source } = createHarness("main");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const originalRequest = request.getMockImplementation()!;
    let providerUnavailable = true;
    request.mockImplementation(async (method: string) => {
      if (method === "usage.status" && providerUnavailable) {
        throw new Error("provider usage unreachable");
      }
      return originalRequest(method);
    });
    const page = appendPage(context);
    await waitForSolid(() => expect(page.view.props.providerUsageFailed).toBe(true));
    providerUnavailable = false;

    source.publish({ ...snapshot, phase: "reconnecting" });
    source.publish({ ...snapshot, phase: "connected" });
    expect(requestCount(request, "usage.status")).toBe(1);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));

    await vi.waitFor(() => expect(requestCount(request, "usage.status")).toBe(2));
    await waitForSolid(() => expect(page.view.props.providerUsageFailed).toBe(false));
  });

  it.each([
    { saved: "minimax", selected: "minimax-cn", grouped: false },
    { saved: "opencode", selected: "opencode-go", grouped: true },
  ])(
    "connects only $selected when $saved is already saved",
    async ({ saved, selected, grouped }) => {
      const { context, request } = createHarness("main");
      const status = createAuthStatus([
        {
          provider: saved,
          displayName: saved,
          profiles: [profile(saved + ":saved")],
        },
      ]);
      status.providerCapabilities = [saved, selected].map((id) =>
        capability(id, {
          apiKeySupported: true,
          quickApiKeySetup: true,
          groupId: grouped ? saved : id,
        }),
      );
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method) =>
        method === "models.authStatus" ? status : original(method),
      );
      const page = appendPage(context);
      await waitForProviders(page);
      const action = (id: string) =>
        page.querySelector<HTMLButtonElement>('[data-models-catalog-provider="' + id + '"] button');
      await waitForSolid(() => expect(action(saved)?.textContent?.trim()).toBe("Manage"));
      expect(action(selected)?.textContent?.trim()).toBe("Connect");
      action(selected)!.click();
      await waitForSolid(() => expect(page.view.props.addProviderId).toBe(selected));
      expect(requestCount(request, "models.authSetApiKey")).toBe(0);
    },
  );

  it("opens the shared card without replacing a catalog-only regional filter", async () => {
    const { context, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.list"
        ? { models: [{ provider: "minimax-cn", id: "cedar", name: "Cedar", available: true }] }
        : original(method),
    );
    const page = appendPage(context);
    page.routeData = { ...createEmptyModelProvidersRouteData(context), provider: "minimax-cn" };
    await waitForProviders(page);
    await waitForSolid(() => {
      const search = page.querySelector<HTMLInputElement>(".model-providers__search input");
      expect(search?.value).toBe("minimax-cn");
      const row = page.querySelector('[data-provider-id="minimax"] .provider-row__summary');
      expect(row?.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("opens a requested connection after an empty preload stops pending", async () => {
    const { context } = createHarness("main");
    const page = createPage(context);
    page.routeData = { ...createEmptyModelProvidersRouteData(context), connect: true };
    page.loaderPending = true;
    mountPage(page);
    await page.updateComplete;
    expect(page.querySelector("[data-models-login-discover]")).toBeNull();

    page.loaderPending = false;

    await waitForSolid(() =>
      expect(page.querySelector("[data-models-login-discover]")).not.toBeNull(),
    );
    expect(page.renderRoot.textContent).toContain("Update the Gateway to set up models.");
    expect(page.querySelector("openclaw-model-setup-page")).toBeNull();
  });

  it("keeps a signed-in provider and catalog Retry visible before config arrives", async () => {
    const { context, config } = createPendingConfigHarness();
    const loading = context.runtimeConfig.ensureLoaded();
    await waitForSolid(() => expect(context.runtimeConfig.state.configLoading).toBe(true));
    const page = createPage(context);
    const failure = "Provider catalog unavailable";
    publishRouteData(page, {
      ...EMPTY_MODEL_PROVIDERS_DATA,
      authStatus: createAuthStatus(),
      catalogRequestFailed: true,
      catalogError: failure,
      updatedAt: 1,
    });
    mountPage(page);
    const alert = () => page.querySelector('.model-providers__catalog-progress[role="alert"]');
    await waitForSolid(() => expect(alert()?.textContent).toContain(failure));
    expect(context.runtimeConfig.state.configLoading).toBe(true);
    expect(page.querySelector('[data-provider-id="openai"]')).not.toBeNull();
    expect(alert()?.querySelector("button")?.disabled).toBe(false);
    config.resolve({ config: {}, hash: "empty", valid: true });
    await loading;
  });

  it("keeps provider search usable while saved settings load after auth", async () => {
    const { context, config, request } = createPendingConfigHarness();
    const page = appendPage(context);
    const search = () => page.querySelector<HTMLInputElement>("[data-models-catalog-search]");
    const connect = () =>
      page.querySelector<HTMLButtonElement>('[data-models-catalog-provider="anthropic"] button');
    await waitForSolid(() => expect(search()).not.toBeNull());
    expect(context.runtimeConfig.state.configLoading).toBe(true);
    const input = search()!;
    input.focus();
    input.value = "anth";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() => expect(connect()?.disabled).toBe(true));
    connect()!.click();
    expect(requestCount(request, "config.patch")).toBe(0);
    expect(requestCount(request, "models.authSetApiKey")).toBe(0);

    config.resolve({
      config: {
        agents: { defaults: { model: "lmstudio/cedar" } },
        models: { providers: { lmstudio: { baseUrl: "https://example.test/v1" } } },
      },
      hash: "saved",
      valid: true,
    });
    await waitForProviders(page);
    await waitForSolid(() => expect(connect()?.disabled).toBe(false));
    expect(search()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("anth");
    for (const selector of ['[data-provider-id="lmstudio"]', "#settings-model-behavior"]) {
      const section = page.querySelector(selector);
      expect(section).not.toBeNull();
      expect(
        input.compareDocumentPosition(section!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("places saved providers before an empty catalog when config arrives after auth", async () => {
    const { context, config, request } = createPendingConfigHarness();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.authStatus" ? createAuthStatus([]) : original(method),
    );
    const page = appendPage(context);
    await waitForSolid(() => expect(page.view.props.authStatus).not.toBeNull());
    expect(page.querySelector(".model-providers__loading")).not.toBeNull();
    expect(page.querySelector("[data-models-catalog-search]")).toBeNull();

    config.resolve({
      config: {
        models: {
          providers: {
            lmstudio: { baseUrl: "https://example.test/v1", api: "openai-completions" },
          },
        },
      },
      hash: "saved",
      valid: true,
    });
    await waitForProviders(page);
    const row = page.querySelector('[data-provider-id="lmstudio"]');
    const search = page.querySelector("[data-models-catalog-search]");
    expect(row).not.toBeNull();
    expect(search).not.toBeNull();
    expect(row!.compareDocumentPosition(search!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("does not readopt an old route snapshot when only loader pending changes", async () => {
    const { context, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const data = page.view.props.authStatus;
    const reads = request.mock.calls.length;
    const row = page.querySelector("[data-provider-id]");

    page.loaderPending = true;
    await page.updateComplete;
    expect(page.view.props.authStatus).toBe(data);
    expect(page.querySelector(".model-providers__loading")).toBeNull();
    expect(page.querySelector("[data-provider-id]")).toBe(row);

    page.loaderPending = false;
    await page.updateComplete;
    expect(page.view.props.authStatus).toBe(data);
    expect(request.mock.calls).toHaveLength(reads);
  });

  it("keeps direct data visible while a same-client reconnect replaces it", async () => {
    const {
      context,
      deferNextAuthStatus,
      request,
      snapshot,
      gatewaySource: source,
    } = createHarness("main");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const page = appendPage(context);
    await waitForProviders(page);
    await vi.waitFor(() => expect(requestCount(request, "usage.status")).toBe(1));
    await drainPageUpdates(page);
    const previousData = page.view.props.authStatus;
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method: string) => {
      if (method === "config.get") {
        return {
          config: { agents: { defaults: { model: "openai/replacement-model" } } },
          hash: "replacement-hash",
        };
      }
      return originalRequest(method);
    });
    await openApiKeyProvider(page, "anthropic");
    page.view.props.onAddProviderKeyChange("synthetic-added-key");
    page.view.props.onOpenKeyEditor("openai");
    page.view.props.onKeyDraftChange("synthetic-unsaved-key");
    await page.updateComplete;
    const search = page.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
    search.value = "Draft provider search";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const release = deferNextAuthStatus();
    source.publish({ ...snapshot, phase: "reconnecting" });
    page.view.props.onPrimaryChange("openai/draft-model");
    await page.updateComplete;
    expect(page.view.props.authStatus).toBe(previousData);
    expect(page.querySelector(".model-providers__defaults")).not.toBeNull();
    expect(page.view.props.keyDraft).toBe("synthetic-unsaved-key");
    expect(page.view.props.addProviderKey).toBe("synthetic-added-key");
    expect(page.view.props.defaultModels.primary).toBe("openai/draft-model");
    expect(page.querySelector<HTMLInputElement>("[data-models-catalog-search]")?.value).toBe(
      "Draft provider search",
    );
    search.value = "anthropic";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await page.updateComplete;
    const provider = page.querySelector<HTMLButtonElement>(
      '[data-models-catalog-provider="anthropic"] button',
    )!;
    expect(provider.disabled).toBe(true);
    const reads = request.mock.calls.length;
    provider.click();
    await page.updateComplete;
    expect(request.mock.calls).toHaveLength(reads);
    source.publish({ ...snapshot, phase: "connected" });
    await vi.waitFor(() => expect(requestCount(request, "models.authStatus")).toBe(2));
    expect(page.view.props.authStatus).toBe(previousData);

    release();
    await waitForSolid(() => expect(page.view.props.authStatus).not.toBe(previousData));
    expect(page.view.props.keyEditorProvider).toBe("openai");
    expect(page.view.props.addProviderOpen).toBe(true);
    expect(page.view.props.defaultModels.primary).toBe("openai/draft-model");
    expect(page.querySelector<HTMLInputElement>("[data-models-catalog-search]")?.value).toBe(
      "anthropic",
    );
    await waitForSolid(() =>
      expect(currentConfigObject(page.context.runtimeConfig.state)).toEqual({
        agents: { defaults: { model: "openai/replacement-model" } },
      }),
    );
    source.publish({ ...snapshot, phase: "reconnecting" });
    await page.updateComplete;
    expect(currentConfigObject(context.runtimeConfig.state)).toBeNull();
    expect(context.runtimeConfig.state.configForm).toMatchObject({
      agents: { defaults: { model: "openai/replacement-model" } },
    });
    expect(page.view.props.defaultModels.primary).toBe("openai/draft-model");
    source.publish({ ...snapshot, client: createTestGatewayClient(request) });
    await page.updateComplete;
    expect(page.view.props.keyEditorProvider).toBeNull();
    expect(page.view.props.keyDraft).toBe("");
    expect(page.view.props.addProviderOpen).toBe(false);
    expect(page.view.props.addProviderKey).toBe("");
    expect(page.view.props.defaultModels.primary).not.toBe("openai/draft-model");
    expect(page.view.props.profileOrders).toEqual({});
    expect(page.querySelector("[data-models-login-search]")).toBeNull();
  });

  it.each(["rejected", "not dispatched", "offline"] as const)(
    "preserves unsent defaults and restores saved defaults after rejection: %s",
    async (outcome) => {
      const { context, runtimeConfig, publishPhase } = createHarness("main");
      const page = appendPage(context);
      await waitForProviders(page);
      const savedPrimary = page.view.props.defaultModels.primary;
      if (outcome === "rejected") {
        runtimeConfig.patch.mockRejectedValueOnce(new Error("Synthetic save failure"));
      } else if (outcome === "not dispatched") {
        runtimeConfig.patch.mockResolvedValueOnce(false);
      } else {
        publishPhase("offline");
      }
      page.view.props.onPrimaryChange("openai/draft-model");
      await drainPageUpdates(page);
      expect(page.view.props.defaultModels.primary).toBe(
        outcome === "rejected" ? savedPrimary : "openai/draft-model",
      );
      if (outcome === "offline") {
        expect(runtimeConfig.patch).not.toHaveBeenCalled();
      } else {
        page.view.props.onPrimaryChange("openai/draft-model");
        await drainPageUpdates(page);
        expect(page.view.props.defaultModels.primary).not.toBe("openai/draft-model");
      }
    },
  );

  it.each([
    {
      access: "read-only",
      hello: { auth: { role: "operator", scopes: ["operator.read"] } },
    },
    { access: "missing-auth", hello: null },
    { access: "missing-scopes", hello: { auth: { role: "operator" } } },
  ])("keeps saved account identities out of the $access page", async ({ hello }) => {
    const { context, request, snapshot } = createHarness("main");
    snapshot.hello = hello as typeof snapshot.hello;
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method: string) => {
      if (method === "models.authStatus") {
        return {
          ...createAuthStatus([
            {
              profiles: [{ profileId: "openai:owner@example.com", type: "oauth", status: "ok" }],
            },
          ]),
          providerCapabilities: [],
        };
      }
      return originalRequest(method);
    });

    const page = appendPage(context);
    await waitForSolid(() => expect(page.view.props.authStatus?.providers).toHaveLength(1));
    await expandProvider(page, "openai");

    expect(page.querySelector(".model-providers__profiles")).toBeNull();
    expect(page.renderRoot.textContent).not.toContain("owner@example.com");
    expect(page.querySelector(".model-providers__credentials")?.textContent).toContain(
      "Signed-in accounts: 1",
    );
  });

  it.each([
    { access: "admin", granted: ["operator.admin"], revoked: ["operator.read"] },
    { access: "read", granted: ["operator.read"], revoked: [] },
  ])(
    "retires pending provider data when $access access is revoked on the same client",
    async ({ granted, revoked }) => {
      const { context, request, snapshot, gatewaySource } = createHarness("main");
      const grantedSnapshot: typeof snapshot = {
        ...snapshot,
        hello: { ...snapshot.hello!, auth: { role: "operator", scopes: granted } },
      };
      gatewaySource.publish(grantedSnapshot);
      const page = appendPage(context);
      await waitForProviders(page);
      const pending = deferred<ReturnType<typeof createAuthStatus>>();
      const originalRequest = request.getMockImplementation()!;
      request.mockImplementation(async (method: string) =>
        method === "models.authStatus" ? pending.promise : originalRequest(method),
      );
      page.view.props.onOpenKeyEditor("openai");
      page.view.props.onKeyDraftChange("synthetic-unsaved-key");
      page.view.props.onRefresh();
      await waitForSolid(() => expect(requestCount(request, "models.authStatus")).toBe(2));

      gatewaySource.publish({
        ...grantedSnapshot,
        hello: {
          ...grantedSnapshot.hello!,
          auth: { role: "operator", scopes: revoked },
        },
      });
      await page.updateComplete;
      expect(page.view.props.authStatus).toBeNull();
      expect(page.view.props.keyEditorProvider).toBeNull();
      expect(page.view.props.keyDraft).toBe("");

      pending.resolve(
        createAuthStatus([
          {
            profiles: [{ profileId: "openai:retired@example.test", type: "oauth", status: "ok" }],
          },
        ]),
      );
      await drainPageUpdates(page);
      expect(page.view.props.authStatus).toBeNull();
      expect(page.renderRoot.textContent).not.toContain("retired@example.test");

      request.mockImplementation(originalRequest);
      gatewaySource.publish(grantedSnapshot);
      page.view.props.onRefresh();
      await waitForProviders(page);
      expect(page.view.props.authStatus?.providers).toEqual([]);
    },
  );

  it.each([
    { selection: "xai/grok", expected: ["xai/grok", "google/gemini-pro", "openai/gpt-5-mini"] },
    { selection: "", expected: [] },
  ])(
    "discloses the fallback chain before selecting '$selection'",
    async ({ selection, expected }) => {
      const { context, request, runtimeConfig } = createHarness("main");
      const model = {
        primary: "openai/gpt-5",
        fallbacks: ["anthropic/claude-sonnet", "google/gemini-pro", "openai/gpt-5-mini"],
      };
      const catalog = {
        models: [
          { id: "gpt-5", name: "GPT-5", provider: "openai", available: true },
          {
            id: "claude-sonnet",
            name: "Claude Sonnet",
            provider: "anthropic",
            available: true,
          },
          { id: "gemini-pro", name: "Gemini Pro", provider: "google", available: true },
          { id: "grok", name: "Grok", provider: "xai", available: true },
          { id: "gpt-5-mini", name: "GPT-5 mini", provider: "openai", available: true },
        ],
      };
      const originalRequest = request.getMockImplementation()!;
      request.mockImplementation(async (method: string) => {
        if (method === "config.get") {
          return {
            config: {
              agents: { defaults: { model, thinkingDefault: "low", fastModeDefault: "auto" } },
            },
            hash: "model-defaults",
          };
        }
        return method === "models.list" ? catalog : originalRequest(method);
      });
      const page = appendPage(context);
      await waitForProviders(page);
      const moreSettings = page.querySelector<HTMLButtonElement>("[data-models-more-settings]")!;
      if (moreSettings.getAttribute("aria-expanded") !== "true") {
        moreSettings.click();
        await page.updateComplete;
      }
      runtimeConfig.patch.mockClear();

      await updatePickers(page.renderRoot);
      const fallback = [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find(
        (select) =>
          select.querySelector('[role="listbox"]')?.getAttribute("aria-label") === "Fallback model",
      );
      expect(fallback).toBeDefined();
      expect(page.querySelector(".model-providers__defaults")?.textContent).toContain(
        "2 more fallbacks after this one",
      );
      await openPicker(fallback!);
      expect(fallback?.textContent).toContain("No fallback model (remove all 3)");
      await choosePickerValue(fallback!, selection);

      await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
      expect(runtimeConfig.patch).toHaveBeenCalledWith({
        raw: {
          agents: {
            defaults: {
              model:
                expected.length > 0
                  ? { primary: "openai/gpt-5", fallbacks: expected }
                  : "openai/gpt-5",
              utilityModel: null,
              thinkingDefault: "low",
              fastModeDefault: "auto",
            },
          },
        },
        note: "Update defaults from the OpenClaw app",
        replacePaths: ["agents.defaults.model.fallbacks", "agents.defaults.utilityModel.fallbacks"],
      });
    },
  );

  it("autosaves removal of inherited behavior overrides", async () => {
    const { context, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);

    const groups = page.querySelectorAll(
      '#settings-model-behavior .settings-segmented[role="radiogroup"]',
    );
    expect(groups).toHaveLength(2);
    groups[0]!.querySelector<HTMLInputElement>('.settings-segmented__input[value=""]')!.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
    expect(runtimeConfig.patch).toHaveBeenCalledWith({
      raw: {
        agents: {
          defaults: {
            fastModeDefault: "auto",
            thinkingDefault: null,
            utilityModel: null,
          },
        },
      },
      note: "Update defaults from the OpenClaw app",
      replacePaths: ["agents.defaults.model.fallbacks", "agents.defaults.utilityModel.fallbacks"],
    });
  });

  it("keeps invalid explicit thinking and fast values resettable", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "config.get"
        ? {
            config: { agents: { defaults: { thinkingDefault: 42, fastModeDefault: "bogus" } } },
            hash: "invalid-defaults",
          }
        : originalRequest(method),
    );
    const page = appendPage(context);
    await waitForProviders(page);

    const behavior = page.querySelector("#settings-model-behavior")!;
    const groups = behavior.querySelectorAll('.settings-segmented[role="radiogroup"]');
    expect(
      [...groups].map(
        (group) =>
          group.querySelector<HTMLInputElement>(".settings-segmented__input:checked")?.value,
      ),
    ).toEqual(["", ""]);
    const defaults = behavior.querySelectorAll<HTMLInputElement>(
      '.settings-segmented__input[value=""]',
    );
    expect(defaults).toHaveLength(2);
    defaults[0]?.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
  });

  it.each([
    ["billing", "Check the provider’s billing or quota"],
    ["auth", "OpenClaw couldn’t verify access with this key. Check the key and its permissions."],
  ] as const)("keeps saved-key feedback specific to %s", async (status, feedback) => {
    const { context, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method, params?: { profileId?: string }) => {
      if (method === "models.authStatus") {
        return createApiKeyProviderData().authStatus;
      }
      if (method === "models.authSetApiKey") {
        return { provider: "openai", profileId: "openai:key" };
      }
      if (method === "models.probe" && params?.profileId === "openai:key") {
        return { provider: "openai", status, error: "Provider diagnostic.", results: [] };
      }
      return originalRequest(method);
    });
    await saveKey(page, "synthetic-replacement");
    await waitForSolid(() => expect(page.view.props.messages.openai?.kind).toBe("error"));
    const message = page.view.props.messages.openai?.text;
    expect(message).toContain(feedback);
    expect(page.view.props.probeResults.openai?.status).toBe(status);
    if (status === "billing") {
      expect(message).toContain("API key saved");
      expect(message).toContain("Provider diagnostic.");
      expect(message).not.toContain("Check the key and its permissions.");
    } else {
      const row = await expandProvider(page, "openai");
      expect(
        row.querySelector(".model-providers__inline-form")?.nextElementSibling?.textContent,
      ).toBe(feedback);
      expect(row.textContent).not.toMatch(/Authentication failed|Provider diagnostic/u);
      expect(row.querySelector(".model-providers__probe")).toBeNull();
    }
  });

  it.each([
    ["skipped", "Not checked"],
    ["format", "Model, request, or response issue"],
    ["unknown", "Access check failed"],
  ] as const)("shows the %s result after saving a key", async (status, label) => {
    const { context, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method, params?: { profileId?: string }) => {
      if (method === "models.authStatus") {
        return createApiKeyProviderData().authStatus;
      }
      if (method === "models.authSetApiKey") {
        return { provider: "openai", profileId: "openai:key" };
      }
      if (method === "models.probe" && params?.profileId === "openai:key") {
        return { provider: "openai", status, results: [{ label: "Saved profile", status }] };
      }
      return originalRequest(method);
    });
    await saveKey(page, "synthetic-replacement");
    const kind = status === "skipped" ? "success" : "warning";
    await waitForSolid(() => expect(page.view.props.messages.openai?.kind).toBe(kind));

    const row = await expandProvider(page, "openai");
    if (status === "skipped") {
      expect(row.textContent?.match(/Not checked/g)).toHaveLength(1);
    } else {
      expect(row.querySelector(".provider-row__status")?.textContent?.trim()).toBe(label);
      expect(row.querySelector(".model-providers__probe-summary")?.textContent).toBe(label);
    }
    expect(row.querySelector(".model-providers__probe-target span:nth-child(2)")?.textContent).toBe(
      label,
    );
    expect(row.textContent).toContain(
      status === "skipped"
        ? "API key saved."
        : "API key saved, but the check didn’t finish. " + label,
    );
  });

  it.each([
    ["saved", "openai:plan", false],
    ["inherited", "openai:plan", false],
    ["config", "openai:plan", true],
    ["saved", "openai:key", true],
    ["saved", undefined, true],
  ] as const)(
    "uses fresh status after saving a key (source %s, effective account %s)",
    async (source, effectiveId, tested) => {
      const { context, request } = createHarness("main");
      const page = appendPage(context);
      await waitForProviders(page);
      const original = request.getMockImplementation()!;
      const profileId = "openai:key";
      request.mockImplementation(async (method) => {
        if (method === "models.authSetApiKey") {
          return { provider: "openai", profileId };
        }
        if (method === "models.authStatus") {
          return createAuthStatus([
            {
              profiles: [
                { profileId: "openai:plan", type: "oauth", status: "ok" },
                { profileId, type: "api_key", status: "static", displayName: "Work key", source },
              ],
              profileOrder: ["openai:plan"],
              effectiveProfileOrder: effectiveId ? [effectiveId] : undefined,
            },
          ]);
        }
        return original(method);
      });
      await saveKey(page, "synthetic-replacement");
      await waitForSolid(() => expect(page.view.props.messages.openai).toBeDefined());
      const row = await expandProvider(page, "openai");
      await waitForSolid(() =>
        expect(row.querySelector(tested ? ".callout.success" : ".callout.info")?.textContent).toBe(
          tested
            ? "API key saved and verified."
            : "Work key is saved but hasn’t been tested. OpenClaw won’t use it automatically. Learn more about including this key in Account priority",
        ),
      );
      expect(requestCount(request, "models.probe")).toBe(tested ? 1 : 0);
    },
  );

  it("keeps saved-key warnings after providers failure", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.authSetApiKey") {
        return { profileId: "openai:key", warning: "Authentication refresh failed." };
      }
      if (method === "models.authStatus") {
        throw new Error("Provider refresh failed.");
      }
      return originalRequest(method);
    });
    await saveKey(page, "replacement");
    await waitForSolid(() => expect(page.view.props.messages.openai?.kind).toBe("success"));

    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    expect(page.view.props.keyEditorProvider).toBeNull();
    expect(page.view.props.messages.openai).toEqual({
      kind: "success",
      text: "API key saved and verified.",
      warning: "Authentication refresh failed. Provider refresh failed.",
    });
    await page.updateComplete;
    expect(page.renderRoot.textContent).toContain(page.view.props.messages.openai?.warning);
    expect(page.view.props.error).toBeNull();
    expect(page.querySelector(".model-providers__provider-list .provider-usage-error")).toBeNull();
  });

  it("shows billing-route notices on a saved key without treating them as a failed apply", async () => {
    const { context, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    const notice =
      "Billing route changed for agents.entries.main.model.primary (agent main): openai/gpt via subscription/OAuth profile openai:account -> openai/gpt via metered API-key profile openai:key.";
    request.mockImplementation(async (method) => {
      if (method === "models.authStatus") {
        return createApiKeyProviderData().authStatus;
      }
      if (method === "models.authSetApiKey") {
        return { provider: "openai", profileId: "openai:key", billingRouteWarnings: [notice] };
      }
      return originalRequest(method);
    });
    await saveKey(page, "replacement");
    await waitForSolid(() => expect(page.view.props.messages.openai?.kind).toBe("success"));

    expect(page.view.props.keyEditorProvider).toBeNull();
    expect(page.view.props.messages.openai).toEqual({
      kind: "success",
      text: "API key saved and verified.",
      warning: notice,
    });
    const row = await expandProvider(page, "openai");
    expect(row.textContent).toContain(notice);
  });

  it("removes saved provider access only after confirmation and reports the Gateway warning", async () => {
    const shell = document.body.appendChild(document.createElement("div"));
    shell.className = "shell";
    const toast = shell.appendChild(document.createElement("openclaw-toast-host"));
    const { context, request, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    publishRouteData(page, createApiKeyProviderData());
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.authLogout"
        ? { removedProfiles: ["openai:key"], warning: "Authentication refresh failed." }
        : originalRequest(method),
    );
    const row = await expandProvider(page, "openai");
    row.querySelector<HTMLButtonElement>(".provider-row__remove")!.click();
    const { modal } = await getRenderedModalDialog(document.body);
    expect(modal.textContent).toContain("Remove saved access to OpenAI");
    expect(requestCount(request, "models.authLogout")).toBe(0);
    modal.querySelector<HTMLButtonElement>("button.danger")!.click();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "models.authLogout")).toEqual([
        ["models.authLogout", { provider: "openai", agentId: "main" }],
      ]),
    );
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(toast.textContent).toContain("Authentication refresh failed."));
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
  });

  it("opens the saved welcome from the first-run API key dialog instead of creating a chat", async () => {
    const { context, request } = createProviderAddHarness();
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "openclaw.setup.activate") {
        return { ok: true, modelRef: "anthropic/activated" };
      }
      if (method === "openclaw.setup.welcome") {
        return { sessionKey: "agent:main:dashboard:welcome", agentId: "main" };
      }
      return originalRequest(method);
    });
    const create = vi.fn(async () => null);
    const patch = vi.fn(async () => ({ ok: true }));
    Object.assign(context, { sessions: { create, patch, state: {} } });
    const page = appendPage(context);
    page.routeData = { ...page.routeData!, firstRun: true };
    await waitForProviders(page);
    await openApiKeyProvider(page, "anthropic");
    page.view.props.onAddProviderKeyChange("synthetic-first-key");
    page.view.props.onAddProvider(true);
    const button = () =>
      page.querySelector<HTMLButtonElement>("[data-models-key-dialog] button.primary");
    await waitForSolid(() => expect(button()?.textContent).toContain("Start a new chat"));
    button()!.click();
    await waitForSolid(() =>
      expect(context.navigate).toHaveBeenCalledWith("chat", {
        pathname: "/chat/main/dashboard/welcome",
        search: "?__openclawComposerFocus=1",
      }),
    );
    expect(requestCount(request, "openclaw.setup.welcome")).toBe(1);
    expect(create).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      "agent:main:dashboard:welcome",
      { model: "anthropic/activated" },
      expect.objectContaining({ agentId: "main" }),
    );
  });

  it("keeps committed provider-add feedback visible when its refresh fails", async () => {
    const { context, runtimeConfig, request } = createProviderAddHarness();
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "config.get") {
        throw new Error("config.get failed after provider add");
      }
      return originalRequest(method);
    });
    await openApiKeyProvider(page, "anthropic");
    page.view.props.onAddProviderKeyChange("new-provider-key");

    await page.updateComplete;
    const save = page.querySelector<HTMLButtonElement>("[data-models-key-dialog] button.primary")!;
    expect(save.disabled).toBe(false);
    save.click();
    expect(runtimeConfig.runExternalMutation).toHaveBeenCalledOnce();
    await runtimeConfig.runExternalMutation.mock.results[0]!.value;
    await drainPageUpdates(page);

    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    expect(page.view.props.addProviderOpen).toBe(true);
    expect(page.view.props.addProviderKey).toBe("");
    const form = page.querySelector("[data-models-key-dialog]");
    expect(
      [...form!.querySelectorAll('[role="status"]')].map((message) => message.textContent?.trim()),
    ).toEqual(["Added anthropic. Access verified.", "config.get failed after provider add"]);
  });

  it.each([
    ["another provider fails", "ready", undefined],
    ["the added provider is pending", "pending", undefined],
    ["the added provider fails", "unavailable", "Couldn’t load more models. Try again."],
    ["the catalog request fails", "request-failed", "Catalog request failed."],
  ] as const)("provider-add feedback warns only when %s", async (_case, ownStatus, warning) => {
    const { context, runtimeConfig, request } = createProviderAddHarness();
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        if (ownStatus === "request-failed") {
          throw new Error("Catalog request failed.");
        }
        return {
          models: [],
          refreshFailed: true,
          pendingProviders: ownStatus === "pending" ? ["anthropic"] : [],
          providerOutcomes: [
            ...(ownStatus === "pending" ? [] : [{ provider: "anthropic", status: ownStatus }]),
            { provider: "ollama", status: "unavailable" },
          ],
        };
      }
      return originalRequest(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    if (ownStatus === "ready") {
      // Already-connected providers add another account from their management row.
      const row = await expandProvider(page, "anthropic");
      row.querySelector<HTMLButtonElement>('[data-models-connect-provider="anthropic"]')!.click();
      await page.updateComplete;
      page.querySelector<HTMLButtonElement>("[data-models-login-api-key]")?.click();
      await page.updateComplete;
    } else {
      await openApiKeyProvider(page, "anthropic");
    }
    page.view.props.onAddProviderKeyChange("new-provider-key");
    await page.updateComplete;
    page.querySelector<HTMLButtonElement>("[data-models-key-dialog] button.primary")!.click();
    await runtimeConfig.runExternalMutation.mock.results[0]!.value;
    await drainPageUpdates(page);

    expect(page.view.props.messages.add).toEqual({
      kind: "success",
      text: "Added anthropic. Access verified.",
      ...(warning ? { warning } : {}),
    });
    expect(page.view.props.addProviderOpen).toBe(Boolean(warning));
  });

  it("keeps a newer global-model draft after an agent switch and earlier save", async () => {
    const { settingsAgentSelection, context, notifySelection, runtimeConfig } =
      createHarness("main");
    const gate = deferred();
    const replacementGate = deferred();
    const page = appendPage(context);
    await waitForProviders(page);
    runtimeConfig.ensureLoaded.mockClear();
    runtimeConfig.ensureLoaded.mockImplementationOnce(() => gate.promise);
    page.view.props.onPrimaryChange("openai/gpt-5");
    await vi.waitFor(() => expect(runtimeConfig.ensureLoaded).toHaveBeenCalledOnce());
    settingsAgentSelection.state.selectedId = "writer";
    settingsAgentSelection.state.scopeId = "writer";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));
    runtimeConfig.ensureLoaded.mockImplementationOnce(() => replacementGate.promise);
    page.view.props.onUtilityChange("openai/gpt-4.1-mini");
    gate.resolve();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
    await drainPageUpdates(page);

    expect(page.view.props.defaultModels).toMatchObject({
      primary: "openai/gpt-5",
      utilityModel: "openai/gpt-4.1-mini",
    });
    expect(page.view.props.messages.defaults).toBeUndefined();
    replacementGate.resolve();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
  });

  it("cancels a queued key save when the selected agent changes", async () => {
    const { settingsAgentSelection, context, notifySelection, runtimeConfig, request } =
      createHarness("main");
    const gate = deferred();
    runtimeConfig.beforeExternalDispatch.mockImplementationOnce(() => gate.promise);
    const page = appendPage(context);
    await waitForProviders(page);
    await saveKey(page, "main-agent-key");
    await waitForSolid(() => expect(runtimeConfig.beforeExternalDispatch).toHaveBeenCalledOnce());
    settingsAgentSelection.state.selectedId = "writer";
    settingsAgentSelection.state.scopeId = "writer";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));
    page.view.props.onOpenKeyEditor("anthropic");
    page.view.props.onKeyDraftChange("writer-agent-unsaved-key");
    gate.resolve();
    await runtimeConfig.runExternalMutation.mock.results[0]?.value;

    expect(request.mock.calls.map(([method]) => method)).not.toContain("models.authSetApiKey");
    expect(page.view.props.keyEditorProvider).toBe("anthropic");
    expect(page.view.props.keyDraft).toBe("writer-agent-unsaved-key");
    expect(page.view.props.messages.openai).toBeUndefined();
  });

  it("identifies the requested sign-in among unnamed accounts at one provider", async () => {
    const { context } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const data = createApiKeyProviderData();
    data.authStatus!.providers[0]!.profiles = ["openai:first", "openai:second"].map(
      (profileId) => ({
        profileId,
        type: "oauth",
        status: "expired",
        reasonCode: "refresh_failed",
      }),
    );
    data.authStatus!.providerCapabilities![0]!.loginOptions = [
      loginOption("openai/login", "openai", "Sign in", "oauth"),
      loginOption("openai/key", "openai", "OpenAI API Key", "secret"),
    ];
    page.routeData = {
      ...createEmptyModelProvidersRouteData(context),
      connect: true,
      provider: "openai",
      connectProfile: "openai:second",
    };
    publishRouteData(page, data);
    await waitForSolid(() =>
      expect(
        page.querySelector(".model-provider-login .oc-dialog__description")?.textContent,
      ).toContain("Sign in again as Signed-in account 2"),
    );
    const picker = page.querySelector(".model-provider-login")!;
    expect(picker.querySelector("[title^='openai:']")).toBeNull();
    expect(picker.querySelector("[data-models-login-api-key]")).toBeNull();
    expect(picker.textContent).not.toContain("OpenAI API Key");
  });

  it("replaces only the rejected key named in a reconnect notice", async () => {
    const { context, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const data = createApiKeyProviderData();
    const connectProfile = "openai:studio";
    data.authStatus!.sharedApiKeyProviders = ["openai"];
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.authSetApiKey" ? { profileId: connectProfile } : original(method),
    );
    data.authStatus!.providers[0]!.profiles.push({
      profileId: connectProfile,
      type: "api_key",
      status: "static",
      displayName: "Studio",
      logoutSupported: true,
      reconnectRequired: true,
    });
    page.routeData = {
      ...createEmptyModelProvidersRouteData(context),
      connect: true,
      provider: "openai",
      connectProfile,
    };
    const editor = "[data-models-key-dialog]";
    publishRouteData(page, {
      ...data,
      authStatus: {
        ts: 1,
        providers: [],
        unavailable: { code: "PREPARED_MODEL_AUTH_UNAVAILABLE", message: "Loading accounts" },
      },
    });
    await page.updateComplete;
    expect(page.querySelector(editor)).toBeNull();
    publishRouteData(page, data);
    await waitForSolid(() =>
      expect(page.querySelector(editor)?.textContent).toContain(
        "Replace the API key for Studio · Only for Main",
      ),
    );
    page.view.props.onAddProviderKeyChange("synthetic-replacement");
    await page.updateComplete;
    page.querySelector<HTMLButtonElement>(`${editor} button.primary`)!.click();
    await waitForSolid(() =>
      expect(page.view.props.messages.add?.text).toBe("API key saved and verified."),
    );
    expect(request).toHaveBeenCalledWith("models.authSetApiKey", {
      provider: "openai",
      agentId: "main",
      profileId: connectProfile,
      apiKey: "synthetic-replacement",
    });
    expect(requestCount(request, "openclaw.setup.activate")).toBe(0);
  });

  it("keeps a replacement agent's matching add-provider draft after a saved key response", async () => {
    const { settingsAgentSelection, context, notifySelection, runtimeConfig, request } =
      createHarness("main");
    const gate = deferred<unknown>();
    const originalRequest = request.getMockImplementation()!;
    request.mockImplementation((method) =>
      method === "models.authSetApiKey" ? gate.promise : originalRequest(method),
    );
    const page = appendPage(context);
    await waitForProviders(page);
    await openApiKeyProvider(page, "anthropic");
    page.view.props.onAddProviderKeyChange("shared-provider-key");

    await page.updateComplete;
    const save = page.querySelector<HTMLButtonElement>("[data-models-key-dialog] button.primary")!;
    expect(save.disabled).toBe(false);
    save.click();
    expect(runtimeConfig.runExternalMutation).toHaveBeenCalledOnce();
    const adding = runtimeConfig.runExternalMutation.mock.results[0]!.value;
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("models.authSetApiKey", {
        provider: "anthropic",
        agentId: "main",
        apiKey: "shared-provider-key",
      }),
    );
    settingsAgentSelection.state.selectedId = "writer";
    settingsAgentSelection.state.scopeId = "writer";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));
    await openApiKeyProvider(page, "anthropic");
    page.view.props.onAddProviderKeyChange("shared-provider-key");
    gate.resolve({ profileId: "anthropic:manual-api-key" });
    await adding;
    await drainPageUpdates(page);

    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    expect(page.view.props.addProviderOpen).toBe(true);
    expect(page.view.props.addProviderId).toBe("anthropic");
    expect(page.view.props.addProviderKey).toBe("shared-provider-key");
    expect(page.view.props.messages.add).toBeUndefined();
  });

  it("drains a queued profile order after switching agents during an active save", async () => {
    const { settingsAgentSelection, context, notifySelection, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    const originalRequest = request.getMockImplementation()!;
    const firstSave = deferred<unknown>();
    request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "models.authOrderSet" && requestCount(request, method) === 1) {
        return firstSave.promise;
      }
      void params;
      return originalRequest(method);
    });

    page.view.props.onProfileOrderChange("openai", "openai", ["openai:two", "openai:one"]);
    await vi.waitFor(() => expect(requestCount(request, "models.authOrderSet")).toBe(1));
    settingsAgentSelection.state.selectedId = "writer";
    settingsAgentSelection.state.scopeId = "writer";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));
    await waitForProviders(page);
    page.view.props.onProfileOrderChange("openai", "openai", ["openai:one", "openai:two"]);

    firstSave.resolve({});
    await vi.waitFor(() => expect(requestCount(request, "models.authOrderSet")).toBe(2));
    const orderCalls = request.mock.calls.filter(([method]) => method === "models.authOrderSet");
    expect(orderCalls.at(-1)).toEqual([
      "models.authOrderSet",
      {
        provider: "openai",
        profileIds: ["openai:one", "openai:two"],
        agentId: "writer",
      },
    ]);
  });

  it("keeps the desired priority and controls available after a rejected save", async () => {
    const { context, request, snapshot } = createHarness("main");
    snapshot.hello = {
      ...snapshot.hello,
      auth: { role: "operator", scopes: ["operator.admin"] },
    } as typeof snapshot.hello;
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    const page = appendPage(context);
    await waitForProviders(page);
    publishRouteData(page, {
      ...EMPTY_MODEL_PROVIDERS_DATA,
      authStatus: createAuthStatus(),
      updatedAt: 1,
    });
    await expandProvider(page, "openai");
    await page.updateComplete;
    const original = request.getMockImplementation()!;
    let rejectOrder = true;
    request.mockImplementation(async (method, ...args) => {
      if (method === "models.authOrderSet" && rejectOrder) {
        rejectOrder = false;
        throw new Error("Priority could not be saved");
      }
      return original(method, ...args);
    });
    page
      .querySelector<HTMLButtonElement>(
        '[data-profile-id="openai:two"] .model-providers__profile-grip',
      )!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("models.authOrderSet", {
        provider: "openai",
        profileIds: ["openai:two", "openai:one"],
        agentId: "main",
      }),
    );
    await vi.waitFor(() =>
      expect(toast.toasts[0]?.options.message).toBe(
        "Couldn’t complete the request. Try again. Priority could not be saved",
      ),
    );
    await toast.updateComplete;
    await vi.dynamicImportSettled();
    await vi.waitFor(() =>
      expect(toast.querySelector('[role="alert"]')?.textContent).toContain(
        "Priority could not be saved",
      ),
    );
    await page.updateComplete;

    expect(page.querySelector('[role="alert"]')).toBeNull();
    expect(page.view.props.messages.openai).toBeUndefined();
    expect(toast.querySelector(".app-toast-lane--top-center .app-toast__icon")).not.toBeNull();
    expect(
      [...page.querySelectorAll<HTMLElement>(".model-providers__profile")].map(
        (row) => row.dataset.profileId,
      ),
    ).toEqual(["openai:two", "openai:one"]);
    expect(
      page.querySelector<HTMLButtonElement>(
        '[data-profile-id="openai:two"] .model-providers__profile-grip',
      )?.disabled,
    ).toBe(false);
  });

  it("shows a roster failure and allows Retry before config arrives", async () => {
    const { settingsAgentSelection, context, config } = createPendingConfigHarness();
    settingsAgentSelection.state.selectedId = null;
    settingsAgentSelection.state.scopeId = null;
    const loading = context.runtimeConfig.ensureLoaded();
    await waitForSolid(() => expect(context.runtimeConfig.state.configLoading).toBe(true));
    context.agents.state.agentsList = null;
    context.agents.state.agentsError = "Agent roster unavailable";

    const page = appendPage(context);
    await page.updateComplete;
    expect(context.runtimeConfig.state.configLoading).toBe(true);
    expect(context.agents.ensureList).not.toHaveBeenCalled();
    expect(page.renderRoot.textContent).toContain("Agent roster unavailable");

    const retry = page.querySelector<HTMLButtonElement>(".model-providers__provider-list button");
    expect(retry?.textContent?.trim()).toBe("Retry");
    retry?.click();
    expect(context.agents.refreshList).toHaveBeenCalledOnce();

    config.resolve({ config: {}, hash: "empty", valid: true });
    await loading;
    await waitForSolid(() => expect(context.runtimeConfig.state.configLoading).toBe(false));
    page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();
    expect(context.agents.refreshList).toHaveBeenCalledTimes(2);
  });

  it("discards stale route data when selection changes during preload", async () => {
    const { context, snapshot, request } = createHarness("writer");
    const staleData = { ...EMPTY_MODEL_PROVIDERS_DATA, updatedAt: 1 };
    const page = createPage(context);
    page.routeData = {
      gateway: context.gateway,
      gatewaySnapshot: snapshot,
      selectionIntentRevision: context.settingsAgentSelection.intentRevision,
      data: staleData,
      client: snapshot.client,
      agentId: "main",
    };
    mountPage(page);

    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("models.authStatus", { agentId: "writer" }),
    );
    expect(page.view.props.credentialAgentLabel).toBe("Writer");
    expect(page.view.props.updatedAt).not.toBe(staleData.updatedAt);
  });

  it("probes credentials in the selected agent scope", async () => {
    const { context, request } = createHarness("writer");
    const page = appendPage(context);
    await waitForProviders(page);
    request.mockClear();

    page.view.props.onProbe("openai", "OpenAI", ["openai"]);

    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("models.probe", {
        provider: "openai",
        agentId: "writer",
      }),
    );
  });

  it("replaces a successful check when the next check request fails", async () => {
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    const { context, request } = createHarness("main");
    const originalRequest = request.getMockImplementation()!;
    let failProbe = false;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [],
          providerPresentations: { openai: { providerName: "Studio Models" } },
        };
      }
      if (method === "models.probe" && failProbe) {
        throw new Error("Connection interrupted");
      }
      return originalRequest(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    publishRouteData(page, createApiKeyProviderData());
    const row = await expandProvider(page, "openai");
    await waitForSolid(() =>
      expect(row.querySelector(".provider-row__name")?.textContent).toBe("Studio Models"),
    );
    const testAccess = () =>
      Array.from(row.querySelectorAll("button")).find(
        (button) => button.textContent === "Test access",
      )!;
    testAccess().click();
    await waitForSolid(() => expect(page.view.props.probeResults.openai?.status).toBe("ok"));
    failProbe = true;
    testAccess().click();
    await waitForSolid(() => expect(page.view.props.busy["probe:openai"]).toBeUndefined());
    expect(page.view.props.probeResults.openai).toMatchObject({
      status: "unknown",
      error: expect.stringContaining("Connection interrupted"),
      results: [],
    });
    await waitForSolid(() =>
      expect(toast.querySelector('[role="alert"] .app-toast__message')?.textContent).toBe(
        "Could not verify access to Studio Models.",
      ),
    );
    expect(toast.querySelector("details")).toBeNull();
    expect(row.querySelector(".provider-row__status")?.textContent?.trim()).toBe(
      "Access check failed",
    );
    expect(row.textContent).not.toContain("Connection interrupted");
    expect(row.textContent).not.toContain("Could not verify access to Studio Models.");
  });

  it("stops queued provider probes after switching away from and back to the selected agent", async () => {
    const { settingsAgentSelection, context, notifySelection, request } = createHarness("main");
    const page = appendPage(context);
    await waitForProviders(page);
    request.mockClear();
    const firstProbe = deferred<ModelsProbeResult>();
    request.mockImplementationOnce(() => firstProbe.promise);

    page.view.props.onProbe("anthropic", "Anthropic", ["anthropic", "claude-cli"]);
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("models.probe", {
        provider: "anthropic",
        agentId: "main",
      }),
    );
    settingsAgentSelection.state.selectedId = "writer";
    settingsAgentSelection.state.scopeId = "writer";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));
    settingsAgentSelection.state.selectedId = "main";
    settingsAgentSelection.state.scopeId = "main";
    notifySelection();
    await vi.waitFor(() => expect(page.view.props.credentialAgentLabel).toBe("Main"));
    firstProbe.resolve({ provider: "anthropic", status: "ok", results: [] });
    await drainPageUpdates(page);

    expect(request.mock.calls.filter(([method]) => method === "models.probe")).toHaveLength(1);
    expect(page.view.props.probeResults).toEqual({});
    expect(page.view.props.busy).toEqual({});
  });
});

it("closes Advanced setup on agent change until the new agent explicitly opens it", async () => {
  const { context, request, settingsAgentSelection, notifySelection } = createHarness("main", [
    "openclaw.setup.detect",
  ]);
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method) =>
    method === "openclaw.setup.detect" || method === "openclaw.setup.options"
      ? {
          candidates: [],
          manualProviders: [],
          prepareOptions: [],
          workspace: "fixture",
          setupComplete: false,
        }
      : original(method),
  );
  const page = appendPage(context);
  const open = async () => {
    const button = await waitForSolid(() => {
      const target = page.querySelector<HTMLButtonElement>("[data-models-login-discover]");
      expect(target?.disabled).toBe(false);
      return target!;
    });
    button.click();
    await waitForSolid(() => expect(page.querySelector(".model-setup-discovery")).not.toBeNull());
  };
  await open();
  settingsAgentSelection.state.selectedId = "writer";
  settingsAgentSelection.state.scopeId = "writer";
  notifySelection();
  await waitForSolid(() => {
    expect(page.view.props.credentialAgentLabel).toBe("Writer");
    expect(page.querySelector(".model-setup-discovery")).toBeNull();
  });
  await open();
  expect(page.querySelector(".model-setup-discovery")?.textContent).toContain("Writer");
});

it("finishes loading with a system-only roster and keeps global defaults editable without scoped requests", async () => {
  const { context, request, runtimeConfig } = createHarness("main", ["openclaw.setup.detect"]);
  context.agents.state.agentsList = {
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: [{ id: "main", kind: "system" }],
  };
  const selection = createAgentSelectionCapability(
    context.gateway,
    context.agents,
    undefined,
    undefined,
    { requireConfiguredAgent: true },
  );
  Object.assign(context, { settingsAgentSelection: selection });
  const page = appendPage(context);
  try {
    await runtimeConfig.ensureLoaded();
    await page.updateComplete;
    expect(selection.state.selectedId).toBeNull();
    expect(page.querySelector(".model-providers__loading")).toBeNull();
    expect(page.renderRoot.textContent).toContain("No agents");
    expect(page.querySelector("openclaw-model-setup-page")).toBeNull();
    expect(page.querySelector('[data-models-catalog] [aria-busy="true"]')).toBeNull();
    expect(page.querySelector<HTMLButtonElement>("[data-models-login-discover]")?.disabled).toBe(
      true,
    );
    expect(requestCount(request, "openclaw.setup.detect")).toBe(0);

    const groups = page.querySelectorAll(
      '.model-providers__defaults .settings-segmented[role="radiogroup"]',
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]!.querySelector('.settings-segmented__input[value="high"]')).toBeNull();
    const savedThinking = groups[0]!.querySelector<HTMLInputElement>(
      '.settings-segmented__input[value="low"]',
    )!;
    expect(savedThinking.checked).toBe(true);
    expect(savedThinking.disabled).toBe(true);
    const thinkingDefault = groups[0]!.querySelector<HTMLInputElement>(
      '.settings-segmented__input[value=""]',
    )!;
    expect(thinkingDefault.disabled).toBe(false);
    thinkingDefault.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
    expect(runtimeConfig.patch).toHaveBeenCalledWith({
      raw: {
        agents: {
          defaults: {
            fastModeDefault: "auto",
            thinkingDefault: null,
            utilityModel: null,
          },
        },
      },
      note: "Update defaults from the OpenClaw app",
      replacePaths: ["agents.defaults.model.fallbacks", "agents.defaults.utilityModel.fallbacks"],
    });
    expect(request.mock.calls.some(([method]) => method.startsWith("models."))).toBe(false);
  } finally {
    unmountPage(page);
    selection.dispose();
  }
});

it("applies provider navigation without replacing an edited search during revalidation", async () => {
  const { context } = createHarness("writer");
  const page = appendPage(context);
  const routeData = { ...createEmptyModelProvidersRouteData(context), provider: "openai" };
  page.routeData = routeData;
  const search = () => page.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
  await waitForSolid(() => expect(search()?.value).toBe("openai"));

  search().value = "anthropic";
  search().dispatchEvent(new Event("input", { bubbles: true }));
  await page.updateComplete;
  Object.assign(page, { loaderPending: true });
  await page.updateComplete;
  Object.assign(page, { loaderPending: false });
  await waitForSolid(() => expect(search()?.value).toBe("anthropic"));
  page.routeData = { ...routeData };
  await waitForSolid(() => expect(search()?.value).toBe("anthropic"));

  page.routeData = { ...routeData, provider: "minimax-portal" };
  await waitForSolid(() => expect(search()?.value).toBe("minimax"));
  page.routeData = { ...routeData, provider: "" };
  await waitForSolid(() => expect(search()?.value ?? "").toBe(""));
});
