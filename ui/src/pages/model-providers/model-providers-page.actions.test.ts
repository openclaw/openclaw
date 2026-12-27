/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { ModelsProbeResult } from "../../api/types.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createApiKeyProviderData,
  createAuthStatus,
  createHarness,
  drainPageUpdates,
  expandProvider,
  modelPicker,
  requestCount,
  saveKey,
  unmountPage,
  waitForProviders,
  type ModelProvidersPageTestElement,
} from "./model-providers-page.test-support.tsx";

const keyInput = (page: ModelProvidersPageTestElement) =>
  page.querySelector<HTMLInputElement>(".model-providers__inline-form input");
const keyButton = (page: ModelProvidersPageTestElement) =>
  page.querySelector<HTMLButtonElement>(".model-providers__inline-form .btn.primary")!;
const primaryButton = (page: ModelProvidersPageTestElement) =>
  modelPicker(page, "primary").querySelector<HTMLButtonElement>(".picker-select__trigger");

useMockCleanup({ clearBody: true });

describe("ModelProvidersPage mutation presentation", () => {
  it("keeps a held API-key save visible, preserves its failed draft, and permits retry", async () => {
    const { context, request } = createHarness("main");
    const pending = deferred<unknown>();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.authSetApiKey" ? pending.promise : original(method),
    );
    const page = appendPage(context);
    await waitForProviders(page);
    await saveKey(page, "synthetic-api-key");

    await waitForSolid(() => {
      expect(requestCount(request, "models.authSetApiKey")).toBe(1);
      expect(keyInput(page)?.disabled).toBe(true);
      expect(keyButton(page).textContent).toContain("Saving");
    });
    keyButton(page).click();
    expect(requestCount(request, "models.authSetApiKey")).toBe(1);

    pending.reject(new Error("Synthetic credential rejection"));
    await waitForSolid(() => {
      expect(page.renderRoot.textContent).toContain("Synthetic credential rejection");
      expect(keyInput(page)).toMatchObject({ value: "synthetic-api-key", disabled: false });
    });

    request.mockImplementation(async (method) =>
      method === "models.authSetApiKey" ? {} : original(method),
    );
    keyButton(page).click();
    await waitForSolid(() =>
      expect(page.querySelector(".model-providers__inline-form")).toBeNull(),
    );
    expect(requestCount(request, "models.authSetApiKey")).toBe(2);
  });

  it("keeps the newer Test access result when an older saved-key check finishes last", async () => {
    const { context, request } = createHarness("main");
    const savedCheck = deferred<ModelsProbeResult>();
    const originalRequest = request.getMockImplementation()!;
    let checks = 0;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [{ id: "test-model", name: "Test model", provider: "openai", available: true }],
          providerOutcomes: [{ provider: "openai", status: "ready" }],
        };
      }
      if (method === "models.authStatus") {
        return createApiKeyProviderData().authStatus;
      }
      if (method === "models.authSetApiKey") {
        return { provider: "openai", profileId: "openai:key" };
      }
      if (method === "models.probe") {
        return ++checks === 1
          ? savedCheck.promise
          : { provider: "openai", status: "billing", results: [] };
      }
      return originalRequest(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    await saveKey(page, "synthetic-replacement");
    await waitForSolid(() => expect(checks).toBe(1));
    const row = await expandProvider(page, "openai");
    row.querySelector<HTMLButtonElement>('button[aria-label="Test access: OpenAI"]')!.click();
    const badge = () => row.querySelector(".provider-row__status")?.textContent;
    await waitForSolid(() => expect(badge()).toBe("Billing problem"));

    savedCheck.resolve({ provider: "openai", status: "ok", results: [] });
    await waitForSolid(() => expect(page.view.props.busy["key:openai"]).toBeUndefined());
    expect(badge()).toBe("Billing problem");
    expect(row.textContent).toContain("API key saved.");
    expect(row.textContent).not.toContain("API key saved and verified.");
  });

  it("keeps defaults editable during a write and restores the saved selection on failure", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) =>
      method === "models.list"
        ? {
            models: [
              { id: "synthetic-model", provider: "openai", name: "Synthetic", available: true },
            ],
          }
        : original(method),
    );
    const page = appendPage(context);
    await waitForProviders(page);
    const moreSettings = page.querySelector<HTMLButtonElement>("[data-models-more-settings]")!;
    if (moreSettings.getAttribute("aria-expanded") !== "true") {
      moreSettings.click();
      await page.updateComplete;
    }
    const previous = page.view.props.defaultModels.primary;
    const pending = deferred<boolean>();
    runtimeConfig.patch.mockImplementationOnce(() => pending.promise);
    const behaviorDefaults = [
      ...page.querySelectorAll<HTMLInputElement>(
        '.settings-segmented__input[type="radio"][value=""]',
      ),
    ];
    expect(behaviorDefaults).toHaveLength(2);

    page.view.props.onPrimaryChange("openai/synthetic-model");
    await waitForSolid(() => {
      expect(runtimeConfig.patch).toHaveBeenCalledTimes(1);
      expect(primaryButton(page)?.disabled).toBe(false);
      expect(behaviorDefaults.every((input) => !input.disabled)).toBe(true);
    });
    expect(page.view.props.defaultModels.primary).toBe("openai/synthetic-model");

    pending.reject(new Error("Synthetic defaults rejection"));
    await waitForSolid(() => {
      expect(page.view.props.defaultModels.primary).toBe(previous);
      expect(page.renderRoot.textContent).toContain("Synthetic defaults rejection");
      expect(primaryButton(page)?.disabled).toBe(false);
      expect(behaviorDefaults.every((input) => !input.disabled)).toBe(true);
    });
  });

  it("saves the newest default chosen while an earlier save is running", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: "openai/synthetic-model",
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: "hash",
          valid: true,
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    const groups = page.querySelectorAll<HTMLElement>(
      '.model-providers__defaults [role="radiogroup"]',
    );
    expect(groups).toHaveLength(2);
    const thinkingGroup = groups[0]!;
    const high = thinkingGroup.querySelector<HTMLInputElement>('input[value="high"]')!;
    const medium = thinkingGroup.querySelector<HTMLInputElement>('input[value="medium"]')!;

    const firstSave = deferred<boolean>();
    const secondSave = deferred<boolean>();
    runtimeConfig.patch
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);

    high.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(1));
    expect(medium.disabled).toBe(false);

    medium.click();
    flush();
    expect(page.view.props.thinkingLevel).toBe("medium");
    expect(runtimeConfig.patch).toHaveBeenCalledTimes(1);

    firstSave.resolve(true);
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(context.runtimeConfig.patch).mock.calls[1]?.[0].raw).toMatchObject({
      agents: { defaults: { thinkingDefault: "medium" } },
    });

    secondSave.resolve(true);
    await drainPageUpdates(page);
    expect(runtimeConfig.patch).toHaveBeenCalledTimes(2);
  });

  it("sends a newer default choice once after a rejected save, and restores only if that fails too", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: "openai/synthetic-model",
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: "hash",
          valid: true,
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);
    const groups = page.querySelectorAll<HTMLElement>(
      '.model-providers__defaults [role="radiogroup"]',
    );
    expect(groups).toHaveLength(2);
    const thinkingGroup = groups[0]!;
    const high = thinkingGroup.querySelector<HTMLInputElement>('input[value="high"]')!;
    const medium = thinkingGroup.querySelector<HTMLInputElement>('input[value="medium"]')!;

    const firstSave = deferred<boolean>();
    const secondSave = deferred<boolean>();
    runtimeConfig.patch
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);

    high.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(1));
    medium.click();
    flush();
    expect(page.view.props.thinkingLevel).toBe("medium");

    firstSave.reject(new Error("First effort rejection"));
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(context.runtimeConfig.patch).mock.calls[1]?.[0].raw).toMatchObject({
      agents: { defaults: { thinkingDefault: "medium" } },
    });
    expect(page.renderRoot.textContent).not.toContain("First effort rejection");
    expect(page.view.props.thinkingLevel).toBe("medium");

    secondSave.reject(new Error("Second effort rejection"));
    await waitForSolid(() => {
      expect(page.view.props.thinkingLevel).toBe("low");
      expect(page.renderRoot.textContent).toContain("Second effort rejection");
    });
    await drainPageUpdates(page);
    expect(runtimeConfig.patch).toHaveBeenCalledTimes(2);
  });

  it("drops a rejected model change when sending a newer valid effort choice", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "good-model",
              provider: "openai",
              name: "Good",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "high" }],
            },
            {
              id: "bad-model",
              provider: "openai",
              name: "Bad",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: "openai/good-model",
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: "hash",
          valid: true,
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);

    const firstSave = deferred<boolean>();
    const secondSave = deferred<boolean>();
    runtimeConfig.patch
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);

    page.view.props.onPrimaryChange("openai/bad-model");
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(1));

    const high = page.querySelector<HTMLInputElement>(
      '.model-providers__defaults [role="radiogroup"] input[value="high"]',
    )!;
    high.click();
    flush();

    firstSave.reject(new Error("Invalid primary model"));
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(context.runtimeConfig.patch).mock.calls[1]?.[0].raw).toMatchObject({
      agents: { defaults: { model: "openai/good-model", thinkingDefault: "high" } },
    });
    expect(page.view.props.defaultModels.primary).toBe("openai/good-model");
    expect(page.view.props.thinkingLevel).toBe("high");

    secondSave.resolve(true);
    await drainPageUpdates(page);
    expect(runtimeConfig.patch).toHaveBeenCalledTimes(2);
  });

  it("recovers a queued default choice after a same-Gateway reconnect", async () => {
    const { context, runtimeConfig, request, publishPhase } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: "openai/synthetic-model",
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: "hash",
          valid: true,
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);

    const firstSave = deferred<boolean>();
    const secondSave = deferred<boolean>();
    runtimeConfig.patch
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);

    const high = page.querySelector<HTMLInputElement>(
      '.model-providers__defaults [role="radiogroup"] input[value="high"]',
    )!;
    const medium = page.querySelector<HTMLInputElement>(
      '.model-providers__defaults [role="radiogroup"] input[value="medium"]',
    )!;

    high.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(1));
    medium.click();
    flush();

    publishPhase("reconnecting");
    firstSave.resolve(false);
    publishPhase("connected");

    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(context.runtimeConfig.patch).mock.calls[1]?.[0].raw).toMatchObject({
      agents: { defaults: { thinkingDefault: "medium" } },
    });
    secondSave.resolve(true);
    await drainPageUpdates(page);
  });

  it("keeps shared config coordinator status and Retry tied to the latest pending choice", async () => {
    const { context, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    const patchCalls: unknown[] = [];
    const firstPatch = deferred<unknown>();
    const secondPatch = deferred<unknown>();
    request.mockImplementation(async (method, params, options) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        const config = {
          agents: {
            defaults: {
              model: "openai/synthetic-model",
              thinkingDefault: "low",
              fastModeDefault: "auto",
            },
          },
        };
        return {
          config,
          raw: JSON.stringify(config),
          exists: true,
          hash: "hash-1",
          valid: true,
        };
      }
      if (method === "config.patch") {
        (options as { onSent?: (id: string) => void } | undefined)?.onSent?.(
          `req-${patchCalls.length + 1}`,
        );
        patchCalls.push(params);
        if (patchCalls.length === 1) {
          return firstPatch.promise;
        }
        if (patchCalls.length === 2) {
          return secondPatch.promise;
        }
        return {
          ok: true,
          hash: "hash-2",
          config: {
            agents: {
              defaults: {
                model: "openai/synthetic-model",
                thinkingDefault: "medium",
                fastModeDefault: "auto",
              },
            },
          },
        };
      }
      return original(method);
    });
    // Use the real RuntimeConfigCapability.patch implementation instead of the harness stub.
    const { createRuntimeConfigCapability } =
      await import("../../lib/config/runtime-config-capability.ts");
    const liveConfig = createRuntimeConfigCapability(context.gateway);
    (context as { runtimeConfig: unknown }).runtimeConfig = liveConfig;

    try {
      const page = appendPage(context);
      await waitForProviders(page);

      const high = page.querySelector<HTMLInputElement>(
        '.model-providers__defaults [role="radiogroup"] input[value="high"]',
      )!;
      const medium = page.querySelector<HTMLInputElement>(
        '.model-providers__defaults [role="radiogroup"] input[value="medium"]',
      )!;

      high.click();
      await waitForSolid(() => expect(patchCalls).toHaveLength(1));

      medium.click();
      flush();

      firstPatch.reject(new Error("Superseded high rejection"));
      await waitForSolid(() => expect(patchCalls).toHaveLength(2));
      expect(liveConfig.state.lastError).toBeNull();
      expect(liveConfig.state.configAutoSaveStatus).toBe("saving");
      expect(JSON.parse(String((patchCalls[1] as { raw: string }).raw))).toMatchObject({
        agents: { defaults: { thinkingDefault: "medium" } },
      });

      secondPatch.reject(new Error("Latest medium rejection"));
      await waitForSolid(() => {
        expect(liveConfig.state.lastError).toContain("Latest medium rejection");
        expect(page.view.props.thinkingLevel).toBe("low");
      });

      await liveConfig.retry();
      await waitForSolid(() => expect(patchCalls).toHaveLength(3));
      expect(JSON.parse(String((patchCalls[2] as { raw: string }).raw))).toMatchObject({
        agents: { defaults: { thinkingDefault: "medium" } },
      });
      // After a successful shared sidebar Retry, the inline Models error is cleared.
      await waitForSolid(() => {
        expect(page.view.props.messages.defaults).toBeUndefined();
      });
    } finally {
      liveConfig.dispose();
    }
  });

  it("preserves configRecoveryError for a partially published write and discards queued edits on Discard changes", async () => {
    const { context, request } = createHarness("main");
    const { GatewayRequestError } = await import("../../api/gateway.ts");
    const { createRuntimeConfigCapability } =
      await import("../../lib/config/runtime-config-capability.ts");
    const original = request.getMockImplementation()!;
    const patchCalls: unknown[] = [];
    const firstPatch = deferred<unknown>();
    request.mockImplementation(async (method, params, options) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        const config = {
          agents: {
            defaults: {
              model: "openai/synthetic-model",
              thinkingDefault: "low",
              fastModeDefault: "auto",
            },
          },
        };
        return {
          config,
          raw: JSON.stringify(config),
          exists: true,
          hash: "hash-1",
          valid: true,
        };
      }
      if (method === "config.patch") {
        (options as { onSent?: (id: string) => void } | undefined)?.onSent?.(
          `req-${patchCalls.length + 1}`,
        );
        patchCalls.push(params);
        return firstPatch.promise;
      }
      return original(method);
    });
    const liveConfig = createRuntimeConfigCapability(context.gateway);
    (context as { runtimeConfig: unknown }).runtimeConfig = liveConfig;

    try {
      const page = appendPage(context);
      await waitForProviders(page);

      const high = page.querySelector<HTMLInputElement>(
        '.model-providers__defaults [role="radiogroup"] input[value="high"]',
      )!;
      const medium = page.querySelector<HTMLInputElement>(
        '.model-providers__defaults [role="radiogroup"] input[value="medium"]',
      )!;

      high.click();
      await waitForSolid(() => expect(patchCalls).toHaveLength(1));

      medium.click();
      flush();

      firstPatch.reject(
        new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "Partial publication failed to roll back",
          details: {
            publication: "partial",
            rollbackStatus: "not-restored",
            configPath: "/tmp/openclaw.json",
          },
        }),
      );

      await waitForSolid(() => {
        expect(liveConfig.state.configRecoveryError).not.toBeNull();
        expect(liveConfig.state.lastError).not.toBeNull();
      });
      await drainPageUpdates(page);
      expect(patchCalls).toHaveLength(1);
      expect(page.view.props.thinkingLevel).toBe("medium");

      // Invoking Discard changes reloads the valid config and discards queued edits (#146856).
      await liveConfig.discardDraft();
      await drainPageUpdates(page);
      expect(liveConfig.state.configRecoveryError).toBeNull();
      expect(patchCalls).toHaveLength(1);
      expect(page.view.props.thinkingLevel).toBe("low");
    } finally {
      liveConfig.dispose();
    }
  });

  it("still saves a queued choice if the user navigates away before the first save settles", async () => {
    const { context, runtimeConfig, request } = createHarness("main");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "synthetic-model",
              provider: "openai",
              name: "Synthetic",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: "openai/synthetic-model",
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: "hash",
          valid: true,
        };
      }
      return original(method);
    });
    const page = appendPage(context);
    await waitForProviders(page);

    const firstSave = deferred<boolean>();
    const secondSave = deferred<boolean>();
    runtimeConfig.patch
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);

    const high = page.querySelector<HTMLInputElement>(
      '.model-providers__defaults [role="radiogroup"] input[value="high"]',
    )!;
    const medium = page.querySelector<HTMLInputElement>(
      '.model-providers__defaults [role="radiogroup"] input[value="medium"]',
    )!;

    high.click();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(1));
    medium.click();
    flush();

    // Unmount the Models page (simulating navigation to another route) before High settles.
    unmountPage(page);

    firstSave.resolve(true);
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(context.runtimeConfig.patch).mock.calls[1]?.[0].raw).toMatchObject({
      agents: { defaults: { thinkingDefault: "medium" } },
    });
    secondSave.resolve(true);
  });

  it("does not replay an already-dispatched write with a lost ack on reconnect, and applies only the queued edit to the refreshed config", async () => {
    const { context, request, publishPhase } = createHarness("main");
    const { createRuntimeConfigCapability } =
      await import("../../lib/config/runtime-config-capability.ts");
    const original = request.getMockImplementation()!;
    const patchCalls: unknown[] = [];
    const firstPatch = deferred<unknown>();
    let currentPrimary = "openai/initial-model";
    let currentHash = "hash-1";
    request.mockImplementation(async (method, params, options) => {
      if (method === "models.list") {
        return {
          models: [
            {
              id: "initial-model",
              provider: "openai",
              name: "Initial",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
            {
              id: "stale-model",
              provider: "openai",
              name: "Stale",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
            {
              id: "operator-model",
              provider: "openai",
              name: "Operator",
              available: true,
              thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      }
      if (method === "config.get") {
        return {
          config: {
            agents: {
              defaults: {
                model: currentPrimary,
                thinkingDefault: "low",
                fastModeDefault: "auto",
              },
            },
          },
          hash: currentHash,
          valid: true,
        };
      }
      if (method === "config.patch") {
        (options as { onSent?: (id: string) => void } | undefined)?.onSent?.(
          `req-${patchCalls.length + 1}`,
        );
        patchCalls.push(params);
        if (patchCalls.length === 1) {
          return firstPatch.promise;
        }
        return {
          ok: true,
          hash: "hash-3",
          config: {
            agents: {
              defaults: {
                model: currentPrimary,
                thinkingDefault: "medium",
                fastModeDefault: "auto",
              },
            },
          },
        };
      }
      return original(method);
    });
    const liveConfig = createRuntimeConfigCapability(context.gateway);
    (context as { runtimeConfig: unknown }).runtimeConfig = liveConfig;

    try {
      const page = appendPage(context);
      await waitForProviders(page);

      // Dispatch primary model change to the Gateway, then queue Medium Effort before disconnect.
      page.view.props.onPrimaryChange("openai/stale-model");
      await waitForSolid(() => expect(patchCalls).toHaveLength(1));

      const medium = page.querySelector<HTMLInputElement>(
        '.model-providers__defaults [role="radiogroup"] input[value="medium"]',
      )!;
      medium.click();
      flush();

      // Connection drops after dispatch; another operator updates primary to operator-model.
      currentPrimary = "openai/operator-model";
      currentHash = "hash-2";
      publishPhase("reconnecting");
      firstPatch.reject(new Error("Connection closed before ack"));
      publishPhase("connected");

      await waitForSolid(() => expect(patchCalls).toHaveLength(2));
      expect(JSON.parse(String((patchCalls[1] as { raw: string }).raw))).toMatchObject({
        agents: { defaults: { model: "openai/operator-model", thinkingDefault: "medium" } },
      });
    } finally {
      liveConfig.dispose();
    }
  });

  it.each(["thinking", "fastMode"] as const)(
    "keeps %s controls editable and focused through rejection and retry",
    async (field) => {
      const { context, runtimeConfig } = createHarness("main");
      const page = appendPage(context);
      await waitForProviders(page);
      const moreSettings = page.querySelector<HTMLButtonElement>("[data-models-more-settings]")!;
      if (moreSettings.getAttribute("aria-expanded") !== "true") {
        moreSettings.click();
        await page.updateComplete;
      }
      const groups = page.querySelectorAll<HTMLElement>(
        '.model-providers__defaults [role="radiogroup"]',
      );
      expect(groups).toHaveLength(2);
      const own =
        groups[field === "thinking" ? 0 : 1]!.querySelector<HTMLInputElement>('input[value=""]')!;
      const other =
        groups[field === "thinking" ? 1 : 0]!.querySelector<HTMLInputElement>('input[value=""]')!;
      const pending = deferred<boolean>();
      runtimeConfig.patch.mockImplementationOnce(() => pending.promise);
      own.focus();
      own.click();
      flush();
      expect(own.disabled).toBe(false);
      expect(other.disabled).toBe(false);
      expect(document.activeElement).toBe(own);
      await waitForSolid(() => {
        expect(runtimeConfig.patch).toHaveBeenCalledOnce();
        expect(own.getAttribute("aria-disabled")).toBeNull();
      });
      own.click();
      expect(runtimeConfig.patch).toHaveBeenCalledOnce();

      pending.reject(new Error("Synthetic behavior rejection"));
      await waitForSolid(() => {
        expect(page.renderRoot.textContent).toContain("Synthetic behavior rejection");
        expect(own.getAttribute("aria-disabled")).toBeNull();
        expect(own.disabled).toBe(false);
        expect(other.disabled).toBe(false);
      });
      own.click();
      await waitForSolid(() => {
        expect(runtimeConfig.patch).toHaveBeenCalledTimes(2);
        expect(own.getAttribute("aria-disabled")).toBeNull();
        expect(other.disabled).toBe(false);
        expect(page.renderRoot.textContent).not.toContain("Synthetic behavior rejection");
      });
    },
  );

  it.each(["agent", "reconnect", "navigation"] as const)(
    "retires a held credential presentation on %s before the old write settles",
    async (retirement) => {
      const { context, request, settingsAgentSelection, notifySelection, publishPhase } =
        createHarness("main");
      const pending = deferred<unknown>();
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method) => {
        if (method === "models.authSetApiKey") {
          return pending.promise;
        }
        if (method === "models.authStatus") {
          return createAuthStatus();
        }
        return original(method);
      });
      const page = appendPage(context);
      await waitForProviders(page);
      await saveKey(page, "synthetic-retired-key");
      await waitForSolid(() => expect(requestCount(request, "models.authSetApiKey")).toBe(1));

      if (retirement === "agent") {
        settingsAgentSelection.state.selectedId = "writer";
        notifySelection();
      } else if (retirement === "reconnect") {
        publishPhase("reconnecting");
        publishPhase("connected");
      } else {
        await context.router.navigate("chat", context);
        page.view.props.onKeyDraftChange("synthetic-draft-after-navigation");
      }
      await waitForSolid(() => {
        if (retirement === "agent") {
          expect(page.view.props.credentialAgentLabel).toBe("Writer");
          expect(page.querySelector(".model-providers__inline-form")).toBeNull();
        } else if (retirement === "reconnect") {
          expect(keyInput(page)?.disabled).toBe(false);
        } else {
          expect(keyInput(page)?.value).toBe("synthetic-draft-after-navigation");
        }
      });

      if (retirement === "navigation") {
        pending.resolve({});
      } else {
        pending.reject(new Error("Retired credential failure"));
      }
      await drainPageUpdates(page);
      expect(page.renderRoot.textContent).not.toContain("Retired credential failure");
      expect(page.view.props.credentialAgentLabel).toBe(retirement === "agent" ? "Writer" : "Main");
    },
  );
});
