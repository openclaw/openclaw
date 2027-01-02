/* @vitest-environment jsdom */
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { capability, loginOption } from "../../test-helpers/model-providers.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { persistFirstRunActivationReceipt } from "../model-setup/first-run-activation-receipt.ts";
import {
  detection,
  useFirstRunFixtures,
} from "../model-setup/model-setup-first-run.test-support.ts";
import { createModelProviders } from "./model-providers-controller.ts";
import {
  appendPage,
  createHarness,
  createEmptyModelProvidersRouteData,
} from "./model-providers-page.test-support.tsx";
import { ModelProvidersContent, ModelProvidersPage } from "./model-providers-page.tsx";

useFirstRunFixtures("synthetic-models-recovery-fixture");

beforeAll(async () => {
  await import("./provider-catalog.tsx");
});

it.each([false, true])(
  "opens one unified catalog with the correct agent (first run: %s)",
  async (firstRun) => {
    const harness = createHarness(firstRun ? "writer" : "main");
    const detectionParams: unknown[] = [];

    (harness.snapshot.hello!.features!.methods ??= []).push(
      "openclaw.setup.detect",
      "openclaw.setup.prepare.start",
      "openclaw.setup.activate.start",
    );
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "openclaw.setup.detect") {
        detectionParams.push(params);
      }
      if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
        return {
          candidates: [],
          manualProviders: [],
          authOptions: [],
          prepareOptions: [
            {
              id: "llama-cpp",
              brandId: "llama-cpp",
              label: "Managed local server",
              actionLabel: "Set up model",
            },
          ],
          workspace: "/synthetic",
          setupComplete: true,
        };
      }
      if (method === "openclaw.setup.prepare.start") {
        return { done: true, status: "done", preparedModelRef: "llama-cpp/example" };
      }
      if (method === "openclaw.setup.activate.start") {
        return { done: true, status: "done", modelActivation: { modelRef: "llama-cpp/example" } };
      }
      return original(method);
    });
    const page = mountSolid(
      () => {
        if (firstRun) {
          return (
            <ModelProvidersPage
              routeData={{ ...createEmptyModelProvidersRouteData(harness.context), firstRun: true }}
            />
          );
        }
        const controller = createModelProviders(harness.context, {
          routeData: createEmptyModelProvidersRouteData(harness.context),
        });
        return <ModelProvidersContent controller={controller} />;
      },
      { wrapper: createSolidApplicationContextProvider(harness.context).wrapper },
    );
    await waitForSolid(() =>
      expect(
        page.container.querySelector<HTMLButtonElement>("[data-models-add-provider]")?.disabled,
      ).toBe(false),
    );
    page.container.querySelector<HTMLButtonElement>("[data-models-add-provider]")!.click();
    await waitForSolid(() => expect(page.container.textContent).toContain("Popular providers"));
    expect(page.container.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
    const search = page.container.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
    search.value = "llama.cpp";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() =>
      expect(
        page.container.querySelector('[data-models-catalog-provider="prepare:llama-cpp"]'),
      ).not.toBeNull(),
    );
    expect(page.container.querySelector(".model-providers__search")).toBeNull();
    const initialDetections = harness.request.mock.calls.filter(
      ([method]) => method === "openclaw.setup.detect",
    ).length;
    const prepare = page.container.querySelector<HTMLButtonElement>(
      'button[data-prepare-choice="llama-cpp"]',
    )!;
    await waitForSolid(() => expect(prepare.disabled).toBe(false));
    prepare.click();
    if (firstRun) {
      await waitForSolid(() =>
        expect(
          harness.request.mock.calls.filter(
            ([method]) => method === "openclaw.setup.activate.start",
          ),
        ).toHaveLength(1),
      );
      await waitForSolid(() => expect(page.container.textContent).toContain("Model verified"));
      expect(page.container.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
    } else {
      await waitForSolid(() =>
        expect(
          harness.request.mock.calls.filter(([method]) => method === "openclaw.setup.detect")
            .length,
        ).toBeGreaterThan(initialDetections),
      );
      expect(
        harness.request.mock.calls.filter(([method]) => method === "openclaw.setup.activate.start"),
      ).toHaveLength(0);
    }
    const detections = harness.request.mock.calls.filter(
      ([method]) => method === "openclaw.setup.detect",
    );
    expect(detections.length).toBeGreaterThan(0);
    expect(
      detectionParams.every(
        (params) =>
          params && typeof params === "object" && "agentId" in params && params.agentId === "main",
      ),
    ).toBe(true);
  },
);

it.each(["manual form", "failed wizard", "Escape"])(
  "resets first-run setup and restores focus when closing the %s",
  async (closeFrom) => {
    onTestFinished(installDialogPolyfill());
    const harness = createHarness("writer");
    (harness.snapshot.hello!.features!.methods ??= []).push(
      "openclaw.setup.detect",
      "openclaw.setup.activate.start",
      "wizard.next",
    );
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method) => {
      if (method === "models.authStatus") {
        return { ts: 1, providers: [], providerCapabilities: [] };
      }
      if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
        return {
          candidates: [],
          authOptions: [],
          prepareOptions: [],
          manualProviders: [{ id: "openai", label: "OpenAI" }],
          workspace: "/synthetic",
          setupComplete: false,
        };
      }
      if (method === "openclaw.setup.activate.start") {
        return { done: false, status: "running" };
      }
      if (method === "wizard.next") {
        return {
          done: true,
          status: "error",
          error: "HTTP 401",
          activationRejection: { disposition: "rejected-before-promotion", status: "auth" },
          modelActivation: { error: { status: "auth", error: "HTTP 401" } },
        };
      }
      return original(method);
    });
    const page = mountSolid(
      () => (
        <ModelProvidersPage
          routeData={{ ...createEmptyModelProvidersRouteData(harness.context), firstRun: true }}
        />
      ),
      { wrapper: createSolidApplicationContextProvider(harness.context).wrapper },
    );
    await waitForSolid(() =>
      expect(
        page.container.querySelector<HTMLButtonElement>("[data-models-add-provider]")?.disabled,
      ).toBe(false),
    );
    const trigger = page.container.querySelector<HTMLButtonElement>("[data-models-add-provider]")!;
    trigger.focus();
    trigger.click();
    await waitForSolid(() =>
      expect(
        page.container.querySelector('[data-models-catalog-provider="manual:openai"] button'),
      ).not.toBeNull(),
    );
    page.container
      .querySelector<HTMLButtonElement>('[data-models-catalog-provider="manual:openai"] button')!
      .click();
    await waitForSolid(() =>
      expect(
        page.container.querySelector('.model-setup__manual input[type="password"]'),
      ).not.toBeNull(),
    );
    const input = page.container.querySelector<HTMLInputElement>(
      '.model-setup__manual input[type="password"]',
    )!;
    input.value = "synthetic-recovery-key";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    page.container.querySelector<HTMLButtonElement>(".model-setup__manual .btn.primary")!.click();
    await waitForSolid(() =>
      expect(page.container.querySelector("[role=alert]")?.textContent).toContain("HTTP 401"),
    );
    const key = () =>
      page.container.querySelector<HTMLInputElement>('.model-setup__manual input[type="password"]');
    if (closeFrom !== "failed wizard") {
      if (closeFrom === "Escape") {
        page.container
          .querySelector("openclaw-modal-dialog")!
          .dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
      } else {
        page.container.querySelector<HTMLButtonElement>("openclaw-modal-actions button")!.click();
      }
      await waitForSolid(() => expect(key()?.value).toBe("synthetic-recovery-key"));
    }
    page.container.querySelector<HTMLButtonElement>(".model-provider-flow__close")!.click();
    await waitForSolid(() =>
      expect(page.container.querySelector<HTMLElement>("[data-models-catalog]")?.hidden).toBe(
        false,
      ),
    );
    expect(key()).toBeNull();
    page.container
      .querySelector<HTMLButtonElement>("[data-models-catalog] .oc-dialog__close")!
      .click();
    await waitForSolid(() =>
      expect(page.container.querySelector("openclaw-modal-dialog")).toBeNull(),
    );
    expect(page.container.querySelector("[data-models-add-provider]")).toBe(trigger);
    await waitForSolid(() => expect(document.activeElement).toBe(trigger));
    trigger.click();
    await waitForSolid(() =>
      expect(page.container.querySelector<HTMLElement>("[data-models-catalog]")?.hidden).toBe(
        false,
      ),
    );
    expect(key()).toBeNull();
    page.container
      .querySelector<HTMLButtonElement>('[data-models-catalog-provider="manual:openai"] button')!
      .click();
    await waitForSolid(() => expect(key()?.value).toBe(""));
  },
);

it.each(["summary", "restored"] as const)(
  "shows the shared first-run wizard for %s entry",
  async (entry) => {
    onTestFinished(installDialogPolyfill());
    const harness = createHarness("writer");
    harness.snapshot.hello!.auth = {
      ...harness.snapshot.hello!.auth,
      deviceToken: "synthetic-device-token",
    };
    (harness.snapshot.hello!.features!.methods ??= []).push(
      "openclaw.setup.detect",
      "openclaw.setup.activate.start",
    );
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method, ...args) => {
      if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
        return {
          candidates: [
            {
              kind: "provider-auto:ollama",
              brandId: "ollama",
              label: "Ollama",
              modelRef: "ollama/synthetic-model",
              detail: "Synthetic test model",
              recommended: false,
              credentials: true,
            },
          ],
          manualProviders: [],
          authOptions: [],
          prepareOptions: [],
          workspace: "/synthetic",
          setupComplete: false,
        };
      }
      if (method === "openclaw.setup.activate.start") {
        return { done: false, status: "running" };
      }
      if (method === "wizard.next") {
        return {
          done: false,
          status: "running",
          step: {
            id: "review",
            type: "confirm",
            message: "Review selected model",
            initialValue: false,
          },
        };
      }
      if (method === "wizard.cancel" || method === "wizard.status") {
        return { status: "cancelled" };
      }
      return original(method, ...args);
    });
    if (entry === "restored") {
      expect(
        persistFirstRunActivationReceipt(harness.context, {
          kind: "provider-auth",
          wizard: {
            sessionId: "synthetic-restored-session",
            authChoice: "provider-login",
            authKind: "device-code",
          },
        }),
      ).not.toBeNull();
    }
    const page = mountSolid(
      () => (
        <ModelProvidersPage
          routeData={{ ...createEmptyModelProvidersRouteData(harness.context), firstRun: true }}
        />
      ),
      { wrapper: createSolidApplicationContextProvider(harness.context).wrapper },
    );
    const summaryButton = () =>
      page.container.querySelector<HTMLButtonElement>(
        '[data-candidate-kind="provider-auto:ollama"] button',
      );
    if (entry === "summary") {
      await waitForSolid(() =>
        expect(
          page.container.querySelector('[data-candidate-kind="provider-auto:ollama"] button'),
        ).not.toBeNull(),
      );
      const trigger = summaryButton()!;
      trigger.focus();
      trigger.click();
      trigger.blur();
    }
    await waitForSolid(() => expect(page.container.textContent).toContain("Review selected model"));
    expect(page.container.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
    expect(page.container.querySelector("[data-models-catalog]")).toBeNull();
    expect(
      harness.request.mock.calls.filter(([method]) => method === "openclaw.setup.auth.start"),
    ).toHaveLength(0);
    if (entry === "summary") {
      page.container.querySelector<HTMLButtonElement>(".model-provider-flow__close")!.click();
      await waitForSolid(() =>
        expect(page.container.querySelector("openclaw-modal-dialog")).toBeNull(),
      );
      await waitForSolid(() => expect(document.activeElement === summaryButton()).toBe(true));
    }
  },
);

it.each([
  ["missing", "missing", false],
  ["static", "missing", true],
  ["missing", "static", true],
] as const)(
  "shows connected access in Add provider for %s status and %s key",
  async (status, keyStatus, connected) => {
    const harness = createHarness("main");
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method, ...args) =>
      method === "models.authStatus"
        ? {
            ts: 1,
            providers: [
              {
                provider: "openai",
                displayName: "OpenAI",
                status,
                profiles: [
                  { profileId: "openai:other", type: "api_key", status: "static" },
                  { profileId: "openai:key", type: "api_key", status: keyStatus },
                ],
              },
            ],
            providerCapabilities: [
              { provider: "openai", apiKeySupported: true, quickApiKeySetup: true },
            ],
          }
        : original(method, ...args),
    );
    const page = mountSolid(
      () => {
        const controller = createModelProviders(harness.context, {
          routeData: createEmptyModelProvidersRouteData(harness.context),
        });
        return <ModelProvidersContent controller={controller} />;
      },
      { wrapper: createSolidApplicationContextProvider(harness.context).wrapper },
    );
    const trigger = () =>
      page.container.querySelector<HTMLButtonElement>("[data-models-add-provider]");
    await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
    trigger()!.click();
    const row = () =>
      page.container.querySelector('[data-models-catalog-provider="account:openai"]');
    await waitForSolid(() => expect(row()).not.toBeNull());
    expect(row()!.textContent!.includes("Connected")).toBe(connected);
    expect(row()!.querySelector(".model-provider-login__copy > span")?.textContent).toContain(
      "API key",
    );
    expect(row()!.querySelector("button")?.textContent?.trim()).toBe("Connect");
    expect(row()!.querySelector("button")?.getAttribute("aria-label")).toBe("Connect: OpenAI");
    row()!.querySelector("button")!.click();
    await waitForSolid(() =>
      expect(page.container.querySelector("[data-models-login-api-key]")).not.toBeNull(),
    );
    expect(page.container.querySelector("[data-models-key-dialog]")).toBeNull();
    if (!connected) {
      expect(page.container.querySelector('[data-provider-id="openai"]')?.textContent).toContain(
        "Test access",
      );
    }
  },
);

async function openDetectedCatalog(options: Partial<typeof detection> = {}, failInventory = false) {
  let inventoryReads = 0;
  const harness = createHarness("main");
  harness.snapshot.hello!.auth!.recoveryScope = "catalog-account-reconnect";
  harness.snapshot.hello!.features!.methods!.push(
    "openclaw.setup.detect",
    "openclaw.setup.prepare.start",
    "openclaw.setup.activate.start",
  );
  const original = harness.request.getMockImplementation()!;
  harness.request.mockImplementation(async (method, ...args) => {
    if (method === "models.authStatus") {
      if (failInventory && ++inventoryReads === 1) {
        throw new Error("Account inventory unavailable");
      }
      return {
        ts: 1,
        providers: [],
        providerCapabilities: [
          capability("ollama", {
            quickApiKeySetup: true,
            apiKeySupported: true,
            loginOptions: [loginOption("ollama/login", "ollama", "Ollama sign-in", "oauth")],
          }),
        ],
      };
    }
    if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
      return { ...detection, ...options };
    }
    return original(method, ...args);
  });
  const page = appendPage(harness.context);
  const trigger = () => page.querySelector<HTMLButtonElement>("[data-models-add-provider]");
  await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
  trigger()!.click();
  await waitForSolid(() =>
    expect(page.querySelector("[data-models-catalog-search]")).not.toBeNull(),
  );
  return { page, ...harness };
}

it("allows read-only provider search without starting setup and closes it on access loss", async () => {
  onTestFinished(installDialogPolyfill());
  const { context, snapshot, gatewaySource, request } = createHarness("main");
  snapshot.hello!.auth = { role: "operator", scopes: ["operator.read"] };
  snapshot.hello!.features!.methods!.push("openclaw.setup.detect", "openclaw.setup.activate.start");
  gatewaySource.publish({ ...snapshot });
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, ...args) => {
    if (method === "config.get") {
      return {
        config: { agents: { defaults: { model: "example/existing" } } },
        hash: "configured",
        valid: true,
      };
    }
    if (method === "models.authStatus") {
      return {
        ts: 1,
        providers: [],
        providerCapabilities: ["anthropic", "openai"].map((id) =>
          capability(id, { quickApiKeySetup: true, apiKeySupported: true }),
        ),
      };
    }
    return original(method, ...args);
  });
  const page = appendPage(context);
  const open = () => page.querySelector<HTMLButtonElement>("[data-models-add-provider]");
  await waitForSolid(() =>
    expect(page.view.props.authStatus?.providerCapabilities).toHaveLength(2),
  );
  await waitForSolid(() => expect(open()?.disabled).toBe(false));
  expect(page.view.props.canMutate).toBe(false);
  expect(open()?.textContent).toBe("Browse providers");
  open()!.click();
  const catalog = () => page.querySelector<HTMLElement>("[data-models-catalog]");
  await waitForSolid(() =>
    expect(catalog()?.querySelectorAll("[data-models-catalog-provider]")).toHaveLength(2),
  );
  const search = catalog()!.querySelector<HTMLInputElement>("input[type=search]")!;
  expect(catalog()!.textContent).toContain("only admins can change them");
  expect(catalog()!.querySelector(".model-provider-catalog__refresh")).toBeNull();
  search.value = "anthropic";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await waitForSolid(() =>
    expect(catalog()?.querySelectorAll("[data-models-catalog-provider]")).toHaveLength(1),
  );
  const action = catalog()!.querySelector<HTMLButtonElement>(
    '[data-models-catalog-provider="account:anthropic"] button',
  )!;
  expect(action.disabled).toBe(true);
  action.click();
  await page.updateComplete;
  expect(page.querySelector("[data-models-key-dialog]")).toBeNull();
  expect(
    request.mock.calls
      .map(([method]) => method)
      .filter(
        (method) =>
          method.startsWith("openclaw.setup.") ||
          method === "models.authSetApiKey" ||
          method === "models.authLogin",
      ),
  ).toEqual([]);
  gatewaySource.publish({
    ...snapshot,
    hello: { ...snapshot.hello!, auth: { role: "operator", scopes: [] } },
  });
  await waitForSolid(() => expect(catalog()).toBeNull());
  expect(page.view.props.authStatus).toBeNull();
});

it.each([
  "configured",
  "discovered",
  "open early",
  "replace early",
  "submit early",
  "timeout early",
  "unavailable early",
  "error early",
  "rejected early",
  "confirm early",
  "disconnect early",
] as const)("distinguishes saving a key from cancellable verification: %s", async (scenario) => {
  const configured = scenario === "configured";
  const early = scenario.endsWith("early");
  const replace = scenario === "replace early";
  const failure = {
    "timeout early": "The check timed out.",
    "unavailable early": "The service is unavailable.",
    "error early": "The request failed.",
    "rejected early": "The key was refused.",
  };
  const failedCheck =
    scenario === "timeout early" ||
    scenario === "unavailable early" ||
    scenario === "error early" ||
    scenario === "rejected early";
  const saved = early && scenario !== "open early";
  let answers = 0;
  let attempts = 0;
  const scan = Promise.withResolvers<void>();
  onTestFinished(() => scan.resolve());
  if (!early) {
    scan.resolve();
  }
  onTestFinished(installDialogPolyfill());
  const verification = Promise.withResolvers<unknown>();
  onTestFinished(() => verification.resolve({ done: true, status: "cancelled" }));
  const harness = createHarness("main");
  harness.snapshot.hello!.features!.methods!.push(
    "openclaw.setup.detect",
    "openclaw.setup.activate.start",
  );
  const original = harness.request.getMockImplementation()!;
  harness.request.mockImplementation(async (method, ...args) => {
    if (method === "openclaw.setup.activate.start") {
      if (failedCheck && ++attempts === 2) {
        return {
          done: true,
          status: "done",
          modelActivation: { modelRef: "ollama-cloud/test-model" },
        };
      }
      return verification.promise;
    }
    if (method === "wizard.next" && scenario === "confirm early") {
      return ++answers === 1
        ? {
            done: false,
            status: "running",
            step: {
              id: "consent",
              type: "confirm",
              message: "Confirm this model",
              initialValue: true,
            },
          }
        : { done: true, status: "done", modelActivation: { modelRef: "ollama-cloud/test-model" } };
    }
    if (method === "models.authSetApiKey") {
      return {
        provider: "ollama-cloud",
        profileId: replace ? "ollama-cloud:configured" : "ollama-cloud:manual",
      };
    }
    if (method === "wizard.cancel") {
      return { status: "cancelled" };
    }
    if (method === "config.get" && configured) {
      return {
        config: { agents: { defaults: { model: "example/existing" } } },
        hash: "configured",
        valid: true,
      };
    }
    if (method === "models.authStatus") {
      return {
        ts: 1,
        providers: replace
          ? [
              {
                provider: "ollama-cloud",
                status: "static",
                apiKey: { source: "config" },
                profiles: [{ profileId: "ollama-cloud:other", type: "api_key", status: "static" }],
              },
            ]
          : [],
        providerCapabilities: [
          capability("ollama-cloud", {
            groupId: "ollama",
            quickApiKeyGroupLabel: "Ollama Cloud",
            quickApiKeySetup: true,
            apiKeySupported: true,
          }),
        ],
      };
    }
    if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
      await scan.promise;
      return {
        ...detection,
        manualProviders: [
          { id: "ollama-cloud", brandId: "ollama-cloud", label: "Ollama Cloud" },
          { id: "other", brandId: "ollama-cloud", label: "Another method" },
        ],
      };
    }
    return original(method, ...args);
  });
  const page = appendPage(harness.context);
  const open = () => page.querySelector<HTMLButtonElement>("[data-models-add-provider]");
  await waitForSolid(() => expect(open()?.disabled).toBe(false));
  open()!.click();
  const choice = (id: string) =>
    page.querySelector<HTMLButtonElement>(`[data-models-catalog-provider="${id}"] button`);
  await waitForSolid(() =>
    expect(choice(early ? "account:ollama" : "manual:other")?.disabled).toBe(false),
  );
  expect(page.view.props.modelRequired).toBe(!configured);
  const account = choice("account:ollama")!;
  const manual = choice("manual:ollama-cloud");
  if (!configured) {
    expect(manual).toBeNull();
    expect(account.getAttribute("aria-label")).toBe(
      replace ? "Connect: Ollama Cloud" : "Test & use: Ollama Cloud",
    );
    expect(account.disabled).toBe(false);
    account.click();
    if (replace) {
      const key = () => page.querySelector<HTMLButtonElement>("[data-models-login-api-key]");
      await waitForSolid(() => expect(key()?.disabled).toBe(false));
      key()!.click();
    }
    const form = early ? "[data-models-key-dialog]" : ".model-setup__manual";
    const input = () => page.querySelector<HTMLInputElement>(form + ' input[type="password"]');
    await waitForSolid(() => expect(input()?.disabled).toBe(false));
    input()!.value = "synthetic-test-value";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    if (replace) {
      const picker = page.querySelector<HTMLSelectElement>(form + " select")!;
      picker.value = "config";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await waitForSolid(() =>
        expect(page.querySelector(form + " .btn.primary")?.textContent).toBe("Replace API key"),
      );
    }
    if (scenario === "open early" || replace) {
      scan.resolve();
      await waitForSolid(() => expect(choice("manual:other")).not.toBeNull());
      expect(input()?.value).toBe("synthetic-test-value");
    }
    const submit = () => page.querySelector<HTMLButtonElement>(form + " .btn.primary");
    await waitForSolid(() => expect(submit()?.disabled).toBe(false));
    submit()!.click();
    const calls = (name: string) =>
      harness.request.mock.calls.filter(([method]) => method === name);
    await waitForSolid(() => expect(calls("openclaw.setup.activate.start")).toHaveLength(1));
    const params: unknown = calls("openclaw.setup.activate.start")[0]?.at(1);
    if (replace) {
      expect(calls("models.authSetApiKey")).toEqual([
        [
          "models.authSetApiKey",
          {
            provider: "ollama-cloud",
            agentId: "main",
            apiKey: "synthetic-test-value",
          },
        ],
      ]);
    }
    expect(params).toMatchObject({
      ...(saved
        ? {
            kind: replace
              ? "saved-auth:ollama-cloud%3Aconfigured"
              : "saved-auth:ollama-cloud%3Amanual",
          }
        : { kind: "api-key", authChoice: "ollama-cloud" }),
      agentId: "main",
      sessionId: expect.any(String),
    });
    const cancel = () =>
      page.querySelector<HTMLButtonElement>('.model-provider-flow__close[aria-label="Cancel"]');
    await waitForSolid(() => expect(cancel()?.disabled).toBe(false));
    if (failedCheck) {
      const active = () => page.querySelector("[data-models-key-dialog]");
      if (scenario === "error early") {
        verification.reject(new Error(failure[scenario]));
      } else {
        verification.resolve({
          done: true,
          status: "error",
          error: failure[scenario],
          activationRejection: {
            disposition: "rejected-before-promotion",
            status:
              scenario === "rejected early"
                ? "auth"
                : scenario === "timeout early"
                  ? "timeout"
                  : "unavailable",
          },
        });
      }
      if (scenario === "rejected early") {
        await waitForSolid(() =>
          expect(active()?.textContent).toContain("Check the key and its permissions."),
        );
        expect(input()?.disabled).toBe(false);
        expect(calls("models.authSetApiKey")).toHaveLength(1);
        expect(calls("openclaw.setup.activate.start")).toHaveLength(1);
        return;
      }
      await waitForSolid(() => expect(active()?.textContent).toContain("API key saved"));
      expect(page.view.props.messages.add?.kind).toBe("warning");
      expect(active()?.textContent).toContain(failure[scenario]);
      expect(input()?.value).toBeFalsy();
      expect(submit()?.textContent?.trim()).toBe("Test & use for this agent");
      expect(active()?.textContent).not.toContain("Test access");
      expect(submit()?.disabled).toBe(false);
      submit()!.click();
      await waitForSolid(() => expect(submit()?.textContent).toContain("Start a new chat"));
      await waitForSolid(() => expect(document.activeElement === submit()).toBe(true));
      expect(calls("models.authSetApiKey")).toHaveLength(1);
      expect(calls("openclaw.setup.activate.start")).toHaveLength(2);
      expect(calls("openclaw.setup.activate.start")[1]?.at(1)).toMatchObject({
        agentId: "main",
        kind: "saved-auth:ollama-cloud%3Amanual",
        sessionId: expect.any(String),
      });
      expect(calls("openclaw.setup.activate.start")[1]?.at(1)).not.toEqual(params);
      expect(calls("openclaw.setup.activate")).toHaveLength(0);
      return;
    }
    if (scenario === "confirm early") {
      verification.resolve({ done: false, status: "running" });
      await waitForSolid(() => expect(page.renderRoot.textContent).toContain("Confirm this model"));
      const confirm = () =>
        Array.from(page.querySelectorAll<HTMLButtonElement>("openclaw-modal-dialog button")).find(
          (b) => b.textContent?.trim() === "Yes",
        );
      await waitForSolid(() => expect(confirm()?.disabled).toBe(false));
      confirm()!.click();
      await waitForSolid(() => expect(calls("wizard.next")).toHaveLength(2));
      await waitForSolid(() =>
        expect(page.querySelector("[data-models-key-dialog] .btn.primary")?.textContent).toContain(
          "Start a new chat",
        ),
      );
      await waitForSolid(() => expect(document.activeElement === submit()).toBe(true));
      return;
    }
    if (scenario === "disconnect early") {
      harness.publishPhase("reconnecting");
      await page.updateComplete;
      harness.publishPhase("connected");
      await page.updateComplete;
      verification.resolve({
        done: true,
        status: "done",
        modelActivation: { modelRef: "ollama-cloud/retired" },
      });
      await waitForSolid(() => expect(cancel()).toBeNull());
      expect(page.view.props.addStartChat).toBeNull();
      expect(calls("openclaw.setup.activate.start")).toHaveLength(1);
      return;
    }
    cancel()!.click();
    await waitForSolid(() => expect(calls("wizard.cancel")).toHaveLength(1));
    if (!params || typeof params !== "object" || !("sessionId" in params)) {
      throw new Error("Verification did not start a wizard session");
    }
    expect(calls("wizard.cancel")[0]!.at(1)).toEqual({ sessionId: params.sessionId });
    verification.resolve({
      done: true,
      status: "done",
      modelActivation: { modelRef: "ollama-cloud/late" },
    });
    await waitForSolid(() =>
      expect(page.querySelector<HTMLElement>("[data-models-catalog]")?.hidden).toBe(false),
    );
    expect(calls("models.authSetApiKey")).toHaveLength(saved ? 1 : 0);
    expect(page.view.props.addStartChat).toBeNull();
    expect(calls("openclaw.setup.activate")).toHaveLength(0);
    expect(page.querySelector(".model-setup-success")).toBeNull();
    return;
  }
  expect(account.textContent).toBe("Save API key");
  expect(manual?.textContent).toBe("Test & use");
  expect(manual?.getAttribute("aria-label")).toBe("Test & use: Ollama Cloud");
  manual!.click();
  await waitForSolid(() =>
    expect(page.querySelector(".model-setup__manual .btn.primary")?.textContent).toBe(
      "Test & use for this agent",
    ),
  );
});

const localModel = {
  kind: "provider-auto:ollama" as const,
  brandId: "ollama",
  label: "Ollama",
  modelRef: "ollama/example",
  detail: "Installed",
  recommended: false,
  credentials: true,
};

it.each([
  "account methods",
  "failed sign-in",
  "failed sign-in footer",
  "failed sign-in Escape",
  "cancelled sign-in footer",
  "cancelled sign-in Escape",
])("returns from %s to the same filtered catalog and local results", async (step) => {
  const { page, request } = await openDetectedCatalog({ candidates: [localModel] });
  const catalog = page.querySelector<HTMLElement>("[data-models-catalog]")!;
  const search = catalog.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
  const local = Array.from(catalog.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (tab) => tab.textContent?.includes("Local models"),
  )!;
  local.click();
  search.value = "ollama";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await waitForSolid(() => expect(local.getAttribute("aria-selected")).toBe("true"));
  await waitForSolid(() =>
    expect(catalog.querySelector('[data-candidate-kind="provider-auto:ollama"]')).not.toBeNull(),
  );
  const result = catalog.querySelector('[data-candidate-kind="provider-auto:ollama"]');
  expect(result).not.toBeNull();
  catalog
    .querySelector<HTMLButtonElement>('[data-models-catalog-provider="account:ollama"] button')!
    .click();
  await waitForSolid(() =>
    expect(page.querySelector("[data-models-login-api-key]")).not.toBeNull(),
  );
  expect(catalog.hidden).toBe(true);
  expect(page.querySelector("[data-models-login-choice] button")).toBe(document.activeElement);
  if (step !== "account methods") {
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, ...args) => {
      if (method === "models.authLogin") {
        return {
          done: true,
          status: step.startsWith("cancelled") ? "cancelled" : "error",
          error: "Sign-in was declined",
        };
      }
      return original(method, ...args);
    });
    page.querySelector<HTMLButtonElement>("[data-models-login-choice] button")!.click();
    await waitForSolid(() =>
      expect(page.querySelector(".model-setup-wizard:not([hidden])")?.textContent).toContain(
        "Sign-in was declined",
      ),
    );
  }
  if (step.endsWith("footer")) {
    page.querySelector<HTMLButtonElement>(".model-setup-wizard__footer button")!.click();
  } else if (step.endsWith("Escape")) {
    page
      .querySelector("openclaw-modal-dialog")!
      .dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
  } else {
    page.querySelector<HTMLButtonElement>(".model-provider-flow__breadcrumbs button")!.click();
  }
  await waitForSolid(() => expect(catalog.hidden).toBe(false));
  expect(page.querySelector("[data-models-catalog]")).toBe(catalog);
  expect(page.querySelector("[data-models-catalog-search]")).toBe(search);
  expect(search.value).toBe("ollama");
  expect(local.getAttribute("aria-selected")).toBe("true");
  expect(catalog.querySelector('[data-candidate-kind="provider-auto:ollama"]')).toBe(result);
  expect(page.querySelector("[data-models-login-api-key]")).toBeNull();
});

const dismissals = ["Back", "footer", "Escape", "outer", "Back to Models"] as const;
const terminalStates = [
  "success",
  "error",
  "Gateway cancelled",
  "user cancelled",
  "timeout",
  "disconnect",
] as const;
const catalogPaths = [
  "account methods",
  "sign-in",
  "unsubmitted key",
  "manual key",
  "local setup",
  "detected model",
] as const;

it.each(
  catalogPaths.flatMap((surface) =>
    terminalStates.flatMap((outcome) => {
      if (
        (surface === "account methods" || surface === "unsubmitted key") &&
        outcome !== "user cancelled" &&
        outcome !== "disconnect"
      ) {
        return [];
      }
      const verified =
        (surface === "manual key" || surface === "detected model") && outcome === "success";
      return dismissals
        .filter((dismissal) => {
          if (dismissal === "Back to Models") {
            return verified;
          }
          if (
            dismissal === "footer" &&
            (surface === "account methods" || surface === "unsubmitted key" || verified)
          ) {
            return false;
          }
          return !(surface === "local setup" && outcome === "success" && dismissal !== "Back");
        })
        .map((dismissal) => ({ surface, outcome, dismissal }));
    }),
  ),
)(
  "returns to the requested surface for $surface / $outcome / $dismissal",
  async ({ surface, outcome, dismissal }) => {
    onTestFinished(installDialogPolyfill());
    const { page, request, publishPhase } = await openDetectedCatalog({
      candidates: [localModel],
      prepareOptions: [{ id: "llama-cpp", brandId: "llama-cpp", label: "Ollama local setup" }],
      manualProviders: [{ id: "other", brandId: "ollama", label: "Ollama manual" }],
    });
    const original = request.getMockImplementation()!;
    const active = outcome === "user cancelled" || outcome === "disconnect";
    request.mockImplementation(async (method, ...args) => {
      if (
        [
          "models.authLogin",
          "openclaw.setup.activate.start",
          "openclaw.setup.prepare.start",
        ].includes(method)
      ) {
        if (active) {
          return { done: false, status: "running" };
        }
        if (outcome === "success") {
          return {
            done: true,
            status: "done",
            preparedModelRef: localModel.modelRef,
            modelActivation: { modelRef: localModel.modelRef },
          };
        }
        return {
          done: true,
          status: outcome === "Gateway cancelled" ? "cancelled" : "error",
          error: outcome,
          activationRejection: {
            disposition: "rejected-before-promotion",
            status: outcome === "timeout" ? "timeout" : "auth",
          },
        };
      }
      if (method === "wizard.next") {
        return {
          done: false,
          status: "running",
          step: { id: "verify", type: "text", executor: "client", message: "Confirm this account" },
        };
      }
      if (method === "wizard.cancel" || method === "wizard.status") {
        return { done: true, status: "cancelled" };
      }
      return original(method, ...args);
    });
    const catalog = page.querySelector<HTMLElement>("[data-models-catalog]")!;
    const search = catalog.querySelector<HTMLInputElement>("input[type=search]")!;
    const local = Array.from(catalog.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent === "Local models",
    )!;
    local.click();
    search.value = "ollama";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() => expect(local.getAttribute("aria-selected")).toBe("true"));
    const selector =
      surface === "detected model"
        ? 'button[data-candidate-kind="provider-auto:ollama"]'
        : surface === "local setup"
          ? 'button[data-prepare-choice="llama-cpp"]'
          : surface === "manual key" || surface === "unsubmitted key"
            ? '[data-models-catalog-provider="manual:other"] button'
            : '[data-models-catalog-provider="account:ollama"] button';
    const trigger = () => catalog.querySelector<HTMLButtonElement>(selector);
    await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
    trigger()!.focus();
    trigger()!.click();
    const click = async (action: string) => {
      const button = () => page.querySelector<HTMLButtonElement>(action);
      await waitForSolid(() => expect(button()?.disabled).toBe(false));
      button()!.click();
    };
    if (surface === "sign-in") {
      await click("[data-models-login-choice] button");
    }
    const manualInput = () =>
      page.querySelector<HTMLInputElement>('.model-setup__manual input[type="password"]');
    if (surface === "manual key") {
      await waitForSolid(() => expect(manualInput()?.disabled).toBe(false));
      const field = manualInput()!;
      field.value = "synthetic-manual-draft";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await click(".model-setup__manual .btn.primary");
      await waitForSolid(() =>
        expect(request).toHaveBeenCalledWith(
          "openclaw.setup.activate.start",
          expect.objectContaining({
            kind: "api-key",
            authChoice: "other",
            apiKey: "synthetic-manual-draft",
          }),
          expect.anything(),
        ),
      );
    }
    if (surface === "local setup" && outcome === "success") {
      await waitForSolid(() =>
        expect(
          request.mock.calls.some(([method]) => method === "openclaw.setup.prepare.start"),
        ).toBe(true),
      );
    } else {
      await waitForSolid(() => expect(catalog.hidden).toBe(true));
      if (surface !== "account methods" && surface !== "unsubmitted key") {
        await waitForSolid(() =>
          expect(
            page.querySelector(
              active
                ? ".wizard-step__form"
                : outcome === "success"
                  ? ".model-setup-wizard__success, .model-setup-success"
                  : ".model-setup-wizard [role=alert]",
            ),
          ).not.toBeNull(),
        );
      }
      if (outcome === "disconnect") {
        publishPhase("reconnecting");
        await page.updateComplete;
        publishPhase("connected");
        await page.updateComplete;
        if (surface === "unsubmitted key") {
          await waitForSolid(() =>
            expect(
              page.querySelector('.model-setup__manual input[type="password"]'),
            ).not.toBeNull(),
          );
        } else if (surface !== "account methods") {
          await waitForSolid(() =>
            expect(request.mock.calls.filter(([m]) => m === "wizard.next").length).toBeGreaterThan(
              1,
            ),
          );
          await waitForSolid(() => expect(page.querySelector(".wizard-step__form")).not.toBeNull());
          expect(
            request.mock.calls.filter(
              ([m]) =>
                m === "models.authLogin" ||
                m === "openclaw.setup.activate.start" ||
                m === "openclaw.setup.prepare.start",
            ),
          ).toHaveLength(1);
        }
      }
      if (dismissal === "Back to Models") {
        const scans = () =>
          request.mock.calls.filter(([m]) => m === "openclaw.setup.detect").length;
        const before = scans();
        expect(page.querySelector(".model-setup-success .btn.primary")?.textContent?.trim()).toBe(
          "Back to Models",
        );
        await click(".model-setup-success .btn.primary");
        await waitForSolid(() => expect(page.querySelector("openclaw-modal-dialog")).toBeNull());
        expect(page.querySelector<HTMLButtonElement>("[data-models-add-provider]")?.disabled).toBe(
          false,
        );
        expect(scans()).toBe(before);
        return;
      }
      if (dismissal === "Escape") {
        page
          .querySelector("openclaw-modal-dialog")!
          .dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
      } else {
        await click(
          dismissal === "Back"
            ? ".model-provider-flow__breadcrumbs button"
            : dismissal === "outer"
              ? ".model-provider-flow__close"
              : ".model-setup-wizard__footer button, openclaw-modal-actions button:not(.primary)",
        );
      }
    }
    if (surface === "manual key") {
      expect(
        request.mock.calls.filter(([name]) => name === "openclaw.setup.activate.start"),
      ).toHaveLength(1);
      if (
        outcome !== "success" &&
        (dismissal === "footer" || (dismissal === "Escape" && !active))
      ) {
        await waitForSolid(() => expect(manualInput()?.value).toBe("synthetic-manual-draft"));
        expect(search.value).toBe("ollama");
        expect(local.getAttribute("aria-selected")).toBe("true");
        await click(".model-provider-flow__breadcrumbs button");
      }
    }
    await waitForSolid(() =>
      expect(page.querySelector<HTMLElement>("[data-models-catalog]")?.hidden).toBe(false),
    );
    expect(page.querySelector("[data-models-catalog]")).toBe(catalog);
    expect(search.value).toBe("ollama");
    expect(local.getAttribute("aria-selected")).toBe("true");
    expect(page.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
    await waitForSolid(() => expect(document.activeElement === trigger()).toBe(true));
  },
);

it.each([
  [false, "Verify this saved sign-in to use it.", "Sign-in needed"],
  [
    true,
    "Saved but inactive. Test this sign-in again, then choose whether to activate it.",
    "Detected",
  ],
] as const)(
  "shows saved credential recovery before testing (credentials: %s)",
  async (credentials, detail, status) => {
    const { page, request } = await openDetectedCatalog({
      candidates: [
        {
          ...localModel,
          kind: "saved-auth:ollama",
          label: "Saved Ollama sign-in",
          credentials,
          detail,
        },
      ],
    });
    const row = () =>
      page.querySelector(
        '[data-models-catalog-provider="candidate:saved-auth:ollama:ollama/example"]',
      );
    await waitForSolid(() => expect(row()?.textContent).toContain(localModel.modelRef));
    expect(row()?.textContent).toContain(status);
    expect(row()?.textContent).toContain(detail);
    expect(row()?.querySelector("button")?.disabled).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "openclaw.setup.activate.start")).toBe(
      false,
    );
  },
);

it.each(["Settings", "first run", "configured setup assistant"])(
  "uses the same local filter, retry and clean reopen in %s",
  async (entry) => {
    onTestFinished(installDialogPolyfill());
    const harness = createHarness("main");
    harness.snapshot.hello!.features!.methods!.push(
      "openclaw.setup.detect",
      "openclaw.setup.prepare.start",
    );
    const original = harness.request.getMockImplementation()!;
    let attempts = 0;
    const configured = entry === "configured setup assistant";
    harness.request.mockImplementation(async (method, ...args) => {
      if (method === "openclaw.setup.options") {
        return detection;
      }
      if (method !== "openclaw.setup.detect") {
        return original(method, ...args);
      }
      if (++attempts === 1) {
        throw new Error("Local scan failed");
      }
      return {
        ...detection,
        setupComplete: configured,
        ...(configured ? { configuredModel: "example/model", utilityModel: "ollama/setup" } : {}),
        prepareOptions: [{ id: "llama-app", brandId: "llama-app", label: "Llama.app" }],
      };
    });
    const { container } = mountSolid(
      () => (
        <ModelProvidersPage
          routeData={{
            ...createEmptyModelProvidersRouteData(harness.context),
            firstRun: entry === "first run",
          }}
        />
      ),
      { wrapper: createSolidApplicationContextProvider(harness.context).wrapper },
    );
    const open = async () => {
      const trigger = () =>
        container.querySelector<HTMLButtonElement>("[data-models-add-provider]");
      await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
      trigger()!.focus();
      trigger()!.click();
      await waitForSolid(() =>
        expect(container.querySelector<HTMLElement>("[data-models-catalog]")?.hidden).toBe(false),
      );
      return container.querySelector<HTMLElement>("[data-models-catalog]")!;
    };
    const catalog = await open();
    const local = Array.from(catalog.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent === "Local models",
    )!;
    local.click();
    const search = catalog.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = "llama";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const retry = () => catalog.querySelector<HTMLButtonElement>('[role="alert"] button');
    await waitForSolid(() => expect(retry()?.disabled).toBe(false));
    expect(retry()?.getAttribute("aria-label")).toBe("Retry: Local models");
    retry()!.click();
    await waitForSolid(() =>
      expect(catalog.querySelector('[data-prepare-choice="llama-app"]')).not.toBeNull(),
    );
    expect(local.getAttribute("aria-selected")).toBe("true");
    expect(search.value).toBe("llama");
    expect(catalog.querySelector('[data-models-catalog-provider^="account:"]')).toBeNull();
    expect(attempts).toBe(2);
    catalog.querySelector<HTMLButtonElement>(".oc-dialog__close")!.click();
    await waitForSolid(() => expect(container.querySelector("openclaw-modal-dialog")).toBeNull());
    const reopened = await open();
    expect(reopened.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
    expect(reopened.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      "All providers",
    );
    await waitForSolid(() =>
      expect(
        reopened.querySelector('[data-models-catalog-provider="account:anthropic"]'),
      ).not.toBeNull(),
    );
    if (configured) {
      await waitForSolid(() =>
        expect(reopened.querySelector(".model-setup__utility")?.textContent).toContain(
          "ollama/setup",
        ),
      );
    }
  },
);

it("retries account inventory inside the catalog without losing local results or search", async () => {
  const { page } = await openDetectedCatalog({ candidates: [localModel] }, true);
  const catalog = page.querySelector<HTMLElement>("[data-models-catalog]")!;
  const search = catalog.querySelector<HTMLInputElement>("[data-models-catalog-search]")!;
  const searchFor = (query: string) => {
    search.value = query;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const local = () => catalog.querySelector('[data-candidate-kind="provider-auto:ollama"]');
  const retry = () =>
    Array.from(catalog.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Retry",
    );
  await waitForSolid(() => expect(local()).not.toBeNull());
  await waitForSolid(() => expect(retry()?.disabled).toBe(false));
  expect(retry()?.getAttribute("aria-label")).toBe("Retry: Providers");
  expect(catalog.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn’t load model settings",
  );
  searchFor("nothing-matches");
  await waitForSolid(() => expect(local()).toBeNull());
  expect(catalog.textContent).not.toContain("No providers match your search.");
  searchFor("ollama");
  await waitForSolid(() => expect(local()).not.toBeNull());
  retry()!.click();
  await waitForSolid(() =>
    expect(catalog.querySelector('[data-models-catalog-provider="account:ollama"]')).not.toBeNull(),
  );
  expect(retry()).toBeUndefined();
  expect(local()).not.toBeNull();
  expect(search.value).toBe("ollama");
});

it("hides the configured primary and its aliases while keeping saved sign-ins", async () => {
  const { page } = await openDetectedCatalog({
    configuredModel: localModel.modelRef,
    candidates: [
      { ...localModel, kind: "existing-model", label: "Current model" },
      localModel,
      { ...localModel, kind: "saved-auth:ollama", label: "Saved Ollama sign-in" },
    ],
  });
  const choices = () =>
    Array.from(
      page.querySelectorAll("[data-models-catalog] button[data-candidate-kind]"),
      (button) => button.getAttribute("data-candidate-kind"),
    );
  await waitForSolid(() => expect(choices()).toContain("saved-auth:ollama"));
  expect(choices()).toEqual(["saved-auth:ollama"]);
});

it.each(["utilityModel", "setupModel"] as const)(
  "keeps %s available to open and repair from the catalog",
  async (field) => {
    const { page, context, request } = await openDetectedCatalog({
      [field]: localModel.modelRef,
      candidates: [{ ...localModel, modelTarget: "utility" }],
    });
    const utility = () => page.querySelector("[data-models-catalog] .model-setup__utility");
    await waitForSolid(() => expect(utility()?.textContent).toContain(localModel.modelRef));
    const controls = Array.from(utility()!.querySelectorAll("button"));
    expect(page.querySelector('[data-candidate-kind="provider-auto:ollama"]')).toBeNull();
    controls.find((button) => button.textContent?.includes("Open setup agent"))!.click();
    expect(context.navigate).toHaveBeenCalledWith("custodian", { search: "?onboarding=1" });
    controls.find((button) => button.textContent?.includes("Recheck & repair"))!.click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "openclaw.setup.activate.start",
        expect.objectContaining({
          kind: localModel.kind,
          modelRef: localModel.modelRef,
          modelTarget: "utility",
        }),
        expect.anything(),
      ),
    );
  },
);

it.each([
  [false, "Test & use for this agent"],
  [true, "Use for setup"],
] as const)("names the activation target before acting (utility: %s)", async (utility, label) => {
  const { page, request } = await openDetectedCatalog({
    candidates: [utility ? { ...localModel, modelTarget: "utility" } : localModel],
  });
  const button = () =>
    page.querySelector<HTMLButtonElement>('button[data-candidate-kind="provider-auto:ollama"]');
  await waitForSolid(() => expect(button()?.disabled).toBe(false));
  const row = button()!.closest("[data-models-catalog-provider]");
  expect(row?.querySelector(".model-setup__chip")?.textContent).toBe(
    utility ? "Setup & utility" : "Account ready",
  );
  expect(row?.textContent).toContain("Installed");
  if (utility) {
    expect(row?.textContent).toContain("Other sessions need a primary model.");
  }
  expect(button()!.textContent?.trim()).toBe(label);
  expect(button()!.getAttribute("aria-label")).toContain(label);
  expect(button()!.getAttribute("aria-label")).toContain(localModel.modelRef);
  expect(request.mock.calls.some(([method]) => method === "openclaw.setup.activate.start")).toBe(
    false,
  );
  button()!.click();
  await waitForSolid(() =>
    expect(
      request.mock.calls.filter(([method]) => method === "openclaw.setup.activate.start"),
    ).toHaveLength(1),
  );
});

it("keeps visible account slots when a local setup choice arrives", async () => {
  const { request, context, snapshot } = createHarness("main");
  const scan = Promise.withResolvers<typeof detection>();
  snapshot.hello!.features!.methods!.push("openclaw.setup.detect", "openclaw.setup.prepare.start");
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, ...args) => {
    if (method === "models.authStatus") {
      return {
        ts: 1,
        providers: [],
        providerCapabilities: [
          "openai",
          "anthropic",
          "google",
          "openrouter",
          "github-copilot",
          "xai",
          "deepseek",
          "zeta",
          "gamma",
          "epsilon",
        ].map((id) => capability(id, { quickApiKeySetup: true })),
      };
    }
    if (method === "openclaw.setup.detect") {
      return scan.promise;
    }
    if (method === "openclaw.setup.options") {
      return detection;
    }
    return original(method, ...args);
  });
  const page = appendPage(context);
  const trigger = () => page.querySelector<HTMLButtonElement>("[data-models-add-provider]");
  await waitForSolid(() => expect(trigger()?.disabled).toBe(false));
  trigger()!.click();
  const slots = () =>
    [...page.querySelectorAll("[data-models-catalog-provider]")].map((row) =>
      row.getAttribute("data-models-catalog-provider"),
    );
  await waitForSolid(() => expect(slots()).toHaveLength(10));
  const before = slots();
  scan.resolve({
    ...detection,
    prepareOptions: [
      { id: "ollama", brandId: "ollama", label: "Ollama", actionLabel: "Check & set up" },
    ],
  });
  await waitForSolid(() =>
    expect(page.querySelector('button[data-prepare-choice="ollama"]')).not.toBeNull(),
  );
  expect(slots().slice(0, before.length)).toEqual(before);
  expect(page.querySelector('button[data-prepare-choice="ollama"]')?.textContent).toBe(
    "Check & set up",
  );
});
