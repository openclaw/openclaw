/* @vitest-environment jsdom */
import { expect, it, onTestFinished } from "vitest";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { persistFirstRunActivationReceipt } from "../model-setup/first-run-activation-receipt.ts";
import { useFirstRunFixtures } from "../model-setup/model-setup-first-run.test-support.ts";
import { createModelProviders } from "./model-providers-controller.ts";
import {
  createHarness,
  createEmptyModelProvidersRouteData,
} from "./model-providers-page.test-support.tsx";
import { ModelProvidersContent, ModelProvidersPage } from "./model-providers-page.tsx";

useFirstRunFixtures("synthetic-models-recovery-fixture");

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

it("keeps the first-run provider trigger focused after terminal recovery and closing", async () => {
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
  page.container.querySelector<HTMLButtonElement>("openclaw-modal-actions button")!.click();
  await waitForSolid(() =>
    expect(
      page.container.querySelector('.model-setup__manual input[type="password"]'),
    ).not.toBeNull(),
  );
  page.container.querySelector<HTMLButtonElement>(".model-provider-flow__close")!.click();
  await waitForSolid(() =>
    expect(page.container.querySelector("openclaw-modal-dialog")).toBeNull(),
  );
  expect(page.container.querySelector("[data-models-add-provider]")).toBe(trigger);
  await waitForSolid(() => expect(document.activeElement).toBe(trigger));
});

it.each(["summary", "restored"] as const)(
  "shows the shared first-run wizard for %s entry",
  async (entry) => {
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
    if (entry === "summary") {
      await waitForSolid(() =>
        expect(
          page.container.querySelector('[data-candidate-kind="provider-auto:ollama"] button'),
        ).not.toBeNull(),
      );
      page.container
        .querySelector<HTMLButtonElement>('[data-candidate-kind="provider-auto:ollama"] button')!
        .click();
    }
    await waitForSolid(() => expect(page.container.textContent).toContain("Review selected model"));
    expect(page.container.querySelectorAll("openclaw-modal-dialog")).toHaveLength(1);
    expect(page.container.querySelector("[data-models-catalog]")).toBeNull();
    expect(
      harness.request.mock.calls.filter(([method]) => method === "openclaw.setup.auth.start"),
    ).toHaveLength(0);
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
    if (!connected) {
      expect(page.container.querySelector('[data-provider-id="openai"]')?.textContent).toContain(
        "Test access",
      );
    }
  },
);
