import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type {
  WebSearchStatusResult,
  WebSearchTestResult,
} from "../../../../packages/gateway-protocol/src/schema/web-search.ts";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ConfigSnapshot, ModelCatalogResult } from "../../api/types.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import type { JsonSchema } from "../../lib/config-form-utils.ts";
import { REDACTED_SENTINEL } from "../../lib/config-form-utils.ts";
import { createInitialConfigState } from "../../lib/config/config-state-model.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { invalidateModelCatalogCache } from "../../lib/model-catalog-cache.ts";
import "../../lib/toast-host.tsx";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  atPath,
  editInput,
  mountSearch,
  observable,
  pendingResult,
  providerPath as pathForProvider,
  searchPath,
  searchStatus,
} from "./search-page.test-support.tsx";

describe("Search settings", () => {
  const providerPath = pathForProvider("searxng");
  const ready = searchStatus("searxng", "SearXNG", { hint: "Self-hosted search" });
  const unsafeContent = '<img src=x onerror="alert(1)">';
  const transportNotice =
    "The Gateway did not return a test result. Check the connection, then run the test again.";
  const providerNotice =
    "The search provider could not authenticate. Check its credentials and account access.";
  function mountToaster() {
    const host = document.body.appendChild(document.createElement("openclaw-toast-host"));
    onTestFinished(() => host.remove());
    return host;
  }
  const searchResult = (overrides: Partial<WebSearchTestResult>): WebSearchTestResult => ({
    provider: "searxng",
    status: "ok",
    latencyMs: 1,
    ...overrides,
  });

  async function mount(
    options: {
      result?: WebSearchStatusResult;
      admin?: boolean;
      scopes?: string[];
      config?: Record<string, unknown>;
      modelsResponse?: Promise<ModelCatalogResult>;
      getModelsResponse?: () => Promise<ModelCatalogResult>;
      waitReady?: boolean;
    } = {},
  ) {
    let result = options.result ?? ready;
    let statusResponse: Promise<WebSearchStatusResult> | undefined;
    const statusRequested = createDeferred();
    let testResponse: Promise<unknown> = Promise.resolve(searchResult({}));
    const page = await mountSearch({
      hello: gatewayHelloForMethods(
        [],
        options.scopes ?? (options.admin === false ? ["operator.read"] : ["operator.admin"]),
      ),
      waitReady: options.waitReady,
      waitForRefresh: true,
      respond: (method) => {
        if (method === "webSearch.status") {
          statusRequested.resolve();
        }
        return method === "webSearch.status"
          ? (statusResponse ?? Promise.resolve(result))
          : method === "webSearch.test"
            ? testResponse
            : method === "models.list"
              ? (options.getModelsResponse?.() ??
                options.modelsResponse ??
                Promise.resolve({ models: [] }))
              : method === "plugins.credentials.inspect"
                ? Promise.resolve({ baseHash: "one", credential: { kind: "missing" } })
                : Promise.resolve({});
      },
      runtime: (_gateway, snapshot) => {
        const config = options.config ?? {
          ...atPath(searchPath, { enabled: true }),
          ...atPath(providerPath, { baseUrl: "https://search.example.com" }),
        };
        const source = observable({
          ...createInitialConfigState(snapshot),
          configForm: config,
          configSnapshot: { config, hash: "one", valid: true, issues: [] },
        });
        return {
          ...source,
          canPatch: true,
          ensureLoaded: vi.fn().mockResolvedValue(undefined),
          ensureSchemaLoaded: vi.fn().mockResolvedValue(undefined),
          refresh: vi.fn().mockResolvedValue(undefined),
          refreshSchema: vi.fn().mockResolvedValue(undefined),
          retry: vi.fn().mockResolvedValue(undefined),
          patchForm: vi.fn(),
          removeFormValue: vi.fn(),
          flushFormChanges: vi.fn().mockResolvedValue(true),
          discardFormValue: vi.fn().mockResolvedValue(true),
        };
      },
    });
    return {
      ...page,
      settle: () => page.settle(true),
      statusRequested: statusRequested.promise,
      setResult: (next: WebSearchStatusResult) => {
        result = next;
      },
      setStatusResponse: (next: Promise<WebSearchStatusResult> | undefined) => {
        statusResponse = next;
      },
      setTestResponse: (next: Promise<unknown>) => {
        testResponse = next;
      },
    };
  }

  it.each([
    ["an empty", {}],
    ["a routeless", { ...ready, route: undefined }],
  ])("offers a retry when the Gateway sends %s status", async (_name, partial) => {
    const page = await mount({
      result: partial as unknown as WebSearchStatusResult,
      waitReady: false,
    });
    await waitForSolid(() =>
      expect(page.element.querySelector('[role="alert"]')?.textContent).toContain(
        "The Gateway returned incomplete search settings.",
      ),
    );
    expect(page.input("Search query")).toBeNull();

    page.setResult(ready);
    page.click("Retry");
    await page.settle();
    await waitForSolid(() => expect(page.input("Search query")).not.toBeNull());
    expect(page.element.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows the read-access denial without calling webSearch.status", async () => {
    const page = await mount({ scopes: ["operator.sessions.read"], waitReady: false });
    await waitForSolid(() =>
      expect(page.element.querySelector('[role="alert"]')?.textContent).toContain(
        "This connection doesn’t have read access to web search settings. Ask the person who manages your access to grant it.",
      ),
    );
    expect(page.calls("webSearch.status")).toEqual([]);
  });

  it("keeps accepted controls when a refresh returns a partial status", async () => {
    const page = await mount();
    const query = page.input("Search query");

    page.setResult({} as WebSearchStatusResult);
    page.click("Refresh search status");
    await waitForSolid(() =>
      expect(page.element.querySelector('[role="alert"]')?.textContent).toContain(
        "The Gateway returned incomplete search settings.",
      ),
    );
    expect(page.input("Search query")).toBe(query);
  });

  it("preserves drafts through status and config read recovery", async () => {
    const page = await mount();
    const query = page.edit("Search query", "Keep my search draft", false);
    const refresh = createDeferred<WebSearchStatusResult>();
    page.setStatusResponse(refresh.promise);
    page.click("Refresh search status");
    flush();
    await waitForSolid(() => expect(page.calls("webSearch.status")).toHaveLength(2));

    expect(page.button("Refresh search status").disabled).toBe(true);
    expect(page.button("Refresh search status").getAttribute("aria-busy")).toBe("true");
    expect(page.button("Test search").disabled).toBe(true);
    expect(page.input("Search query")).toBe(query);
    page.expectText(i18n.t("searchPage.loading"));
    expect(page.element.querySelector(".settings-loading-skeleton")).toBeNull();

    refresh.reject(new Error("Search status unavailable"));
    await page.settle();
    await waitForSolid(() =>
      expect(page.element.querySelector('[role="alert"]')?.textContent).toContain(
        "Search status unavailable",
      ),
    );
    expect(page.input("Search query")).toBe(query);
    expect(query.value).toBe("Keep my search draft");

    const retry = createDeferred<WebSearchStatusResult>();
    page.setStatusResponse(retry.promise);
    page.click("Retry");
    flush();
    await waitForSolid(() => expect(page.calls("webSearch.status")).toHaveLength(3));
    expect(page.element.querySelector('[role="alert"]')).toBeNull();
    expect(page.input("Search query")).toBe(query);
    retry.resolve(ready);
    await page.settle();
    expect(page.element.querySelector('[role="alert"]')).toBeNull();
    expect(page.input("Search query")).toBe(query);
    expect(query.value).toBe("Keep my search draft");
    expect(page.calls("webSearch.test")).toHaveLength(0);
    page.runtime.state.lastError = "Could not load search settings";
    page.runtime.state.configReadFailed = true;
    page.runtime.state.configFormDirty = true;
    page.runtime.publish();
    flush();
    page.click("Retry");
    await page.settle();
    expect(page.runtime.refresh).toHaveBeenCalledOnce();
    expect(page.runtime.refreshSchema).toHaveBeenCalledOnce();
    expect(page.runtime.retry).not.toHaveBeenCalled();
  });

  it("leaves rejected and unconfirmed drafts to the shared Settings save card", async () => {
    const page = await mount();
    page.runtime.state.configFormDirty = true;
    page.runtime.state.configAutoSaveStatus = "rejected";
    page.runtime.state.lastError = "Choose a supported value.";
    page.runtime.publish();
    flush();
    expect(page.element.querySelector('[role="alert"]')).toBeNull();

    page.runtime.state.configAutoSaveStatus = "error";
    page.runtime.state.lastError = "Could not confirm the save.";
    page.runtime.publish();
    flush();
    expect(page.element.querySelector('[role="alert"]')).toBeNull();
    expect(page.button("Test search").disabled).toBe(true);
  });

  it.each([
    ["status", "connection"],
    ["status", "agent"],
    ["test", "connection"],
    ["test", "agent"],
  ] as const)("retires a %s response after its %s changes", async (request, change) => {
    const page = await mount();
    const originalQuery = page.input("Search query");
    const refresh = createDeferred<WebSearchStatusResult>();
    const test = createDeferred<unknown>();
    if (request === "status") {
      page.setStatusResponse(refresh.promise);
      page.click("Refresh search status");
      await waitForSolid(() => expect(page.calls("webSearch.status")).toHaveLength(2));
      page.setStatusResponse(undefined);
    } else {
      page.setTestResponse(test.promise);
      page.click("Test search");
      await waitForSolid(() => page.expectStatus("Searching…"));
    }
    try {
      if (change === "agent") {
        page.setResult({
          ...ready,
          agentId: "scout",
          route:
            request === "test" ? { kind: "disabled", label: "Off", testable: false } : ready.route,
        });
        page.select("Agent", "scout");
      } else if (request === "status") {
        page.replaceConnection();
      } else {
        page.gateway.publish({ ...page.snapshot, phase: "stopped", client: null });
        page.gateway.publish(page.snapshot);
      }
      if (request === "test") {
        await waitForSolid(() =>
          change === "agent"
            ? expect(page.input("Search query")).toBeNull()
            : page.expectStatus("Not tested"),
        );
      } else {
        flush();
      }
      expect(originalQuery.isConnected).toBe(false);
    } finally {
      if (request === "status") {
        refresh.reject(new Error("Retired search status failed"));
      } else {
        test.resolve(searchResult({ content: "Obsolete success" }));
      }
    }
    await page.settle();
    page.expectNoText("Obsolete success", "Search succeeded");
    expect(page.element.querySelector('[role="alert"]')).toBeNull();
    expect(page.input("Search query")).not.toBe(originalQuery);
    expect(page.calls("webSearch.status").at(-1)?.[1]).toEqual({
      agentId: change === "agent" ? "scout" : "main",
    });
    expect(page.calls("webSearch.test")).toHaveLength(request === "status" ? 0 : 1);
  });

  it("preserves the localized draft across locale changes", async () => {
    const locale = i18n.getLocale();
    try {
      await i18n.setLocale("pt-BR");
      const page = await mount();
      const query = page.input(i18n.t("searchPage.query"));
      const initialQuery = i18n.t("searchPage.queryDefault");
      expect(query.value).toBe(initialQuery);

      await i18n.setLocale("en");
      flush();
      expect(i18n.t("searchPage.queryDefault")).not.toBe(initialQuery);
      expect(query.getAttribute("aria-label")).toBe(i18n.t("searchPage.query"));
      expect(query.value).toBe(initialQuery);

      editInput(query, "My search draft", false);
      flush();
      await i18n.setLocale("pt-BR");
      flush();
      expect(query.getAttribute("aria-label")).toBe(i18n.t("searchPage.query"));
      expect(query.value).toBe("My search draft");
    } finally {
      await i18n.setLocale(locale);
    }
  });

  it.each(["success", "failure"] as const)(
    "shows current status while the background catalog ends in %s",
    async (outcome) => {
      const catalog = createDeferred<ModelCatalogResult>();
      const page = await mount({ modelsResponse: catalog.promise, waitReady: false });
      await page.statusRequested;
      await waitForSolid(() =>
        expect(page.element.querySelector('select[aria-label="Search provider"]')).not.toBeNull(),
      );
      expect(page.calls("webSearch.status")).toHaveLength(1);
      expect(page.element.querySelector(".settings-loading-skeleton")).toBeNull();
      expect(page.element.querySelector('select[aria-label="Search provider"]')).not.toBeNull();
      page.expectText("Configured");
      if (outcome === "success") {
        catalog.resolve({
          models: [
            { id: "local", name: "Another model", provider: "another" },
            { id: "local", name: "Local model", provider: "example" },
          ],
        });
      } else {
        catalog.reject(new Error("Model catalog unavailable"));
      }
      await page.settle();
      await waitForSolid(() =>
        expect(
          page.element.querySelector(".model-picker .picker-select__trigger")?.textContent,
        ).toContain(
          outcome === "success" ? "Agent default · Local model" : "Agent default · example/local",
        ),
      );
      expect(page.calls("webSearch.status")).toHaveLength(1);
      expect(page.element.querySelector(".settings-loading-skeleton")).toBeNull();
      page.expectText("Configured");
    },
  );

  it("updates the model picker when cold catalog discovery completes", async () => {
    let catalog: ModelCatalogResult = {
      models: [],
      pendingProviders: ["example"],
    };
    const page = await mount({ getModelsResponse: async () => catalog });
    const pickerLabel = () =>
      page.element.querySelector(".model-picker .picker-select__trigger")?.textContent;
    expect(pickerLabel()).toContain("Agent default · example/local");
    expect(page.calls("models.list")).toHaveLength(1);
    expect(page.calls("models.list")[0]?.[1]).toEqual({ agentId: "main", view: "configured" });

    catalog = { models: [{ id: "local", name: "Discovered model", provider: "example" }] };
    invalidateModelCatalogCache(page.snapshot.client!, { agentId: "main" });
    page.gateway.publishEvent({
      type: "event",
      event: "chat.metadata.changed",
      payload: { agentId: "main", modelCatalogChanged: true },
    });
    await waitForSolid(() => expect(pickerLabel()).toContain("Agent default · Discovered model"));
    expect(page.calls("models.list")).toHaveLength(2);
    expect(page.calls("webSearch.status")).toHaveLength(1);
  });

  it.each([499, 500])("keeps large model catalogs searchable at %i models", async (length) => {
    if (length === 500) {
      await import("../../components/select-picker-window.tsx");
    }
    const models = Array.from({ length }, (_, index) => ({
      id: `model-${index}`,
      name: `Model ${index}`,
      provider: "example",
    }));
    const page = await mount({ modelsResponse: Promise.resolve({ models }) });
    const picker = page.element.querySelector(".model-picker")!;
    const trigger = picker.querySelector<HTMLButtonElement>(".picker-select__trigger")!;
    const options = () => picker.querySelectorAll<HTMLElement>('[role="option"]');
    trigger.click();
    await expect.poll(() => options().length).toBeGreaterThan(0);
    if (length === 499) {
      expect(options()).toHaveLength(500);
      return;
    }
    expect(options().length).toBeLessThan(50);
    expect(options()[0]?.getAttribute("aria-setsize")).toBe("501");

    const search = picker.querySelector<HTMLInputElement>(".picker-select__search")!;
    editInput(search, "Model 499", false);
    await expect
      .poll(() =>
        document
          .getElementById(search.getAttribute("aria-activedescendant")!)
          ?.getAttribute("data-value"),
      )
      .toBe("example/model-499");
    expect(options()).toHaveLength(1);
    await userEvent.keyboard("{Enter}");
    await page.settle();
    expect(page.calls("webSearch.status").at(-1)?.[1]).toEqual({
      agentId: "main",
      modelProvider: "example",
      modelId: "model-499",
    });

    trigger.click();
    await expect.poll(() => options()[1]?.getAttribute("data-value")).toBe("");
    options()[1]!.click();
    await page.settle();
    expect(page.calls("webSearch.status").at(-1)?.[1]).toEqual({ agentId: "main" });
    expect(page.calls("models.list")).toHaveLength(1);
  });

  it("discloses the cost and data boundary before saving Web IQ consent", async () => {
    const page = await mount({
      config: {},
      result: {
        ...ready,
        route: {
          kind: "unavailable",
          label: "Microsoft Web IQ is off",
          reason: "Microsoft Web IQ is available for this model but is turned off.",
          testable: false,
        },
      },
    });
    const toggle = page.element.querySelector<HTMLInputElement>(
      'input[aria-labelledby="tools.web.search.azureWebIQ.enabled-title"]',
    )!;
    expect(toggle.checked).toBe(false);
    const row = toggle.closest(".settings-row");
    for (const warning of [
      "Microsoft Web IQ",
      "leave the Azure compliance boundary",
      "Microsoft bills per search request",
      "subscription administrator can block it",
    ]) {
      expect(row?.textContent).toContain(warning);
    }
    page.expectNoText(i18n.t("searchPage.testInChat"));
    toggle.click();
    await page.settle();
    expect(page.runtime.patchForm).toHaveBeenCalledWith(
      [...searchPath, "azureWebIQ", "enabled"],
      true,
    );
  });

  it("shows saved Web IQ consent without granting a reader edit access", async () => {
    const page = await mount({
      admin: false,
      config: { tools: { web: { search: { azureWebIQ: { enabled: true } } } } },
      result: {
        ...ready,
        provider: null,
        route: {
          kind: "native",
          provider: "microsoft-foundry",
          label: "Microsoft Web IQ",
          testable: false,
        },
      },
    });
    const toggle = page.element.querySelector<HTMLInputElement>(
      'input[aria-labelledby="tools.web.search.azureWebIQ.enabled-title"]',
    )!;
    expect(toggle).toMatchObject({ checked: true, disabled: true });
    page.expectText(i18n.t("searchPage.readOnly"), i18n.t("searchPage.testInChat"));
    toggle.click();
    expect(page.runtime.patchForm).not.toHaveBeenCalled();
  });

  it("offers no test when the route has nothing to test", async () => {
    const page = await mount({
      result: {
        ...ready,
        route: { kind: "unavailable", label: "No search provider available", testable: false },
      },
    });
    page.expectText("No search provider available");
    page.expectNoText(i18n.t("searchPage.health"), i18n.t("searchPage.untested"));
    expect(page.button("Refresh search status").disabled).toBe(false);
  });

  it("warns on a provider route that still needs setup", async () => {
    const page = await mount({ result: searchStatus("searxng", "SearXNG", { configured: false }) });
    const route = [...page.element.querySelectorAll(".settings-row")].find((row) =>
      row.textContent?.includes(i18n.t("searchPage.routeKinds.managed")),
    );
    expect(route?.querySelector(".settings-status--warn")).not.toBeNull();
    expect(route?.querySelector(".settings-status--ok")).toBeNull();
  });

  it("lists providers with their status and opens one setup at a time", async () => {
    const other = searchStatus("searxng", "SearXNG");
    const page = await mount({
      result: {
        ...other,
        providers: [
          ...other.providers,
          { ...other.providers[0]!, id: "brave", label: "Brave", configured: false },
        ],
      },
    });
    const row = (label: string) => page.button(label);
    expect(row("Brave").textContent).toContain("Needs setup");
    expect(row("SearXNG").textContent).toContain("Configured");
    expect(row("SearXNG").getAttribute("aria-expanded")).toBe("false");
    page.click("SearXNG");
    flush();
    expect(row("SearXNG").getAttribute("aria-expanded")).toBe("true");
    page.click("Brave");
    flush();
    expect(row("SearXNG").getAttribute("aria-expanded")).toBe("false");
    expect(row("Brave").getAttribute("aria-expanded")).toBe("true");
    page.click("Brave");
    page.click("Refresh search status");
    await page.settle();
    expect(row("Brave").getAttribute("aria-expanded")).toBe("false");
  });

  it("commits explicit and automatic provider selection", async () => {
    const page = await mount();
    page.expectText("Configured");
    page.expectStatus("Not tested");
    page.select("Search provider", "searxng");
    await page.settle();
    expect(page.runtime.patchForm).toHaveBeenCalledWith([...searchPath, "provider"], "searxng");
    page.select("Search provider", "");
    await page.settle();
    expect(page.runtime.removeFormValue).toHaveBeenCalledWith([...searchPath, "provider"]);
  });

  it("reads credentials outside the settings subtree and hides missing settings", async () => {
    const credentialPath = ["plugins", "entries", "searxng", "config", "accounts", 0, "apiKey"];
    const page = await mount({
      config: atPath(providerPath.slice(0, -1), {
        webSearch: { apiKey: "" },
        accounts: [{ apiKey: REDACTED_SENTINEL }],
      }),
      result: searchStatus("searxng", "SearXNG", {
        configPath: providerPath,
        credential: { path: credentialPath, label: "Provider credential", envVars: [] },
      }),
    });
    page.click("SearXNG");
    await page.settle();
    page.runtime.state.configSchema = providerPath.reduceRight<unknown>(
      (schema, key) => ({ type: "object", properties: { [key]: schema } }),
      {
        type: "object",
        properties: { apiKey: { type: "string", title: "Independent request key" } },
      },
    );
    page.runtime.publish();
    flush();
    page.edit("Independent request key", "synthetic-request-key");
    await page.settle();
    expect(page.runtime.patchForm).toHaveBeenCalledWith(
      [...providerPath, "apiKey"],
      "synthetic-request-key",
    );
    const input = page.input("Provider credential");
    expect(input).toMatchObject({ placeholder: "••••••••", value: "" });
    editInput(input, "synthetic-replacement-key");
    await page.settle();
    expect(page.runtime.patchForm).toHaveBeenCalledWith(
      credentialPath,
      "synthetic-replacement-key",
    );
    page.setResult(searchStatus("searxng", "SearXNG", { configPath: [] }));
    page.click("Refresh search status");
    await page.settle();
    expect(page.input("Independent request key")).toBeNull();
  });

  it("offers configured secret providers through Search's credential writer", async () => {
    const credentialPath = [...providerPath, "apiKey"];
    const page = await mount({
      config: {
        ...atPath(providerPath, {}),
        secrets: {
          defaults: { env: "shell-env" },
          providers: { shell: { source: "env", allowlist: ["SEARCH_API_KEY"] } },
        },
      },
      result: searchStatus("searxng", "SearXNG", {
        configPath: providerPath,
        credential: { path: credentialPath, label: "Provider credential", envVars: [] },
      }),
    });
    page.click("SearXNG");
    await page.settle();
    page.click("Use a secret reference: Provider credential");
    await waitForSolid(() =>
      expect(page.element.querySelector('button[aria-label="Provider: shell-env"]')).not.toBeNull(),
    );
    page.element
      .querySelector<HTMLButtonElement>('button[aria-label="Provider: shell-env"]')!
      .click();
    await waitForSolid(() =>
      expect(document.querySelector('[role="option"][data-value="shell"]')).not.toBeNull(),
    );
    document.querySelector<HTMLElement>('[role="option"][data-value="shell"]')!.click();
    flush();
    editInput(
      page.element.querySelector<HTMLInputElement>('input[aria-label="Identifier"]')!,
      "SEARCH_API_KEY",
      false,
    );
    flush();
    expect(page.runtime.patchForm).not.toHaveBeenCalled();
    page.click("Save");
    await waitForSolid(() => expect(page.runtime.flushFormChanges).toHaveBeenCalledOnce());
    expect(page.runtime.patchForm).toHaveBeenCalledWith(credentialPath, {
      source: "env",
      provider: "shell",
      id: "SEARCH_API_KEY",
    });
  });

  it.each(["success", "provider error", "request error"] as const)(
    "shows %s for the submitted query and clears health on editing",
    async (outcome) => {
      const toaster = mountToaster();
      const page = await mount();
      const query = page.input("Search query");
      const button = page.button("Test search");
      editInput(query, "Query A", false);
      const pending = createDeferred<unknown>();
      page.setTestResponse(pending.promise);
      page.click("Test search");
      page.click("Test search");
      expect(page.calls("webSearch.test")).toHaveLength(1);
      try {
        await waitForSolid(() => page.expectStatus("Searching…"));
      } finally {
        if (outcome === "request error") {
          pending.reject(new Error("Previous transport error"));
        } else {
          pending.resolve(
            searchResult(
              outcome === "success"
                ? {
                    status: "ok",
                    content: `Previous answer ${unsafeContent}`,
                    results: [
                      {
                        title: "Docs",
                        url: "https://a.test/previous",
                        snippet: "Source",
                      },
                    ],
                    citations: [{ title: "Unsafe", url: "javascript:alert(1)" }],
                  }
                : { status: "error", latencyMs: 37, error: providerNotice },
            ),
          );
        }
      }
      await page.settle();
      page.expectStatus(
        outcome === "success"
          ? "Search succeeded"
          : outcome === "provider error"
            ? "Search test failed"
            : "No test result received",
      );
      expect(query.disabled).toBe(false);
      expect(page.calls("webSearch.test")[0]?.[1]).toMatchObject({ query: "Query A" });
      if (outcome === "success") {
        page.expectText("SearXNG · 1 ms");
        page.expectNoText("Previous answer", "Docs");
        expect(page.element.querySelector("a[href], img")).toBeNull();
        expect(toaster.toasts).toHaveLength(0);
      }
      if (outcome === "provider error") {
        page.expectText("SearXNG · 37 ms");
        page.expectNoText(providerNotice);
        expect(toaster.toasts.map(({ options }) => options)).toEqual([
          { severity: "error", message: providerNotice },
        ]);
      }
      if (outcome === "request error") {
        page.expectNoText("Previous transport error", transportNotice);
        expect(toaster.toasts.map(({ options }) => options)).toEqual([
          { severity: "error", message: transportNotice },
        ]);
        const retry = pendingResult(searchResult({ content: "Previous retry" }));
        page.setTestResponse(retry.promise);
        button.click();
        await waitForSolid(() => {
          page.expectStatus("Searching…");
          expect(page.input("Search query")).toBe(query);
          expect(query.disabled).toBe(false);
          expect(page.button("Searching…")).toBe(button);
        });
        retry.complete();
        await waitForSolid(() => {
          page.expectStatus("Search succeeded");
          expect(page.button("Test search")).toBe(button);
          expect(query.disabled).toBe(false);
        });
      }
      editInput(query, "Query B", false);
      flush();
      page.expectText("Not tested");
      page.expectNoText("Previous");
      expect(page.element.querySelector('a[href="https://a.test/previous"]')).toBeNull();
    },
  );

  it.each(["success", "failure"] as const)(
    "keeps the next draft through a late %s",
    async (outcome) => {
      const toaster = mountToaster();
      const page = await mount();
      const query = page.edit("Search query", "Query A", false);
      const pending = createDeferred<unknown>();
      page.setTestResponse(pending.promise);
      page.click("Test search");
      try {
        await waitForSolid(() => page.expectStatus("Searching…"));
        await userEvent.fill(query, "Query B");
        await userEvent.keyboard("{Enter}");
        page.expectStatus("Not tested");
        expect(page.button("Searching…").disabled).toBe(true);
        expect(page.calls("webSearch.test").map(([, params]) => params)).toEqual([
          expect.objectContaining({ query: "Query A" }),
        ]);
      } finally {
        if (outcome === "success") {
          pending.resolve(searchResult({ content: "Previous answer" }));
        } else {
          pending.reject(new Error("Previous transport error"));
        }
      }
      await page.settle();
      expect(query.value).toBe("Query B");
      page.expectStatus("Not tested");
      page.expectNoText("Previous transport error", "Search succeeded");
      expect(toaster.toasts).toHaveLength(0);
      page.setTestResponse(Promise.resolve(searchResult({ content: "New answer" })));
      page.click("Test search");
      await page.settle();
      expect(page.calls("webSearch.test")[1]?.[1]).toMatchObject({ query: "Query B" });
      page.expectStatus("Search succeeded");
    },
  );

  it("keeps an over-limit query editable and submits the corrected 500 code points", async () => {
    const page = await mount();
    const query = page.input("Search query");
    const atLimit = "🪁".repeat(499) + "駅";
    await userEvent.fill(query, atLimit + "!");
    expect(query.value).toBe(atLimit + "!");
    expect(query.ariaInvalid).toBe("true");
    page.expectText("Shorten the search query to 500 characters or fewer.");
    expect(page.button("Test search").disabled).toBe(true);
    await userEvent.keyboard("{Enter}");
    expect(page.calls("webSearch.test")).toHaveLength(0);

    await userEvent.keyboard("{End}{Backspace}");
    expect(query.value).toBe(atLimit);
    expect(query.ariaInvalid).toBeNull();
    page.expectNoText("Shorten the search query to 500 characters or fewer.");
    page.click("Test search");
    await page.settle();
    expect(page.calls("webSearch.test")).toHaveLength(1);
    expect(page.calls("webSearch.test")[0]?.[1]).toMatchObject({ query: atLimit });
  });

  it("submits Enter but ignores IME confirmation", async () => {
    const page = await mount();
    const query = page.input("Search query");
    editInput(query, "東京", false);
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await page.settle();
    expect(page.calls("webSearch.test")).toHaveLength(1);
    expect(page.calls("webSearch.test")[0]?.[1]).toMatchObject({ query: "東京" });

    editInput(query, "おおさか", false);
    query.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    flush();
    expect(page.calls("webSearch.test")).toHaveLength(1);

    editInput(query, "大阪", false);
    query.dispatchEvent(new CompositionEvent("compositionend", { data: "大阪", bubbles: true }));
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flush();
    expect(page.calls("webSearch.test")).toHaveLength(1);
  });

  it.each(["native", "external"] as const)(
    "routes %s search to chat and tests only managed credentials",
    async (kind) => {
      const external = kind === "external";
      const page = await mount({
        result: {
          ...ready,
          ...(external
            ? { provider: "searxng", testProvider: { id: "searxng", label: "SearXNG" } }
            : {}),
          route: {
            ...ready.route,
            kind,
            testable: false,
          },
        },
      });
      if (external) {
        page.click("Test SearXNG");
        await page.settle();
        expect(page.calls("webSearch.test")[0]?.[1]).toMatchObject({
          providerId: "searxng",
          agentId: "main",
        });
        page.expectText("Search succeeded", "Check in chat");
        return;
      }
      expect(page.input("Search query")).toBeNull();
      page.click("Test in chat");
      expect(page.navigate).toHaveBeenCalledExactlyOnceWith("new-session", {
        search: "?agent=main&model=example%2Flocal",
      });
      expect(page.calls("webSearch.test")).toHaveLength(0);
      page.dispose();
      const reader = await mount({ admin: false });
      expect(reader.button("Test search").disabled).toBe(true);
    },
  );
});

describe("Search configuration lifecycle", () => {
  const providerPath = pathForProvider("example");
  const endpointPath = [...providerPath, "baseUrl"];
  const config = {
    ...atPath([...searchPath, "provider"], "example"),
    ...atPath(providerPath, {
      baseUrl: "https://initial.example.test",
      apiKey: "synthetic-original-key",
    }),
  };
  const ready = searchStatus(
    "example",
    "Example Search",
    {
      requiresCredential: true,
      credentialSource: "config",
      credential: { path: [...providerPath, "apiKey"], label: "Example API key", envVars: [] },
    },
    { provider: "example" },
  );
  const testResult = {
    status: "ok",
    provider: "example",
    latencyMs: 1,
    content: "Health from the original configuration",
  } satisfies WebSearchTestResult;

  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  function schemaAt(path: string[], properties: NonNullable<JsonSchema["properties"]>) {
    return path.reduceRight<JsonSchema>(
      (child, key) => ({ type: "object", properties: { [key]: child } }),
      { type: "object", properties },
    );
  }

  async function mount(
    options: { advanced?: boolean; searchResponse?: Promise<WebSearchTestResult> } = {},
  ) {
    const schema = schemaAt(providerPath, {
      baseUrl: { type: "string", title: "Search endpoint" },
      apiKey: { type: "string", title: "Example API key" },
    });
    if (options.advanced) {
      Object.assign(
        (schema.properties ??= {}),
        schemaAt(searchPath, {
          enabled: { type: "boolean" },
          provider: { type: "string" },
          maxResults: { type: "integer", title: "Result limit", default: 5 },
        }).properties,
      );
    }
    const stored: ConfigSnapshot = {
      config: structuredClone(config),
      sourceConfig: structuredClone(config),
      raw: JSON.stringify(config),
      hash: "saved-1",
      configRevisionHash: "revision-1",
      appliedConfigHash: "revision-1",
      valid: true,
      issues: [],
    };
    const save = createDeferred<unknown>();
    const writeStarted = createDeferred<{ raw: string; baseHash: string }>();
    const searchResponse = options.searchResponse ?? Promise.resolve(testResult);
    let statusResponse: Promise<WebSearchStatusResult> | undefined;
    let configReadError: GatewayRequestError | undefined;
    const responses: Record<string, (params: unknown) => Promise<unknown>> = {
      "config.get": async () => {
        if (configReadError) {
          throw configReadError;
        }
        return structuredClone(stored);
      },
      "config.schema": async () => ({ schema, uiHints: {}, version: "test-1", generatedAt: "" }),
      "config.set": (params) => {
        writeStarted.resolve(params as { raw: string; baseHash: string });
        return save.promise;
      },
      "models.list": async () => ({ models: [] }),
      "plugins.credentials.inspect": async () => ({
        baseHash: stored.hash,
        credential: { kind: "literal" },
      }),
      "webSearch.status": async () =>
        statusResponse ?? {
          ...ready,
          route: { ...ready.route, label: `Runtime ${stored.appliedConfigHash}` },
        },
      "webSearch.test": () => searchResponse,
    };
    const page = await mountSearch({
      respond: (method, params) => {
        const respond = Object.hasOwn(responses, method) ? responses[method] : undefined;
        if (!respond) {
          throw new Error(`Unexpected request: ${method}`);
        }
        return respond(params);
      },
      hello: gatewayHelloForMethods([...Object.keys(responses), "config.apply", "config.patch"]),
      agents: ["main"],
      waitForRefresh: true,
      runtime: async (gateway) => {
        const runtime = createRuntimeConfigCapability(gateway);
        await runtime.ensureLoaded();
        await runtime.ensureSchemaLoaded();
        return runtime;
      },
      cleanup: (runtime) => runtime.dispose(),
    });
    return {
      ...page,
      testButton: () => page.button("Test search"),
      save,
      rejectSave: () =>
        save.reject(
          new GatewayRequestError({ code: "INVALID_REQUEST", message: "Synthetic save rejected" }),
        ),
      writeStarted,
      setStored: (patch: Partial<ConfigSnapshot>) => Object.assign(stored, patch),
      setConfigReadError: (error: GatewayRequestError) => (configReadError = error),
      setStatusResponse: (next: Promise<WebSearchStatusResult> | undefined) => {
        statusResponse = next;
      },
    };
  }

  it("explains failed reference Save and Cancel without duplicating Search Settings feedback", async () => {
    const page = await mount();
    const feedback = page.mountSettingsFeedback();
    page.click("Use a secret reference: Example API key");
    const modal = await waitForSolid(() => {
      const dialog = page.element.querySelector("dialog[open]");
      expect(dialog).not.toBeNull();
      return dialog!;
    });
    const identifier = modal.querySelector<HTMLInputElement>('input[aria-label="Identifier"]')!;
    editInput(identifier, "SYNTHETIC_SEARCH_REFERENCE", false);
    flush();
    page.click("Save");
    await page.writeStarted.promise;
    page.rejectSave();
    const alert = () => modal.querySelector('.callout[role="alert"]')?.textContent;
    await waitForSolid(() => {
      expect(alert()).toContain("The Gateway rejected the save");
      expect(feedback.getByRole("status").textContent).toContain("Synthetic save rejected");
      page.expectNoText("Synthetic save rejected");
    });
    page.setConfigReadError(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "Synthetic read failed" }),
    );
    page.click("Cancel");
    await waitForSolid(() => {
      expect(alert()).toContain("OpenClaw couldn’t reload the configuration");
      page.expectNoText("Synthetic read failed");
      page.expectText("Search settings unavailable");
      expect(page.button("Retry").disabled).toBe(false);
    });
    expect(identifier.value).toBe("SYNTHETIC_SEARCH_REFERENCE");
    expect(page.calls("config.set")).toHaveLength(1);
    expect(modal.querySelector(".app-toast")).toBeNull();
  });

  it.each([
    { label: "Search endpoint", value: "https://replacement.example.test" },
    { label: "Result limit", value: "9" },
  ])("rejects a retired $label blur after replacing the connection", async ({ label, value }) => {
    const page = await mount({ advanced: true });
    if (label === "Result limit") {
      const advanced = page.element.querySelector<HTMLDetailsElement>("details")!;
      expect(advanced.open).toBe(false);
      advanced.open = true;
    }
    const field = page.input(label);
    if (label === "Search endpoint") {
      expect(field.value).toBe("https://initial.example.test");
    }
    await page.runtime.refresh({ background: true });
    await page.settle();
    expect(page.input(label)).toBe(field);
    page.edit(label, value, false);

    page.replaceConnection();
    await page.settle();
    const current = page.input(label);
    expect(current).toMatchObject({ disabled: false });
    expect(current).not.toBe(field);
    expect(field.isConnected).toBe(false);
    field.dispatchEvent(new FocusEvent("blur"));
    await page.settle();
    expect(page.calls("config.set")).toHaveLength(0);
    expect(page.runtime.state.configFormDirty).toBe(false);

    if (label === "Result limit") {
      page.element.querySelector<HTMLDetailsElement>("details")!.open = true;
    }
    page.edit(label, value);
    const submitted = await page.writeStarted.promise;
    expect(submitted.baseHash).toBe("saved-1");
    const expected =
      label === "Search endpoint"
        ? atPath(endpointPath, value)
        : atPath([...searchPath, "maxResults"], Number(value));
    expect(JSON.parse(submitted.raw)).toMatchObject(expected);
    page.save.resolve({ config: JSON.parse(submitted.raw), hash: "saved-2" });
    await page.runtime.flushFormChanges();
  });

  it.each([
    { label: "Search endpoint", phase: "pending" },
    { label: "Search endpoint", phase: "rejected" },
    { label: "Search endpoint", phase: "pending reverted" },
    { label: "Example API key", phase: "rejected" },
  ])("blocks tests for a $phase $label save while allowing repair", async ({ label, phase }) => {
    const toastHost = document.createElement("openclaw-toast-host");
    document.body.append(toastHost);
    onTestFinished(() => toastHost.remove());
    const page = await mount();
    const feedback = phase === "rejected" ? page.mountSettingsFeedback() : null;
    const field = page.edit(label, "synthetic-replacement");
    const committed = page.runtime.flushFormChanges();
    await page.writeStarted.promise;
    if (label === "Example API key") {
      await vi.advanceTimersByTimeAsync(0);
      await waitForSolid(() => expect(field.disabled).toBe(true));
    }
    if (phase === "pending reverted") {
      page.runtime.patchForm(endpointPath, "https://initial.example.test");
    }
    if (phase === "rejected") {
      page.rejectSave();
      await committed;
    }
    try {
      await waitForSolid(() => {
        expect(page.runtime.state.configFormDirty).toBe(phase !== "pending reverted");
        expect(page.testButton().disabled).toBe(true);
      });
      page.testButton().click();
      expect(page.calls("webSearch.test")).toHaveLength(0);
      if (feedback) {
        await waitForSolid(() => {
          expect(field).toMatchObject({ isConnected: true, disabled: false });
          expect(page.input(label)).toBe(field);
          expect(feedback.getByRole("status").textContent).toContain("Synthetic save rejected");
        });
        expect(page.element.querySelector('.callout[role="alert"]')).toBeNull();
        page.expectNoText("Synthetic save rejected");
        const retry = feedback.getByRole("button", { name: "Retry" });
        expect(retry).toMatchObject({ disabled: false });
        retry.click();
        await waitForSolid(() => expect(page.calls("config.set")).toHaveLength(2));
        expect(page.calls("config.set")[1]?.[1]).toEqual(page.calls("config.set")[0]?.[1]);
        expect(toastHost.toasts).toHaveLength(0);
      }
    } finally {
      if (phase !== "rejected") {
        page.rejectSave();
        await committed;
      }
    }
  });

  it.each(["completed", "success", "request error"] as const)(
    "invalidates %s health when an external draft appears",
    async (outcome) => {
      const pending = pendingResult(testResult);
      const page = await mount({ searchResponse: pending.promise });
      page.testButton().click();
      if (outcome === "completed") {
        pending.complete();
        await page.settle(true);
        page.expectStatus("Search succeeded");
      } else {
        await waitForSolid(() => page.expectStatus("Searching…"));
      }
      page.runtime.patchForm(endpointPath, "https://draft.example.test");
      await waitForSolid(() => page.expectStatus("Not tested"));
      if (outcome === "request error") {
        pending.reject(new Error("Retired search request failed"));
      } else {
        pending.complete();
      }
      await page.settle(true);
      page.expectNoText("Search succeeded", "Retired search request failed");
      page.expectStatus("Not tested");
      expect(page.testButton().disabled).toBe(true);
    },
  );

  it.each(["success", "request error"] as const)(
    "reloads status after configuration advances before %s",
    async (outcome) => {
      const page = await mount();
      const pending = pendingResult({
        ...ready,
        route: { ...ready.route, label: "Retired route" },
      });
      page.setStatusResponse(pending.promise);
      page.click("Refresh search status");
      await waitForSolid(() => expect(page.calls("webSearch.status")).toHaveLength(2));
      page.setStatusResponse(undefined);
      page.setStored({
        hash: "saved-2",
        configRevisionHash: "revision-2",
        appliedConfigHash: "revision-2",
      });
      await page.runtime.refresh({ background: true });
      if (outcome === "success") {
        pending.complete();
      } else {
        pending.reject(new Error("Retired status failed"));
      }
      await page.settle();
      await waitForSolid(() => page.expectText("Runtime revision-2"));
      page.expectNoText("Retired route", "Retired status failed");
      expect(page.calls("webSearch.test")).toHaveLength(0);
    },
  );

  it("waits for activation and refreshes on applied revision changes", async () => {
    const page = await mount();
    page.edit("Search endpoint", "https://next.example.test");
    const committed = page.runtime.flushFormChanges();
    const submitted = await page.writeStarted.promise;
    const saved = JSON.parse(submitted.raw) as Record<string, unknown>;
    page.setStored({
      config: saved,
      sourceConfig: saved,
      raw: submitted.raw,
      hash: "saved-2",
      configRevisionHash: "revision-2",
    });
    page.save.resolve({ config: saved, hash: "saved-2" });
    await committed;
    await vi.advanceTimersByTimeAsync(250);
    await page.settle();
    expect(page.testButton().disabled).toBe(true);
    page.expectText("Runtime revision-1");
    const savedHash = page.runtime.state.configSnapshot?.hash;
    page.setStored({ appliedConfigHash: "revision-2" });
    await vi.advanceTimersByTimeAsync(750);
    await page.settle();
    expect(page.runtime.state.configSnapshot?.hash).toBe(savedHash);
    page.expectText("Runtime revision-2");
    expect(page.testButton().disabled).toBe(false);
  });
});
