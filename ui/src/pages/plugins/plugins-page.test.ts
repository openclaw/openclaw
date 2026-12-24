/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.js";
import { buildCapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { pathForPluginCatalogEntry } from "../../app-route-paths.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { i18n } from "../../i18n/index.ts";
import { sourceConfigSnapshot } from "../../lib/config/config-snapshot.test-support.ts";
import type { PluginInstallRequest, PluginMutationResult } from "../../lib/plugins/index.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { pageFixture, runtimeFixture } from "./plugins-page.lifecycle-test-support.ts";
import {
  clickPluginAction,
  clickPluginSwitch,
  findPluginSwitch,
  createClient,
  createContext,
  createDiscoveryDetail,
  createInspectResult,
  createPlugin,
  createResult,
  createRuntimeConfigHarness,
  methodCalls,
  mountPage,
  resetPluginsPageTestState,
  settlePlugins,
} from "./plugins-page.test-support.ts";

vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));
beforeEach(async () => {
  await i18n.setLocale("en");
  vi.mocked(showConfirmDialog).mockReset().mockResolvedValue(true);
});
afterEach(resetPluginsPageTestState);
const enableRequest = { pluginId: "workboard", enabled: true };

function removablePlugin() {
  return createPlugin({
    id: "community-thing",
    name: "Community Thing",
    origin: "global",
    removable: true,
    featured: false,
  });
}

function consentError(reviewToken: string) {
  return gatewayRequestError("INVALID_REQUEST", "Capability consent required", {
    details: buildCapabilityConsentErrorDetails({ pluginId: "workboard", reviewToken }),
  });
}

function consentAction(page: HTMLElement) {
  return page.querySelector<HTMLButtonElement>('[data-plugin-consent="enable"] .btn.primary');
}

const consentSelector = '[data-plugin-consent="enable"]';
const rowAlert = '.plugins-row-message[role="alert"]';
const uninstallLabel = "Uninstall Community Thing";

function unavailable(message: string) {
  return new GatewayRequestError({ code: "UNAVAILABLE", message });
}

function removalResult(pluginId: string) {
  return { ok: true, pluginId, removed: ["install record"] };
}

function availablePlugin(plugin: ReturnType<typeof createPlugin>) {
  return { ...plugin, installed: false, enabled: false, state: "not-installed" as const };
}

function catalogFor(plugin: ReturnType<typeof createPlugin>, id: string, local = false) {
  const catalog = createDiscoveryDetail(plugin);
  catalog.plugin.id = id;
  if (local) {
    catalog.plugin.local.pluginId = plugin.id;
    catalog.detail.origin = "local";
  }
  return catalog;
}

function waitForText(page: HTMLElement, text: string, selector?: string) {
  return waitForSolid(() =>
    expect(selector ? page.querySelector(selector)?.textContent : page.textContent).toContain(text),
  );
}

it.each([true, false])(
  "limits provider sign-in to plugin settings (declared=%s)",
  async (declared) => {
    await import("./settings-view.tsx");
    const plugin = createPlugin({ enabled: true, state: "enabled" });
    const result = createResult(plugin);
    const inspection = createInspectResult({
      plugin: { id: plugin.id, name: plugin.name, installed: true, enabled: true },
      ...(declared ? { providerSignIn: true } : {}),
    });
    const fixture = pageFixture({
      "plugins.inspect": () => inspection,
      "plugins.list": () => result,
    });
    fixture.emit(fixture.client, true, {
      hello: gatewayHelloForMethods(["plugins.inspect", "plugins.list", "models.authLogin"]),
    });
    const detail = "/settings/plugins/workboard";
    const { page } = await fixture.mount(detail, result);
    const signIn = () =>
      Array.from(page.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "Sign in",
      );
    await waitForText(page, plugin.name, "h1");
    expect(signIn()).toBeUndefined();
    page.routeData = fixture.route(`${detail}?view=settings`, result);
    await waitForSolid(() =>
      expect(page.querySelector('input[aria-label="Search settings"]')).not.toBeNull(),
    );
    if (declared) {
      await waitForSolid(() => expect(signIn()).toBeDefined());
      signIn()!.click();
      expect(fixture.context.navigate).toHaveBeenCalledWith("model-providers", {
        search: "?connect=1&plugin=workboard",
      });
    } else {
      expect(signIn()).toBeUndefined();
    }
  },
);

it.each([
  { suffix: "", refreshBeforeEnable: false },
  { suffix: " after catalog refresh", refreshBeforeEnable: true },
])(
  "flushes a pending config draft before enabling and refreshes afterward$suffix",
  async ({ refreshBeforeEnable }) => {
    await import("./settings-view.tsx");
    vi.useFakeTimers();
    let config: Record<string, unknown> = { pending: false };
    let hash = "hash-1";
    const enabled = createPlugin({ enabled: true, state: "enabled" });
    let inventory = createResult();
    const fixture = runtimeFixture({
      "config.get": () => {
        return sourceConfigSnapshot(config, hash);
      },
      "config.set": (params) => {
        config = JSON.parse((params as { raw: string }).raw) as Record<string, unknown>;
        hash = "hash-2";
        return { config, hash };
      },
      "plugins.setEnabled": () => {
        config = { ...config, pluginMutation: "enable" };
        hash = "hash-3";
        inventory = createResult(enabled);
        return { ok: true, plugin: enabled, restartRequired: true };
      },
      "plugins.inspect": () => {
        return createInspectResult();
      },
      "config.schema": () => {
        return { schema: { type: "object", properties: {} }, uiHints: {} };
      },
      "plugins.list": () => {
        return inventory;
      },
    });
    const { runtimeConfig } = fixture;
    await runtimeConfig.ensureLoaded();
    const { page } = await fixture.mount();
    await settlePlugins();
    if (refreshBeforeEnable) {
      fixture.request.mockClear();
      fixture.publishGeneration(1);
      await fixture.waitForCall("plugins.list");
      await settlePlugins();
    }
    fixture.request.mockClear();
    const order = () => fixture.request.mock.calls.map(([method]) => method);
    runtimeConfig.patchForm(["pending"], true);
    await clickPluginSwitch(page, "Workboard", false);
    await waitForSolid(() => expect(order()).toContain("plugins.list"));
    expect(order().slice(0, 4)).toEqual([
      "config.set",
      "plugins.setEnabled",
      "config.get",
      "plugins.list",
    ]);
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-3");
    expect(runtimeConfig.state.configForm).toMatchObject({
      pending: true,
      pluginMutation: "enable",
    });
  },
);

it("waits for uninstall confirmation and sends nothing when cancelled", async () => {
  const fixture = pageFixture({
    "plugins.inspect": () => createInspectResult({ plugin: removablePlugin() }),
    "plugins.uninstall": () => ({
      ...removalResult("community-thing"),
      restartRequired: true,
      warnings: ["Some plugin files could not be removed."],
    }),
    "plugins.list": () => createResult(),
  });
  const calls = fixture.request.mock.calls;
  const { page, find } = await fixture.mount(
    "/settings/plugins/community-thing",
    createResult([createPlugin(), removablePlugin()]),
  );

  const confirmation = deferred<boolean>();
  vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
  await clickPluginAction(page, uninstallLabel);
  await waitForSolid(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
  expect(showConfirmDialog).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Remove Community Thing?",
      danger: true,
    }),
  );
  expect(calls).not.toContainEqual(["plugins.uninstall", { pluginId: "community-thing" }]);

  confirmation.resolve(false);
  await settlePlugins();
  expect(calls).not.toContainEqual(["plugins.uninstall", { pluginId: "community-thing" }]);

  await clickPluginAction(page, uninstallLabel);

  await page.updateComplete;
  await waitForSolid(() => expect(find(`[aria-label="${uninstallLabel}"]`)).toBeNull());
  expect(find(".plugins-row-message--success")).toBeNull();
  expect(find(".plugins-row-message--warning")?.textContent).toContain(
    "Some plugin files could not be removed.",
  );
  expect(page.textContent).not.toContain("Removed Community Thing");
  expect(calls).toContainEqual(["plugins.uninstall", { pluginId: "community-thing" }]);
  expect(calls).toContainEqual(["plugins.list", {}, { signal: expect.any(AbortSignal) }]);
});

it.each([false, true])(
  "keeps the confirmed switch position while saving and after rejection (enabled=%s)",
  async (enabled) => {
    const pending = deferred<PluginMutationResult>();
    const plugin = createPlugin({ enabled, state: enabled ? "enabled" : "disabled" });
    const fixture = pageFixture({
      "plugins.inspect": () => createInspectResult(),
      "plugins.setEnabled": () => pending.promise,
      "plugins.list": () => createResult(plugin),
    });
    const { page } = await fixture.mount(undefined, createResult(plugin));
    await clickPluginSwitch(page, "Workboard", enabled);
    const action = () => findPluginSwitch(page, "Workboard")!;
    await waitForSolid(() => {
      expect(action().getAttribute("aria-disabled")).toBe("true");
      expect(action().checked).toBe(enabled);
      expect(page.textContent).toContain(enabled ? "Disabling" : "Enabling");
    });
    action().click();
    expect(fixture.calls("plugins.setEnabled")).toHaveLength(1);
    pending.reject(unavailable("Change refused."));
    await waitForSolid(() => {
      expect(page.textContent).toContain("Change refused.");
      expect(action().getAttribute("aria-disabled")).toBeNull();
      expect(action().checked).toBe(enabled);
    });
  },
);

it("keeps newer notices when an older uninstall completes", async () => {
  const uninstallResult = deferred<unknown>();
  const enabledPlugin = createPlugin({ enabled: true, state: "enabled" });
  const fixture = pageFixture({
    "plugins.inspect": () => createInspectResult(),
    "plugins.uninstall": () => uninstallResult.promise,
    "plugins.setEnabled": () => ({
      ok: true,
      plugin: enabledPlugin,
      restartRequired: false,
      warnings: ["Enable requires attention."],
    }),
    "plugins.list": () => createResult(enabledPlugin),
  });
  const { page, find } = await fixture.mount(
    "/settings/plugins/community-thing",
    createResult([createPlugin(), removablePlugin()]),
  );

  await clickPluginAction(page, uninstallLabel);
  await waitForSolid(() =>
    expect(fixture.request).toHaveBeenCalledWith("plugins.uninstall", {
      pluginId: "community-thing",
    }),
  );
  page.routeData = fixture.route(
    "/settings/plugins/workboard",
    createResult([createPlugin(), removablePlugin()]),
  );
  await clickPluginSwitch(page, "Workboard", false);
  await waitForText(page, "Enable requires attention.");

  uninstallResult.resolve({
    ok: true,
    pluginId: "community-thing",
    restartRequired: true,
    removed: ["config entry", "install record", "directory"],
    warnings: ["Old uninstall warning must not replace the newer action."],
  });
  await settlePlugins();
  await page.updateComplete;

  expect(page.textContent).not.toContain(
    "Old uninstall warning must not replace the newer action.",
  );
  expect(page.textContent).not.toContain("Removed Community Thing");
  expect(find(".plugins-row-message--warning")?.textContent).toContain(
    "Enable requires attention.",
  );
});

it("reports a changed artifact without inferring retry authority or seeking another confirmation", async () => {
  const installRequest: PluginInstallRequest = {
    source: "official",
    pluginId: "calendar-runtime",
  };
  const available = createPlugin({
    id: "calendar-runtime",
    name: "Calendar Plus",
    origin: "official",
    installed: false,
    state: "not-installed",
    install: installRequest,
  });
  const catalog = catalogFor(available, "catalog-calendar-runtime");
  const fixture = pageFixture({
    "plugins.catalog.get": () => catalog,
    "plugins.install": () => {
      const error = gatewayRequestError(
        "INVALID_REQUEST",
        "The staged plugin changed before installation. Try installing again.",
        {
          details: buildCapabilityConsentErrorDetails({
            pluginId: "calendar-runtime",
            reviewToken: "changed-artifact",
          }),
        },
      );
      retainGatewayResponsePayload(error, undefined);
      throw error;
    },
  });
  const { page, find } = await fixture.mount(
    pathForPluginCatalogEntry(catalog.plugin.id),
    createResult(available),
  );
  await clickPluginAction(page, "Install");
  await waitForSolid(() =>
    expect(find(rowAlert)?.textContent).toContain("The staged plugin changed before installation."),
  );
  expect(find("[data-plugin-consent]")).toBeNull();
  expect(find(rowAlert)?.textContent).toContain(
    "The Gateway did not confirm the installation outcome.",
  );
  expect(find(".plugin-install-action__button")?.textContent).not.toMatch(/retry/i);
  expect(fixture.calls("plugins.install")).toHaveLength(1);
  expect(fixture.request.mock.calls.some(([method]) => method === "plugins.inspect")).toBe(false);
});

it.each(["close", "retry"] as const)("handles inspection failure then %s", async (outcome) => {
  const first = deferred<ReturnType<typeof createInspectResult>>();
  const retry = deferred<ReturnType<typeof createInspectResult>>();
  let inspections = 0;
  const fixture = pageFixture({
    "plugins.inspect": () =>
      ++inspections === 1
        ? createInspectResult()
        : inspections === 2
          ? first.promise
          : retry.promise,
    "plugins.setEnabled": () => {
      throw consentError("review-required");
    },
  });
  const { page, find } = await fixture.mount(
    undefined,
    createResult(createPlugin({ origin: "global" })),
  );
  await clickPluginSwitch(page, "Workboard", false);
  const dialog = () => find(consentSelector);
  const loading = () => {
    expect(dialog()?.querySelector('[role="status"]')).not.toBeNull();
    expect(consentAction(page)?.disabled).toBe(true);
  };
  await waitForSolid(loading);
  first.reject(
    outcome === "close"
      ? new Error("Inspection unavailable")
      : unavailable("Inspection unavailable"),
  );
  await waitForText(page, "Inspection unavailable", `${consentSelector} [role="alert"]`);
  expect(consentAction(page)?.disabled).toBe(true);
  dialog()?.querySelector<HTMLButtonElement>('[role="alert"] button')?.click();
  await waitForSolid(() => {
    expect(inspections).toBe(3);
    loading();
  });
  if (outcome === "close") {
    dialog()?.querySelector<HTMLButtonElement>("openclaw-modal-actions button")?.click();
    await waitForSolid(() => expect(dialog()).toBeNull());
  }
  retry.resolve(createInspectResult());
  if (outcome === "close") {
    await settlePlugins();
    expect(dialog()).toBeNull();
  } else {
    await waitForSolid(() => expect(consentAction(page)?.disabled).toBe(false));
  }
  expect(fixture.calls("plugins.setEnabled")).toHaveLength(1);
});

it("requires fresh inspection and acknowledgement when a reviewed capability surface changes", async () => {
  const plugin = createPlugin({ origin: "global" });
  const updated = createPlugin({ ...plugin, enabled: true, state: "enabled" });
  const inspection = createInspectResult({
    reviewToken: "fresh-inspected-token",
    plugin: {
      id: "workboard",
      name: "Authoritative Workboard",
      origin: "global",
      installed: true,
      enabled: false,
    },
    declared: { ...createInspectResult().declared, tools: ["workboard_review"] },
  });
  const details = buildCapabilityConsentErrorDetails({
    pluginId: "workboard",
    reviewToken: "older-compact-token",
    widened: { tools: ["workboard_review"] },
    acceptedAt: "2026-08-20T14:03:00Z",
  });
  const changedInspection = createInspectResult({
    ...inspection,
    reviewToken: "changed-inspected-token",
    declared: { ...inspection.declared, tools: ["workboard_review", "workboard_manage"] },
  });
  const enableAttempt = deferred<never>();
  const reinspection = deferred<ReturnType<typeof createInspectResult>>();
  let inspections = 0;
  let acknowledgements = 0;
  const fixture = pageFixture({
    "plugins.inspect": () => {
      inspections += 1;
      return inspections === 1
        ? createInspectResult()
        : inspections === 2
          ? inspection
          : reinspection.promise;
    },
    "plugins.setEnabled": (params) => {
      if (typeof params !== "object" || !params || !("acknowledgeCapabilities" in params)) {
        return enableAttempt.promise;
      }
      if (++acknowledgements === 1) {
        throw consentError("changed-compact-token");
      }
      return { ok: true, plugin: updated, restartRequired: true };
    },
    "plugins.list": () => createResult(updated),
  });
  const { page, find } = await fixture.mount(undefined, createResult(plugin));

  await clickPluginSwitch(page, "Workboard", false);
  await waitForSolid(() =>
    expect(fixture.request).toHaveBeenCalledWith("plugins.setEnabled", enableRequest),
  );
  expect(fixture.calls("plugins.inspect")).toHaveLength(1);
  expect(find("[data-plugin-consent]")).toBeNull();
  enableAttempt.reject(
    gatewayRequestError("INVALID_REQUEST", "Capability consent required", { details }),
  );
  await waitForSolid(() => {
    const dialog = find(consentSelector);
    expect(dialog?.textContent).toContain("Authoritative Workboard");
    expect(dialog?.textContent).toContain("workboard_review");
  });
  expect(fixture.request).toHaveBeenCalledWith("plugins.inspect", { pluginId: "workboard" });

  consentAction(page)?.click();

  await waitForSolid(() =>
    expect(fixture.request).toHaveBeenCalledWith("plugins.setEnabled", {
      pluginId: "workboard",
      enabled: true,
      acknowledgeCapabilities: { reviewToken: inspection.reviewToken },
    }),
  );
  await waitForSolid(() => expect(inspections).toBe(3));
  await page.updateComplete;
  expect(consentAction(page)?.disabled).toBe(true);
  expect(findPluginSwitch(page, "Workboard")?.checked).toBe(false);
  expect(fixture.calls("plugins.setEnabled")).toHaveLength(2);

  reinspection.resolve(changedInspection);
  await waitForSolid(() => {
    const dialog = find(consentSelector);
    expect(dialog?.textContent).toContain("workboard_manage");
    expect(consentAction(page)?.disabled).toBe(false);
  });
  expect(findPluginSwitch(page, "Workboard")?.checked).toBe(false);
  expect(fixture.calls("plugins.setEnabled")).toHaveLength(2);

  consentAction(page)?.click();

  await waitForSolid(() => expect(findPluginSwitch(page, "Workboard")?.checked).toBe(true));
  expect(fixture.calls("plugins.setEnabled").map(([, params]) => params)).toEqual([
    enableRequest,
    {
      ...enableRequest,
      acknowledgeCapabilities: { reviewToken: inspection.reviewToken },
    },
    {
      ...enableRequest,
      acknowledgeCapabilities: { reviewToken: changedInspection.reviewToken },
    },
  ]);
  await page.updateComplete;
  expect(find(consentSelector)).toBeNull();
});

it("discards stale consent inspections after reconnect", async () => {
  const plugin = createPlugin({ origin: "global" });
  const pendingInspection = deferred<ReturnType<typeof createInspectResult>>();
  let inspections = 0;
  const fixture = pageFixture({
    "plugins.inspect": () => {
      inspections += 1;
      return inspections === 2
        ? pendingInspection.promise
        : createInspectResult({ reviewToken: "fresh-review" });
    },
    "plugins.setEnabled": (params) => {
      if (typeof params !== "object" || !params || !("acknowledgeCapabilities" in params)) {
        throw consentError("fresh-review");
      }
      return {
        ok: true,
        plugin: createPlugin({ ...plugin, enabled: true, state: "enabled" }),
        restartRequired: true,
      };
    },
    "plugins.list": () => createResult(plugin),
  });
  const { page, find } = await fixture.mount(undefined, createResult(plugin));

  await clickPluginSwitch(page, "Workboard", false);
  await waitForSolid(() =>
    expect(find("openclaw-modal-dialog .plugins-consent__hint")).not.toBeNull(),
  );
  fixture.emit(fixture.client, false);
  fixture.emit(fixture.client, true);
  pendingInspection.resolve(createInspectResult({ reviewToken: "stale-review" }));
  await page.updateComplete;

  expect(find("openclaw-modal-dialog")).toBeNull();
  expect(fixture.calls("plugins.setEnabled").map(([, params]) => params)).toEqual([enableRequest]);
  await waitForSolid(() => expect(findPluginSwitch(page, "Workboard")?.checked).toBe(false));
  await clickPluginSwitch(page, "Workboard", false);
  await waitForSolid(() => expect(consentAction(page)?.disabled).toBe(false));
  consentAction(page)?.click();

  await waitForSolid(() =>
    expect(fixture.request).toHaveBeenCalledWith("plugins.setEnabled", {
      pluginId: "workboard",
      enabled: true,
      acknowledgeCapabilities: { reviewToken: "fresh-review" },
    }),
  );
});

function createQueuedRuntimeConfig(client: ReturnType<typeof createClient>["client"]) {
  const queued = deferred();
  const release = deferred();
  const harness = createRuntimeConfigHarness(
    vi.fn(async () => undefined),
    { configFormDirty: false, lastError: null },
    () => client,
  );
  harness.runtimeConfig.runExternalMutation = async (task, options) => {
    queued.resolve();
    await release.promise;
    if (options?.canDispatch && !options.canDispatch()) {
      return {
        ok: false,
        reason: "unavailable",
        error: options.dispatchError ?? "Mutation scope changed before dispatch.",
      };
    }
    return { ok: true, value: await task(client), refresh: { ok: true } };
  };
  return { harness, queued: queued.promise, release };
}

it("retains a failed uninstall, resumes inspection, and allows retry", async () => {
  const plugin = createPlugin({ id: "calendar", name: "Calendar", removable: true });
  const removing = deferred<never>();
  let inspectionReads = 0;
  let uninstallAttempts = 0;
  const fixture = pageFixture({
    "plugins.inspect": () => {
      inspectionReads += 1;
      return createInspectResult({
        plugin,
        overview: { readme: inspectionReads === 1 ? "# Existing plugin" : "# Still installed" },
      });
    },
    "plugins.uninstall": () => {
      uninstallAttempts += 1;
      return uninstallAttempts === 1 ? removing.promise : removalResult(plugin.id);
    },
    "plugins.list": () => createResult(uninstallAttempts < 2 ? plugin : []),
  });
  const { page, find } = await fixture.mount("/settings/plugins/calendar", createResult(plugin));
  await waitForText(page, "Existing plugin");
  await clickPluginAction(page, "Uninstall Calendar");
  await waitForSolid(() =>
    expect(fixture.request).toHaveBeenCalledWith("plugins.uninstall", { pluginId: plugin.id }),
  );
  expect(page.textContent).toContain("Existing plugin");
  expect(find<HTMLButtonElement>('[aria-label="Uninstall Calendar"]')?.disabled).toBe(true);
  expect(inspectionReads).toBe(1);
  removing.reject(unavailable("Plugin removal was refused."));
  await settlePlugins();
  await waitForText(page, "Still installed");
  expect(find(rowAlert)?.textContent).toContain("Plugin removal was refused.");
  expect(find<HTMLButtonElement>('[aria-label="Uninstall Calendar"]')?.disabled).toBe(false);
  await clickPluginAction(page, "Uninstall Calendar");
  await waitForSolid(() => expect(uninstallAttempts).toBe(2));
  await waitForSolid(() => expect(find('[aria-label="Uninstall Calendar"]')).toBeNull());
  expect(find(".plugins-row-message")).toBeNull();
});

it.each(["removed", "available", "navigated", "failed"] as const)(
  "reconciles a local discovery uninstall with %s selection",
  async (outcome) => {
    const plugin = createPlugin({
      id: "calendar",
      name: "Calendar",
      origin: outcome === "available" ? "official" : "global",
      removable: true,
      catalogId: "local_Y2FsZW5kYXI",
    });
    const other = createPlugin({ id: "other", name: "Other", catalogId: "local_b3RoZXI" });
    const catalog = catalogFor(plugin, "local_Y2FsZW5kYXI", true);
    const otherCatalog = catalogFor(other, "local_b3RoZXI", true);
    const available = availablePlugin(plugin);
    const removing = deferred<unknown>();
    let removed = false;
    let missingCatalogReads = 0;
    const fixture = pageFixture({
      "plugins.catalog.get": (params) => {
        if ((params as { id: string }).id === otherCatalog.plugin.id) {
          return otherCatalog;
        }
        if (!removed) {
          return catalog;
        }
        if (outcome !== "available") {
          missingCatalogReads += 1;
          throw gatewayRequestError("INVALID_REQUEST", "Local plugin not found");
        }
        return {
          ...catalog,
          plugin: {
            ...catalog.plugin,
            local: {
              ...catalog.plugin.local,
              installed: false,
              enabled: false,
              state: "not-installed",
              action: "install",
              install: { source: "official", pluginId: plugin.id },
            },
          },
        };
      },
      "plugins.inspect": (params) =>
        createInspectResult({
          plugin: (params as { pluginId: string }).pluginId === other.id ? other : plugin,
        }),
      "plugins.uninstall": () => removing.promise,
      "plugins.list": () => createResult(outcome === "available" ? [available, other] : [other]),
    });
    const { page, find } = await fixture.mount(
      `/plugins/${catalog.plugin.id}`,
      createResult([plugin, other]),
    );
    await waitForSolid(() => expect(find("h1")?.textContent).toBe("Calendar"));
    await clickPluginAction(page, "Uninstall Calendar");
    await waitForSolid(() =>
      expect(find('[aria-label="Uninstall Calendar"]')?.getAttribute("aria-busy")).toBe("true"),
    );
    if (outcome === "navigated") {
      page.routeData = fixture.route(
        `/plugins/${otherCatalog.plugin.id}`,
        createResult([plugin, other]),
      );
      await waitForSolid(() => expect(find("h1")?.textContent).toBe("Other"));
    }
    removed = true;
    if (outcome === "failed") {
      removing.reject(
        gatewayRequestError(
          "UNAVAILABLE",
          "Plugin files were removed, but runtime activation failed.",
        ),
      );
    } else {
      removing.resolve(removalResult(plugin.id));
    }
    await settlePlugins();
    await page.updateComplete;
    expect(missingCatalogReads).toBe(0);
    if (outcome === "removed" || outcome === "failed") {
      await waitForSolid(() =>
        expect(fixture.context.replace).toHaveBeenCalledWith("plugins", { pathname: "/plugins" }),
      );
      if (outcome === "failed") {
        expect(find(rowAlert)?.textContent).toContain(
          "Plugin files were removed, but runtime activation failed.",
        );
      }
    } else {
      expect(fixture.context.replace).not.toHaveBeenCalled();
      if (outcome === "available") {
        await waitForSolid(() => expect(find("openclaw-plugin-install-action")).not.toBeNull());
      } else {
        expect(find("h1")?.textContent).toBe("Other");
      }
    }
  },
);

it.each(["confirmation", "queue"] as const)(
  "rejects uninstall after Gateway replacement during %s",
  async (phase) => {
    const result = createResult([createPlugin(), removablePlugin()]);
    const fixture = pageFixture({
      "plugins.inspect": () =>
        createInspectResult(phase === "confirmation" ? { plugin: removablePlugin() } : {}),
    });
    const { client: replacementClient, request: replacementRequest } = createClient(
      async (method) => {
        if (method === "plugins.list") {
          return result;
        }
        if (method === "plugins.inspect") {
          return createInspectResult();
        }
        throw new Error(`Unexpected method ${method}`);
      },
    );
    const config = phase === "queue" ? createQueuedRuntimeConfig(fixture.client) : undefined;
    const { page } = await mountPage(
      createContext(fixture.gateway, undefined, undefined, config?.harness),
      fixture.route("/settings/plugins/community-thing", result),
    );
    const confirmation = deferred<boolean>();
    if (!config) {
      vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
    }
    await clickPluginAction(page, uninstallLabel);
    if (config) {
      await config.queued;
    } else {
      await waitForSolid(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
    }
    fixture.emit(replacementClient, true);
    if (config) {
      await page.updateComplete;
      config.release.resolve();
    } else {
      confirmation.resolve(true);
    }
    await settlePlugins();
    expect(fixture.calls("plugins.uninstall")).toHaveLength(0);
    expect(methodCalls(replacementRequest, "plugins.uninstall")).toHaveLength(0);
  },
);

it("requires a fresh install-policy review after reconnect", async () => {
  const available = createPlugin({
    id: "community-thing",
    name: "Community Thing",
    origin: "global",
    installed: false,
    state: "not-installed",
    install: { source: "official", pluginId: "community-thing" },
  });
  const catalog = catalogFor(available, "catalog-community-thing");
  let installCalls = 0;
  const fixture = pageFixture({
    "plugins.catalog.get": () => catalog,
    "plugins.list": () => createResult(available),
    "plugins.install": (params) => {
      installCalls += 1;
      if (!(params as PluginInstallRequest).acknowledgeInstallPolicyWarning) {
        throw gatewayRequestError("INVALID_REQUEST", "install requires review", {
          details: {
            installPolicyCode: "install_policy_warning_acknowledgement_required",
            targetName: "community-thing",
            targetType: "plugin",
            requestMode: "install",
            reason: "Review this plugin before installing it.",
          },
        });
      }
      return {
        ok: true,
        plugin: { ...available, installed: true },
        restartRequired: true,
      } satisfies PluginMutationResult;
    },
  });
  const { page } = await fixture.mount(
    pathForPluginCatalogEntry(catalog.plugin.id),
    createResult(available),
  );

  await clickPluginAction(page, "Install");
  await waitForText(page, "Review this plugin before installing it.");
  expect(installCalls).toBe(1);
  expect(showConfirmDialog).not.toHaveBeenCalled();
  fixture.emit(fixture.client, false);
  fixture.emit(fixture.client, true);
  await clickPluginAction(page, "Continue installation");
  await waitForText(page, "request a new review");
  expect(installCalls).toBe(1);
  await clickPluginAction(page, "Install");
  await waitForSolid(() => expect(installCalls).toBe(2));
  await waitForSolid(() => {
    const continueButton = [...page.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Continue installation",
    );
    expect(continueButton?.disabled).toBe(false);
  });
  await clickPluginAction(page, "Continue installation");
  await waitForSolid(() => expect(installCalls).toBe(3));
  expect(showConfirmDialog).not.toHaveBeenCalled();
});

it.each(["settled", "navigated", "hub-adopted"] as const)(
  "restores removed-plugin focus for a %s catalog read",
  async (outcome) => {
    const plugin = createPlugin({
      id: "calendar",
      name: "Calendar",
      origin: "official",
      removable: true,
      catalogId: "catalog-calendar",
    });
    const available = availablePlugin(plugin);
    const catalog = catalogFor(plugin, "catalog-calendar");
    catalog.detail.readme = "# Calendar metadata";
    const refreshed = catalogFor(available, catalog.plugin.id);
    const other = createPlugin({ id: "other", name: "Other", installed: false });
    const otherCatalog = catalogFor(other, "catalog-other");
    const pending = deferred<unknown>();
    let removed = false;
    const fixture = pageFixture({
      // SAFETY: the catalog loader passes its validated request shape to this test client.
      "plugins.catalog.get": (params) =>
        (params as { id: string }).id === otherCatalog.plugin.id
          ? otherCatalog
          : removed
            ? pending.promise
            : catalog,
      "plugins.inspect": () => createInspectResult({ plugin }),
      "plugins.uninstall": () => {
        removed = true;
        return removalResult(plugin.id);
      },
      "plugins.list": () => createResult(removed ? available : plugin),
      "plugins.catalog.browse": () => ({ items: [], categories: [] }),
      "plugins.catalog.categories": () => ({ categories: [] }),
    });
    const detailPath = pathForPluginCatalogEntry(catalog.plugin.id);
    const { page, find } = await fixture.mount(
      outcome === "hub-adopted" ? "/plugins" : detailPath,
      createResult(plugin),
    );
    if (outcome === "hub-adopted") {
      page.routeData = fixture.route(detailPath, createResult(plugin));
    }
    await waitForSolid(() => expect(find('[aria-label="Uninstall Calendar"]')).not.toBeNull());
    await waitForText(page, "Calendar metadata");
    await page.updateComplete;
    // SAFETY: waitForSolid above established the control exists before focus is exercised.
    const trigger = find<HTMLButtonElement>('[aria-label="Uninstall Calendar"]')!;
    const readsBefore = fixture.calls("plugins.catalog.get").length;
    trigger.focus();
    await clickPluginAction(page, "Uninstall Calendar");
    await waitForSolid(() =>
      expect(fixture.calls("plugins.catalog.get")).toHaveLength(readsBefore + 1),
    );
    if (outcome === "navigated") {
      page.routeData = fixture.route(
        pathForPluginCatalogEntry(otherCatalog.plugin.id),
        createResult(other),
      );
      await waitForSolid(() => expect(find("h1")?.textContent).toBe("Other"));
      pending.reject(new Error("Retired detail"));
      await settlePlugins();
      expect(document.activeElement).toBe(document.body);
      expect(page.textContent).not.toContain("Retired detail");
    } else {
      pending.resolve(refreshed);
      await waitForSolid(() => {
        const title = find("h1");
        expect(title?.textContent).toBe("Calendar");
        expect(document.activeElement).toBe(title);
      });
      expect(fixture.calls("plugins.catalog.get")).toHaveLength(readsBefore + 1);
    }
    expect(find('[aria-label="Uninstall Calendar"]')).toBeNull();
  },
);

it("restarts a selected inspection when loader inventory replaces its row", async () => {
  const old = deferred<ReturnType<typeof createInspectResult>>();
  const current = deferred<ReturnType<typeof createInspectResult>>();
  const plugin = createPlugin({
    origin: "global",
    version: "1.2.3",
    clawhubPackage: "workboard",
    clawhubFamily: "bundle-plugin",
  });
  let inspections = 0;
  const fixture = pageFixture({
    "plugins.inspect": () => (++inspections === 1 ? old.promise : current.promise),
  });
  Object.assign(fixture.context, {
    agents: { state: { agentsList: null } },
    agentSelection: { state: { selectedId: "main" } },
  });
  const path = "/settings/plugins/workboard";
  const { page } = await fixture.mount(path, createResult(plugin));
  await fixture.waitForCall("plugins.inspect");
  const gateway = fixture.context.gateway;
  const fresh = { ...plugin, description: "Fresh inventory" };
  page.routeData = {
    location: fixture.route(path).location,
    inventory: {
      gateway,
      gatewaySnapshot: gateway.snapshot,
      generation: gateway.snapshot.pluginCapabilities?.generation,
      signal: new AbortController().signal,
      result: Promise.resolve({ value: createResult(fresh) }),
    },
  };
  await waitForText(page, "Fresh inventory");
  expect(fixture.calls("plugins.list")).toHaveLength(0);
  await waitForSolid(() => expect(inspections).toBe(2));
  const inspection = (text: string) =>
    createInspectResult({
      plugin: {
        ...fresh,
        description: text,
        clawhubRelease: {
          packageName: "workboard",
          version: "1.2.3",
          recommendedPrompts: [text + " prompt"],
        },
      },
      source: { kind: "clawhub", packageName: "workboard" },
    });
  current.resolve(inspection("Active details"));
  await waitForText(page, "Active details prompt");
  old.resolve(inspection("Stale details"));
  await settlePlugins();
  expect(page.textContent).toContain("Active details prompt");
  expect(page.textContent).not.toContain("Stale details");
  expect(inspections).toBe(2);
});

it("keeps pending tool details when the loader returns an equivalent installed row", async () => {
  const tools = deferred<unknown>();
  const plugin = createPlugin({ origin: "global", version: "1.2.3" });
  const fixture = pageFixture({
    "plugins.inspect": () =>
      createInspectResult({
        plugin,
        declared: { ...createInspectResult().declared, tools: ["workboard_review"] },
      }),
    "tools.catalog": () => tools.promise,
  });
  fixture.emit(fixture.client, true, {
    hello: gatewayHelloForMethods(["plugins.inspect", "plugins.list", "tools.catalog"]),
  });
  const path = "/settings/plugins/workboard";
  const { page } = await fixture.mount(path, createResult(plugin));
  await waitForText(page, "workboard_review");
  const gateway = fixture.context.gateway;
  page.routeData = {
    location: fixture.route(path).location,
    inventory: {
      gateway,
      gatewaySnapshot: gateway.snapshot,
      generation: gateway.snapshot.pluginCapabilities?.generation,
      signal: new AbortController().signal,
      result: Promise.resolve({ value: createResult(structuredClone(plugin)) }),
    },
  };
  await settlePlugins();
  tools.resolve({
    groups: [
      {
        pluginId: plugin.id,
        tools: [
          {
            id: "workboard_review",
            label: "Review tasks",
            fullDescription: "Check workboard assignments.",
          },
        ],
      },
    ],
  });
  await waitForText(page, "Review tasks");
  expect(fixture.calls("plugins.inspect")).toHaveLength(1);
  expect(fixture.calls("tools.catalog")).toHaveLength(1);
});
