/* @vitest-environment jsdom */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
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

const note = "Update local model settings from the OpenClaw app";
const localModelsPatch = (localModels: Record<string, unknown>) => ({
  raw: { models: { localModels } },
  note,
});

const row = (page: ModelProvidersPageTestElement, setting: string) =>
  page.querySelector<HTMLElement>(`[id="models.localModels.${setting}"]`);
const switches = (page: ModelProvidersPageTestElement) => [
  ...row(page, "preloadOnChatOpen")!.querySelectorAll<HTMLInputElement>('input[role="switch"]'),
];
const pickers = (page: ModelProvidersPageTestElement) => [
  ...row(page, "unloadAfterMs")!.querySelectorAll<HTMLButtonElement>(".picker-select__trigger"),
];
const pickerLabels = (page: ModelProvidersPageTestElement) =>
  pickers(page).map((trigger) => trigger.getAttribute("aria-label"));
const notes = (page: ModelProvidersPageTestElement) =>
  [...page.querySelectorAll(".model-providers__local-models p.settings-section__desc")].map(
    (line) => line.textContent,
  );

function serveConfig(request: ReturnType<typeof createHarness>["request"], config: object) {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method) =>
    method === "config.get" ? { config, hash: "synthetic", valid: true } : original(method),
  );
}

/** A usable provider puts the default models, and this section under them, on top of the page. */
function serveUsableProvider(request: ReturnType<typeof createHarness>["request"]) {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method) =>
    method === "models.authStatus" ? createApiKeyProviderData().authStatus : original(method),
  );
}

async function openSection(page: ModelProvidersPageTestElement) {
  await waitForProviders(page);
  await waitForSolid(() => expect(switches(page)).toHaveLength(2));
  await updatePickers(page.renderRoot);
}

function mergePatch(base: Record<string, unknown>, patch: Record<string, unknown>) {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = next[key];
    next[key] = isRecord(value) && isRecord(current) ? mergePatch(current, value) : value;
  }
  return next;
}

/** The config owner adopts each acknowledged write as a new config object, as `config.patch` does. */
function adoptWrites(harness: ReturnType<typeof createHarness>) {
  harness.runtimeConfig.patch.mockImplementation(async (...args: unknown[]) => {
    const [options] = args;
    const raw = isRecord(options) && isRecord(options.raw) ? options.raw : {};
    const { state } = harness.runtimeConfig;
    state.configForm = mergePatch(currentConfigObject(state) ?? {}, raw);
    harness.notifyRuntimeConfig();
    return true;
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("ModelProvidersPage local models", () => {
  it("shows preload on and Never for both power sources when nothing is set", async () => {
    const { context, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await openSection(page);

    const section = page.querySelector<HTMLElement>(".model-providers__local-models")!;
    // One heading with its description under it, above the card.
    expect([...section.querySelectorAll("h2, h3")].map((heading) => heading.textContent)).toEqual([
      "Local models",
    ]);
    expect(
      section.querySelector(".settings-section__header .settings-section__desc")?.textContent,
    ).toBe("Applies to local models that OpenClaw manages on this computer.");
    expect(row(page, "preloadOnChatOpen")!.querySelector(".settings-row__desc")?.textContent).toBe(
      "Loads a chat’s local model when you open the chat, before your first message.",
    );
    expect(
      [...section.querySelectorAll(".model-providers__local-columns > *")].map((column) =>
        column.textContent?.trim(),
      ),
    ).toEqual(["Plugged in", "On battery"]);
    expect(
      switches(page).map((input) => [input.checked, input.getAttribute("aria-label")]),
    ).toEqual([
      [true, "Preload when a chat opens (Plugged in)"],
      [true, "Preload when a chat opens (On battery)"],
    ]);
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): Never",
      "Unload after (On battery): Never",
    ]);
    await openPicker(pickers(page)[0]!);
    expect(
      [...section.querySelectorAll('[role="option"]')].map((option) => option.textContent?.trim()),
    ).toEqual(["5 minutes", "15 minutes", "30 minutes", "60 minutes", "Never"]);
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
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
      // The provider sections still wait for the agent list.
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

  it("writes only the key and value of the control that changed", async () => {
    const harness = createHarness("main");
    adoptWrites(harness);
    const page = appendPage(harness.context);
    await openSection(page);
    const { patch } = harness.runtimeConfig;

    switches(page)[0]!.click();
    await waitForSolid(() => {
      expect(patch).toHaveBeenLastCalledWith(
        localModelsPatch({ preloadOnChatOpen: { pluggedIn: false } }),
      );
      expect(page.view.localModels.saving).toBeNull();
    });
    switches(page)[1]!.click();
    await waitForSolid(() => {
      expect(patch).toHaveBeenLastCalledWith(
        localModelsPatch({ preloadOnChatOpen: { onBattery: false } }),
      );
      expect(page.view.localModels.saving).toBeNull();
    });
    await choosePickerValue(pickers(page)[0]!, "900000");
    await waitForSolid(() => {
      expect(patch).toHaveBeenLastCalledWith(
        localModelsPatch({ unloadAfterMs: { pluggedIn: 900_000 } }),
      );
      expect(page.view.localModels.saving).toBeNull();
    });
    await choosePickerValue(pickers(page)[1]!, "3600000");
    await waitForSolid(() => {
      expect(patch).toHaveBeenLastCalledWith(
        localModelsPatch({ unloadAfterMs: { onBattery: 3_600_000 } }),
      );
      expect(page.view.localModels.saving).toBeNull();
    });

    // The controls read the adopted config, and choosing the value already shown writes nothing.
    await choosePickerValue(pickers(page)[1]!, "3600000");
    expect(patch).toHaveBeenCalledTimes(4);
    expect(switches(page).map((input) => input.checked)).toEqual([false, false]);
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): 15 minutes",
      "Unload after (On battery): 60 minutes",
    ]);
  });

  it("names a value set by hand in minutes, else seconds, else milliseconds, exactly", async () => {
    const harness = createHarness("main");
    serveUsableProvider(harness.request);
    serveConfig(harness.request, {
      models: { localModels: { unloadAfterMs: { pluggedIn: 7_200_000, onBattery: 1_500 } } },
    });
    const page = appendPage(harness.context);
    await openSection(page);
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): 120 minutes",
      "Unload after (On battery): 1,500 milliseconds",
    ]);
  });

  it.each([
    [
      "one provider",
      { "llama-cpp": 600_000 },
      "llama-cpp unloads after 10 minutes, set on the provider (localService.idleStopMs). It ignores the times above.",
    ],
    [
      "two providers, one never unloading",
      { "llama-cpp": 600_000, lmstudio: 0 },
      "llama-cpp unloads after 10 minutes and lmstudio never unloads, set on each provider (localService.idleStopMs). They ignore the times above.",
    ],
  ] as const)("names providers whose own unload time wins: %s", async (_name, times, line) => {
    const harness = createHarness("main");
    serveUsableProvider(harness.request);
    const providers = Object.fromEntries(
      Object.entries(times).map(([id, idleStopMs]) => [
        id,
        { localService: { command: "/usr/bin/llama-server", idleStopMs } },
      ]),
    );
    serveConfig(harness.request, { models: { providers } });
    const page = appendPage(harness.context);
    await openSection(page);
    await waitForSolid(() =>
      expect(notes(page)).toEqual([
        "Applies to local models that OpenClaw manages on this computer.",
        line,
      ]),
    );
    // The menus keep showing the shared setting.
    expect(pickerLabels(page)).toEqual([
      "Unload after (Plugged in): Never",
      "Unload after (On battery): Never",
    ]);
  });

  it("names no provider when none sets its own unload time", async () => {
    const harness = createHarness("main");
    serveUsableProvider(harness.request);
    serveConfig(harness.request, {
      models: {
        localModels: { unloadAfterMs: { pluggedIn: 300_000 } },
        providers: {
          "llama-cpp": { localService: { command: "/usr/bin/llama-server" } },
          openai: { baseUrl: "https://api.openai.com/v1" },
        },
      },
    });
    const page = appendPage(harness.context);
    await openSection(page);
    // The config has arrived once the menu shows its value.
    await waitForSolid(() =>
      expect(pickerLabels(page)[0]).toBe("Unload after (Plugged in): 5 minutes"),
    );
    expect(notes(page)).toEqual([
      "Applies to local models that OpenClaw manages on this computer.",
    ]);
  });

  it("keeps a value set by hand readable until a choice replaces it", async () => {
    const harness = createHarness("main");
    serveUsableProvider(harness.request);
    serveConfig(harness.request, {
      models: { localModels: { unloadAfterMs: { pluggedIn: 600_000, onBattery: 90_000 } } },
    });
    adoptWrites(harness);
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
    const { context, runtimeConfig } = createHarness("main");
    const page = appendPage(context);
    await openSection(page);
    const pending = deferred<boolean>();
    runtimeConfig.patch.mockImplementationOnce(() => pending.promise);
    const [pluggedIn, onBattery] = switches(page);
    // The effort and speed "Default" choices are only disabled while the defaults save.
    const defaultChoices = () => [
      ...page.querySelectorAll<HTMLInputElement>(
        '.model-providers__defaults .settings-segmented__input[type="radio"][value=""]',
      ),
    ];
    expect(defaultChoices()).toHaveLength(2);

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
    // One write at a time, also for a change that does not come from these controls.
    pluggedIn!.click();
    onBattery!.click();
    page.view.localModels.onChange({ field: "unloadAfterMs", source: "onBattery", value: 300_000 });
    await drainPageUpdates(page);
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    expect(page.view.localModels.saving).toEqual({
      field: "preloadOnChatOpen",
      source: "pluggedIn",
      value: false,
    });
    expect(pluggedIn!.checked).toBe(false);
    expect(pickerLabels(page)[1]).toBe("Unload after (On battery): Never");
    // The defaults keep their own controls.
    expect(defaultChoices().map((input) => input.disabled)).toEqual([false, false]);

    pending.reject(new Error("Synthetic local model rejection"));
    await waitForSolid(() => {
      expect(page.renderRoot.textContent).toContain("Synthetic local model rejection");
      expect(pluggedIn!.checked).toBe(true);
      expect(pluggedIn!.getAttribute("aria-disabled")).toBeNull();
      expect(onBattery!.disabled).toBe(false);
      expect(pickers(page).some((trigger) => trigger.disabled)).toBe(false);
    });
  });

  it("drops a held value when the Gateway changes and waits for that Gateway's config", async () => {
    const harness = createHarness("main");
    // While the new Gateway's config loads, only a usable provider keeps the section on top.
    serveUsableProvider(harness.request);
    const page = appendPage(harness.context);
    await openSection(page);
    const write = deferred<boolean>();
    harness.runtimeConfig.patch.mockImplementationOnce(() => write.promise);
    switches(page)[1]!.click();
    await waitForSolid(() => expect(switches(page)[1]!.checked).toBe(false));

    const reload = deferred<unknown>();
    const original = harness.request.getMockImplementation()!;
    harness.request.mockImplementation(async (method) =>
      method === "config.get" ? reload.promise : original(method),
    );
    harness.snapshot.client = { request: harness.request } as unknown as GatewayBrowserClient;
    harness.gatewaySource.publish({ ...harness.snapshot });
    const control = () => row(page, "preloadOnChatOpen")!.querySelector(".settings-row__control");
    await waitForSolid(() => {
      expect(page.view.localModels.saving).toBeNull();
      expect(control()?.getAttribute("aria-busy")).toBe("true");
    });

    reload.resolve({ config: {}, hash: "reloaded", valid: true });
    await waitForSolid(() => {
      expect(control()?.getAttribute("aria-busy")).toBeNull();
      expect(switches(page).map((input) => [input.checked, input.disabled])).toEqual([
        [true, false],
        [true, false],
      ]);
    });
    write.resolve(true);
    await drainPageUpdates(page);
    expect(page.view.localModels.saving).toBeNull();
    expect(switches(page).map((input) => input.checked)).toEqual([true, true]);
  });

  it("keeps the new Gateway's pending choice when the old Gateway's write settles", async () => {
    const harness = createHarness("main");
    const page = appendPage(harness.context);
    await openSection(page);
    const previous = deferred<boolean>();
    harness.runtimeConfig.patch.mockImplementationOnce(() => previous.promise);
    switches(page)[0]!.click();
    await waitForSolid(() => expect(page.view.localModels.saving).not.toBeNull());
    harness.snapshot.client = { request: harness.request } as unknown as GatewayBrowserClient;
    harness.gatewaySource.publish({ ...harness.snapshot });
    await waitForSolid(() => expect(switches(page)[1]!.disabled).toBe(false));

    const current = deferred<boolean>();
    harness.runtimeConfig.patch.mockImplementationOnce(() => current.promise);
    await choosePickerValue(pickers(page)[1]!, "900000");
    await waitForSolid(() => expect(pickerLabels(page)[1]).toContain("15 minutes"));
    previous.resolve(true);
    await drainPageUpdates(page);
    expect(page.view.localModels.saving).toEqual({
      field: "unloadAfterMs",
      source: "onBattery",
      value: 900_000,
    });
    current.resolve(true);
    await waitForSolid(() => expect(page.view.localModels.saving).toBeNull());
  });

  it("shows a failed write after the agent changes on the same Gateway", async () => {
    const harness = createHarness("main");
    const page = appendPage(harness.context);
    await openSection(page);
    const write = deferred<boolean>();
    harness.runtimeConfig.patch.mockImplementationOnce(() => write.promise);
    switches(page)[0]!.click();
    await waitForSolid(() => expect(switches(page)[0]!.checked).toBe(false));
    harness.settingsAgentSelection.state.selectedId = "writer";
    harness.notifySelection();
    await waitForSolid(() => expect(page.view.props.credentialAgentLabel).toBe("Writer"));

    write.reject(new Error("Synthetic local model rejection"));
    await waitForSolid(() => {
      expect(page.renderRoot.textContent).toContain("Synthetic local model rejection");
      expect(switches(page)[0]!.checked).toBe(true);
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
    const first = deferred<boolean>();
    harness.runtimeConfig.patch.mockImplementationOnce(() => first.promise);
    switches(page)[0]!.click();
    await waitForSolid(() => expect(page.view.localModels.saving).not.toBeNull());
    if (end === "a reconnect of the same client") {
      harness.gatewaySource.publish({ ...harness.snapshot, phase: "reconnecting" });
      await drainPageUpdates(page);
      // Without a connection a change writes nothing.
      page.view.localModels.onChange({
        field: "unloadAfterMs",
        source: "onBattery",
        value: 300_000,
      });
      await drainPageUpdates(page);
      expect(harness.runtimeConfig.patch).toHaveBeenCalledOnce();
      harness.gatewaySource.publish({ ...harness.snapshot, phase: "connected" });
    } else if (end === "another Gateway client") {
      harness.snapshot.client = { request: harness.request } as unknown as GatewayBrowserClient;
      harness.gatewaySource.publish({ ...harness.snapshot });
    } else {
      const hello = { ...harness.snapshot.hello!, auth: { role: "operator", scopes: [] } };
      harness.gatewaySource.publish({ ...harness.snapshot, hello });
    }
    await waitForSolid(() => expect(page.view.localModels.saving).toBeNull());
    if (end !== "lost write access") {
      // The controls save again on the new connection.
      await waitForSolid(() => expect(switches(page)[1]!.disabled).toBe(false));
      expect(switches(page)[0]!.checked).toBe(true);
      switches(page)[1]!.click();
      await waitForSolid(() => expect(harness.runtimeConfig.patch).toHaveBeenCalledTimes(2));
    }
    first.reject(new Error("Synthetic retired write failure"));
    await drainPageUpdates(page);
    expect(page.view.localModels.message).toBeFalsy();
    expect(page.renderRoot.textContent).not.toContain("Synthetic retired write failure");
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
    expect(page.view.localModels.saving).toBeNull();
  });
});
