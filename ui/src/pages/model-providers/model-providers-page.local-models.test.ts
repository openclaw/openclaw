/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { choosePickerValue, openPicker, updatePickers } from "../../test-helpers/select-picker.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createApiKeyProviderData,
  createHarness,
  drainPageUpdates,
  waitForProviders,
  type ModelProvidersPageTestElement,
} from "./model-providers-page.test-support.tsx";

type Harness = ReturnType<typeof createHarness>;

const localModelsPatch = (localModels: Record<string, unknown>) => ({
  raw: { models: { localModels } },
  note: "Update local model settings from the OpenClaw app",
});
const switches = (page: ModelProvidersPageTestElement) => [
  ...page.querySelectorAll<HTMLInputElement>(
    '[id="models.localModels.preloadOnChatOpen"] input[role="switch"]',
  ),
];
const pickers = (page: ModelProvidersPageTestElement) => [
  ...page.querySelectorAll<HTMLButtonElement>(
    '[id="models.localModels.unloadAfterMs"] .picker-select__trigger',
  ),
];
const pickerLabels = (page: ModelProvidersPageTestElement) =>
  pickers(page).map((trigger) => trigger.getAttribute("aria-label"));

/** Serves this config with a usable provider, which puts this section on top of the page. */
function serveConfig(harness: Harness, config: object) {
  const original = harness.request.getMockImplementation()!;
  harness.request.mockImplementation(async (method) => {
    if (method === "config.get") {
      return { config, hash: "synthetic", valid: true };
    }
    return method === "models.authStatus"
      ? createApiKeyProviderData().authStatus
      : original(method);
  });
}

async function openSection(page: ModelProvidersPageTestElement) {
  await waitForProviders(page);
  await waitForSolid(() => expect(switches(page)).toHaveLength(2));
  await updatePickers(page.renderRoot);
}

/** The config owner adopts each acknowledged write as a new config object, as `config.patch` does. */
function adoptWrites(harness: Harness, unloadAfterMs: object) {
  harness.runtimeConfig.patch.mockImplementation(async (...args: unknown[]) => {
    const [{ raw }] = args as [ReturnType<typeof localModelsPatch>];
    unloadAfterMs = { ...unloadAfterMs, ...(raw.models.localModels.unloadAfterMs as object) };
    harness.runtimeConfig.state.configForm = { models: { localModels: { unloadAfterMs } } };
    harness.notifyRuntimeConfig();
    return true;
  });
}

async function startHeldWrite(harness: Harness, page: ModelProvidersPageTestElement) {
  const write = deferred<boolean>();
  harness.runtimeConfig.patch.mockImplementationOnce(() => write.promise);
  await choosePickerValue(pickers(page)[0]!, "300000");
  await waitForSolid(() => expect(page.view.localModels.saving).not.toBeNull());
  return write;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("ModelProvidersPage local models", () => {
  it("shows preload on for both power sources when nothing is set", async () => {
    const { context, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await openSection(page);
    expect(
      page.querySelector('[id="models.localModels.preloadOnChatOpen"] .settings-row__desc')
        ?.textContent,
    ).toBe("Loads a chat’s local model when you open the chat, before your first message.");
    expect(
      switches(page).map((input) => [input.checked, input.getAttribute("aria-label")]),
    ).toEqual([
      [true, "Preload when a chat opens (Plugged in)"],
      [true, "Preload when a chat opens (On battery)"],
    ]);
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
  });

  it("writes only the switch that changed and shows the adopted value", async () => {
    const harness = createHarness("main");
    serveConfig(harness, {});
    const page = appendPage(harness.context);
    await openSection(page);
    const { patch } = harness.runtimeConfig;
    patch.mockImplementation(async () => {
      harness.runtimeConfig.state.configForm = {
        models: { localModels: { preloadOnChatOpen: { onBattery: false } } },
      };
      harness.notifyRuntimeConfig();
      return true;
    });
    switches(page)[1]!.click();
    await waitForSolid(() => {
      expect(patch).toHaveBeenCalledExactlyOnceWith(
        localModelsPatch({ preloadOnChatOpen: { onBattery: false } }),
      );
      expect(page.view.localModels.saving).toBeNull();
    });
    expect(switches(page).map((input) => input.checked)).toEqual([true, false]);
  });

  it("keeps a switch focused while it is written and shows the saved value after a failure", async () => {
    const { context, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await openSection(page);
    const pending = deferred<boolean>();
    runtimeConfig.patch.mockImplementationOnce(() => pending.promise);
    const [pluggedIn, onBattery] = switches(page);
    pluggedIn!.focus();
    pluggedIn!.click();
    await waitForSolid(() => {
      expect(runtimeConfig.patch).toHaveBeenCalledOnce();
      expect(pluggedIn!.checked).toBe(false);
      expect(pluggedIn!.getAttribute("aria-disabled")).toBe("true");
      expect(onBattery!.disabled).toBe(true);
      expect(pickers(page).every((trigger) => trigger.disabled)).toBe(true);
    });
    expect(document.activeElement).toBe(pluggedIn);
    // One write at a time.
    pluggedIn!.click();
    onBattery!.click();
    await drainPageUpdates(page);
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    expect(page.view.localModels.saving).toEqual({
      field: "preloadOnChatOpen",
      source: "pluggedIn",
      value: false,
    });

    pending.reject(new Error("Synthetic local model rejection"));
    await waitForSolid(() => {
      expect(page.renderRoot.textContent).toContain("Synthetic local model rejection");
      expect(pluggedIn!.checked).toBe(true);
      expect(pluggedIn!.getAttribute("aria-disabled")).toBeNull();
      expect(onBattery!.disabled).toBe(false);
    });
  });

  it("shows and saves the settings while the installed-agent list is still loading", async () => {
    const harness = createHarness("main");
    harness.snapshot.hello!.features!.methods!.push("acpx.agents.list");
    const inventory = deferred<unknown>();
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method) =>
      method === "acpx.agents.list" ? inventory.promise : original(method),
    );
    const page = appendPage(harness.context);
    try {
      await openSection(page);
      expect(page.querySelector(".model-providers__loading")).not.toBeNull();
      switches(page)[0]!.click();
      await waitForSolid(() =>
        expect(harness.runtimeConfig.patch).toHaveBeenCalledExactlyOnceWith(
          localModelsPatch({ preloadOnChatOpen: { pluggedIn: false } }),
        ),
      );
    } finally {
      inventory.resolve({ agents: [] });
      await drainPageUpdates(page);
    }
  });

  it.each([
    [
      { "llama-cpp": 600_000 },
      "llama-cpp unloads after 10 minutes, set on the provider (localService.idleStopMs). It ignores the times above.",
    ],
    [
      { "llama-cpp": 600_000, lmstudio: 0 },
      "llama-cpp unloads after 10 minutes and lmstudio never unloads, set on each provider (localService.idleStopMs). They ignore the times above.",
    ],
  ] as const)("names providers whose own unload time wins: %o", async (times, line) => {
    const harness = createHarness("main");
    const providers = Object.fromEntries(
      Object.entries(times).map(([id, idleStopMs]) => [
        id,
        { localService: { command: "/usr/bin/llama-server", idleStopMs } },
      ]),
    );
    serveConfig(harness, { models: { providers } });
    const page = appendPage(harness.context);
    await openSection(page);
    const section = page.querySelector(".model-providers__local-models")!;
    await waitForSolid(() =>
      expect(
        [...section.querySelectorAll("p.settings-section__desc")].map((p) => p.textContent),
      ).toEqual(["Applies to local models that OpenClaw manages on this computer.", line]),
    );
    expect(
      [...section.querySelectorAll("h2, h3, .model-providers__local-columns > *")].map((text) =>
        text.textContent?.trim(),
      ),
    ).toEqual(["Local models", "Plugged in", "On battery"]);
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): Never",
      "Unload after (On battery): Never",
    ]);
  });

  it("keeps a value set by hand until a choice replaces it, writing only the changed key", async () => {
    const harness = createHarness("main");
    const unloadAfterMs = { pluggedIn: 600_000, onBattery: 90_000 };
    serveConfig(harness, { models: { localModels: { unloadAfterMs } } });
    adoptWrites(harness, unloadAfterMs);
    const page = appendPage(harness.context);
    await openSection(page);
    const { patch } = harness.runtimeConfig;
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): 10 minutes",
      "Unload after (On battery): 90 seconds",
    ]);
    const pluggedIn = pickers(page)[0]!;
    await openPicker(pluggedIn);
    expect(
      [...pluggedIn.closest("openclaw-select-picker")!.querySelectorAll('[role="option"]')].map(
        (option) => [option.textContent?.trim(), option.getAttribute("aria-disabled")],
      ),
    ).toEqual([
      ["5 minutes", "false"],
      ["15 minutes", "false"],
      ["30 minutes", "false"],
      ["60 minutes", "false"],
      ["Never", "false"],
      ["10 minutes", "true"],
    ]);

    // Neither choosing the value as written nor changing another setting rewrites it.
    await choosePickerValue(pluggedIn, "600000");
    switches(page)[0]!.click();
    await waitForSolid(() => expect(page.view.localModels.saving).toBeNull());
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      localModelsPatch({ preloadOnChatOpen: { pluggedIn: false } }),
    );
    expect(pickerLabels(page)[0]).toBe("Unload after (Plugged in): 10 minutes");

    await choosePickerValue(pluggedIn, "0");
    await waitForSolid(() => {
      expect(patch).toHaveBeenLastCalledWith(localModelsPatch({ unloadAfterMs: { pluggedIn: 0 } }));
      expect(pickerLabels(page)).toEqual([
        "Unload after (Plugged in): Never",
        "Unload after (On battery): 90 seconds",
      ]);
    });
  });

  it("shows the new value while it is written and the saved value after a failure", async () => {
    const harness = createHarness("main");
    const page = appendPage(harness.context);
    await openSection(page);
    // The effort and speed "Default" choices are only disabled while the defaults save.
    const defaultChoices = () => [
      ...page.querySelectorAll<HTMLInputElement>(
        '.model-providers__defaults .settings-segmented__input[type="radio"][value=""]',
      ),
    ];
    const write = await startHeldWrite(harness, page);
    expect(
      pickers(page).map((trigger) => [trigger.getAttribute("aria-label"), trigger.disabled]),
    ).toEqual([
      ["Unload after (Plugged in): 5 minutes", true],
      ["Unload after (On battery): Never", true],
    ]);
    expect(defaultChoices().map((input) => input.disabled)).toEqual([false, false]);
    // One write at a time.
    page.view.localModels.onChange({ field: "unloadAfterMs", source: "onBattery", value: 300_000 });
    await drainPageUpdates(page);
    expect(harness.runtimeConfig.patch).toHaveBeenCalledOnce();
    // An agent switch on the same Gateway keeps the write.
    harness.settingsAgentSelection.state.selectedId = "writer";
    harness.notifySelection();
    await waitForSolid(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));

    write.reject(new Error("Synthetic local model rejection"));
    await waitForSolid(() => {
      expect(page.renderRoot.textContent).toContain("Synthetic local model rejection");
      expect(pickerLabels(page)[0]).toBe("Unload after (Plugged in): Never");
      expect(pickers(page).some((trigger) => trigger.disabled)).toBe(false);
    });
  });

  it.each([
    "a reconnect of the same client",
    "another Gateway client",
    "lost write access",
  ] as const)("retires a pending write when its connection ends: %s", async (end) => {
    const harness = createHarness("main");
    const page = appendPage(harness.context);
    await openSection(page);
    const first = await startHeldWrite(harness, page);
    if (end === "a reconnect of the same client") {
      harness.gatewaySource.publish({ ...harness.snapshot, phase: "reconnecting" });
      await drainPageUpdates(page);
      harness.gatewaySource.publish({ ...harness.snapshot, phase: "connected" });
    } else if (end === "another Gateway client") {
      harness.snapshot.client = { request: harness.request } as unknown as GatewayBrowserClient;
      harness.gatewaySource.publish({ ...harness.snapshot });
    } else {
      const hello = { ...harness.snapshot.hello!, auth: { role: "operator", scopes: [] } };
      harness.gatewaySource.publish({ ...harness.snapshot, hello });
    }
    await waitForSolid(() => expect(page.view.localModels.saving).toBeNull());
    const current = deferred<boolean>();
    if (end !== "lost write access") {
      harness.runtimeConfig.patch.mockImplementationOnce(() => current.promise);
      await waitForSolid(() => expect(pickers(page)[1]!.disabled).toBe(false));
      await choosePickerValue(pickers(page)[1]!, "900000");
      await waitForSolid(() => expect(harness.runtimeConfig.patch).toHaveBeenCalledTimes(2));
    }
    first.reject(new Error("Synthetic retired write failure"));
    await drainPageUpdates(page);
    expect(page.renderRoot.textContent).not.toContain("Synthetic retired write failure");
    if (end !== "lost write access") {
      // The new connection's own write is untouched.
      expect(page.view.localModels.saving).toEqual({
        field: "unloadAfterMs",
        source: "onBattery",
        value: 900_000,
      });
      current.resolve(true);
    }
  });

  it("disables both rows while another config save is pending and refuses a write", async () => {
    const harness = createHarness("main");
    const page = appendPage(harness.context);
    await openSection(page);
    harness.runtimeConfig.state.configSaving = true;
    harness.notifyRuntimeConfig();
    await waitForSolid(() => {
      expect(switches(page).every((control) => control.disabled)).toBe(true);
      expect(pickers(page).every((control) => control.disabled)).toBe(true);
    });
    page.view.localModels.onChange({
      field: "preloadOnChatOpen",
      source: "pluggedIn",
      value: false,
    });
    await drainPageUpdates(page);
    expect(harness.runtimeConfig.patch).not.toHaveBeenCalled();
  });
});
