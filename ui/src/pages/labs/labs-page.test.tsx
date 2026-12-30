/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { createRouter, definePage } from "@openclaw/uirouter";
import { onSettled } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSnapshot } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { i18n } from "../../i18n/index.ts";
import {
  invalidateConfigConnection,
  type ConfigAutoSaveStatus,
} from "../../lib/config/config-state-model.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { LabsPage } from "./labs-page.tsx";

type RuntimeConfigState = {
  connected: boolean;
  configLoading: boolean;
  configNeedsApply?: boolean;
  configAutoSaveStatus: ConfigAutoSaveStatus;
  configSnapshot: ConfigSnapshot | null;
  lastError: string | null;
};

function createRuntimeConfig(sourceConfig: Record<string, unknown>) {
  const state: RuntimeConfigState = {
    connected: true,
    configLoading: false,
    configAutoSaveStatus: "idle",
    configSnapshot: { hash: "config-hash", sourceConfig },
    lastError: null,
  };
  const listeners = new Set<(state: RuntimeConfigState) => void>();
  return {
    state,
    notify: () => listeners.forEach((listener) => listener(state)),
    ensureLoaded: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    patch: vi.fn(async (_input: { raw: Record<string, unknown>; note: string }) => true),
    subscribe(listener: (state: RuntimeConfigState) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

async function mountPage(
  sourceConfig: Record<string, unknown> = {},
  request = vi.fn(),
  refresh = { ok: true, error: "" },
) {
  const runtimeConfig = createRuntimeConfig(sourceConfig);
  const connected = createApplicationGatewaySnapshot({
    client: { request } as unknown as GatewayBrowserClient,
    phase: "connected",
  });
  const { gateway, publish } = createApplicationGateway(connected);
  Object.assign(runtimeConfig, {
    runExternalMutation: async (task: (client: GatewayBrowserClient) => Promise<unknown>) => ({
      ok: true,
      value: await task(connected.client!),
      refresh,
    }),
  });
  const router = createRouter({
    routes: [
      definePage({ id: "labs", path: "/labs", component: () => ({}) }),
      definePage({ id: "usage", path: "/usage", component: () => ({}) }),
    ],
  });
  const context = {
    basePath: "",
    gateway,
    runtimeConfig,
    router,
  } as unknown as ApplicationContext;
  const provider = createSolidApplicationContextProvider(context);
  const { container: page, unmount } = mountSolid(
    () => {
      onSettled(() => () => router.stop());
      return <LabsPage />;
    },
    { wrapper: provider.wrapper },
  );
  await waitForSolid(() => expect(page.querySelector(".settings-page")).not.toBeNull());
  return { page, runtimeConfig, connected, publish, router, unmount };
}

function labRow(page: HTMLElement, title: string) {
  const row = [...page.querySelectorAll<HTMLElement>(".settings-row")].find(
    (candidate) => candidate.querySelector(".settings-row__title")?.textContent?.trim() === title,
  );
  if (!row) {
    throw new Error(`${title} row not rendered`);
  }
  return row;
}

function labToggle(page: HTMLElement, title = "Speech bubbles") {
  const toggle = labRow(page, title).querySelector<HTMLInputElement>('input[role="switch"]');
  if (!toggle) {
    throw new Error(`${title} toggle not rendered`);
  }
  return toggle;
}

function changeToggle(toggle: HTMLInputElement, checked: boolean) {
  toggle.checked = checked;
  toggle.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

async function expectPatch(
  runtimeConfig: ReturnType<typeof createRuntimeConfig>,
  raw: Record<string, unknown>,
  feature: string,
) {
  await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
  expect(runtimeConfig.patch.mock.calls[0]?.[0]).toEqual({ raw, note: `labs: update ${feature}` });
}

const experimental = (values: Record<string, unknown>) => ({
  gateway: { controlUi: { experimental: values } },
});
const hostDesktop = (value: Record<string, unknown>) => ({ desktop: { host: value } });
const workerDesktop = (desktop: boolean) => ({ cloudWorkers: { desktop } });
const hostEnabled = (enabled: boolean) => hostDesktop({ enabled });
const openclawId = (value: Record<string, unknown>) => ({ gateway: { openclawId: value } });

async function startSave(title = "Speech bubbles") {
  const mounted = await mountPage();
  const pendingPatch = deferred<boolean>();
  mounted.runtimeConfig.patch.mockImplementationOnce(() => pendingPatch.promise);
  const toggle = labToggle(mounted.page, title);
  changeToggle(toggle, true);
  return { ...mounted, pendingPatch, toggle };
}

beforeEach(() => i18n.setLocale("en"));

describe("LabsPage", () => {
  it("defaults predictions off with Utility and saves each model without enabling the lab", async () => {
    const { page, runtimeConfig } = await mountPage();
    const toggle = labToggle(page, "Composer predictions");
    expect(toggle.checked).toBe(false);
    const select = page.querySelector<HTMLSelectElement>('select[aria-label="Prediction model"]')!;
    expect(select.closest(".settings-row--nested")).not.toBeNull();
    expect(select.value).toBe("utility");
    for (const model of ["conversation", "default", "utility"]) {
      runtimeConfig.patch.mockClear();
      select.value = model;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await expectPatch(
        runtimeConfig,
        experimental({ composerPredictions: { model } }),
        "predictionModel",
      );
      await waitForSolid(() => expect(select.disabled).toBe(false));
      expect(toggle.checked).toBe(false);
    }
    runtimeConfig.patch.mockClear();
    toggle.click();
    await expectPatch(
      runtimeConfig,
      experimental({ composerPredictions: { enabled: true } }),
      "composerPredictions",
    );
  });

  it("shows who can change local embeddings instead of a switch for read-only users", async () => {
    const { page, connected, publish } = await mountPage();
    publish({
      ...connected,
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.read"] },
      },
    });
    await waitForSolid(() =>
      expect(labRow(page, "Local embeddings").textContent).toContain("Ask an administrator"),
    );
    expect(labRow(page, "Local embeddings").querySelector('[role="switch"]')).toBeNull();
  });

  it("enables local embeddings only after the official plugin is installed", async () => {
    const install = deferred<{ plugin: { enabled: boolean }; restartRequired: boolean }>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ plugins: [] })
      .mockReturnValueOnce(install.promise)
      .mockResolvedValueOnce({ state: "off" });
    const { page, runtimeConfig, unmount } = await mountPage({}, request);
    changeToggle(labToggle(page, "Local embeddings"), true);
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("plugins.install", {
        source: "official",
        pluginId: "onnx",
        enable: true,
      }),
    );
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
    unmount();
    install.resolve({ plugin: { enabled: true }, restartRequired: false });
    await expectPatch(
      runtimeConfig,
      { agents: { defaults: { experimental: { localEmbeddings: true } } } },
      "localEmbeddings",
    );
  });

  it.each([
    [true, "Restart OpenClaw"],
    [false, "Refresh the page"],
  ] as const)(
    "shows the next step after installation (restart required: %s)",
    async (restartRequired, message) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ plugins: [] })
        .mockResolvedValueOnce({ plugin: { enabled: true }, restartRequired });
      const { page, runtimeConfig } = await mountPage({}, request, { ok: false, error: "timeout" });
      changeToggle(labToggle(page, "Local embeddings"), true);
      await waitForSolid(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(message),
      );
      expect(runtimeConfig.patch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      gatewayRequestError("INVALID_REQUEST", "Capability consent required", {
        details: buildCapabilityConsentErrorDetails({ pluginId: "onnx", reviewToken: "review" }),
      }),
      "In Plugins, review",
    ],
    [gatewayRequestError("UNAVAILABLE", "Busy", { retryable: true }), "Try turning on"],
  ] as const)("shows ONNX recovery beside the switch for %s", async (error, message) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ plugins: [{ id: "onnx", installed: true, enabled: false }] })
      .mockRejectedValueOnce(error);
    const { page, runtimeConfig } = await mountPage({}, request);
    changeToggle(labToggle(page, "Local embeddings"), true);
    await waitForSolid(() => {
      const row = labRow(page, "Local embeddings");
      expect(row.querySelector('[role="alert"]')?.textContent).toContain(message);
    });
    expect(labToggle(page, "Local embeddings").checked).toBe(false);
    expect(runtimeConfig.patch).not.toHaveBeenCalled();
  });

  const statusTimeout = () =>
    new GatewayProtocolRequestTimeoutError({
      method: "onnx.embeddings.status",
      timeoutMs: 30_000,
      requestSent: true,
    });
  it.each([
    [new Error("Unknown method"), "Install, update or enable ONNX"],
    [statusTimeout(), "Try turning on Local embeddings again"],
  ] as const)(
    "leaves the switch off and explains how to recover from %s",
    async (error, message) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ plugins: [{ id: "onnx", installed: true, enabled: true }] })
        .mockRejectedValueOnce(error);
      const { page, runtimeConfig, connected, publish } = await mountPage({}, request);
      changeToggle(labToggle(page, "Local embeddings"), true);
      await waitForSolid(() => expect(page.textContent).toContain(message));
      publish({ ...connected, pluginCapabilities: { ok: true, generation: 2, descriptors: [] } });
      flush();
      expect(labRow(page, "Local embeddings").textContent).toContain(message);
      if (!(error instanceof GatewayProtocolRequestTimeoutError)) {
        expect(page.querySelector('[role="alert"] a')?.getAttribute("href")).toBe(
          "https://docs.openclaw.ai/plugins/onnx#local-embeddings",
        );
      } else {
        request.mockResolvedValue({ state: "ready" });
        runtimeConfig.state.configSnapshot = {
          hash: "enabled-elsewhere",
          sourceConfig: { agents: { defaults: { experimental: { localEmbeddings: true } } } },
        };
        runtimeConfig.notify();
        await waitForSolid(() => expect(page.textContent).toContain("Model ready."));
        runtimeConfig.state.configSnapshot = { hash: "off", sourceConfig: {} };
        runtimeConfig.notify();
        await waitForSolid(() => expect(page.textContent).toContain("Install the ONNX plugin"));
      }
      expect(runtimeConfig.patch).not.toHaveBeenCalled();
    },
  );

  it("rechecks a remote stop after the first status read times out with an edit pending", async () => {
    const retry = deferred<{ state: string }>();
    const request = vi.fn().mockRejectedValueOnce(statusTimeout()).mockReturnValue(retry.promise);
    const { page, runtimeConfig } = await mountPage(
      { agents: { defaults: { experimental: { localEmbeddings: true } } } },
      request,
    );
    runtimeConfig.state.configNeedsApply = true;
    runtimeConfig.state.configSnapshot!.appliedConfigHash = "running";
    runtimeConfig.notify();
    flush();
    expect(request).toHaveBeenCalledOnce();
    runtimeConfig.state.configSnapshot = {
      hash: "off",
      appliedConfigHash: "running",
      sourceConfig: {},
    };
    runtimeConfig.notify();
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(2));
    const row = labRow(page, "Local embeddings");
    expect(row.textContent).not.toContain("to turn off Local embeddings");
    retry.resolve({ state: "ready" });
    await waitForSolid(() => expect(row.textContent).toContain("to turn off Local embeddings"));
  });

  it.each(["Labs", "another session"])("keeps Apply after a stop from %s", async (source) => {
    const previous = deferred<{ state: string }>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ state: "off" })
      .mockResolvedValueOnce({ state: "off" })
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValue({ state: "ready" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { page, runtimeConfig, connected, unmount } = await mountPage(
        { agents: { defaults: { experimental: { localEmbeddings: true } } } },
        request,
      );
      runtimeConfig.state.configSnapshot!.appliedConfigHash = "active";
      runtimeConfig.state.configNeedsApply = true;
      runtimeConfig.notify();
      await waitForSolid(() => expect(page.textContent).toContain("Apply changes"));
      await vi.advanceTimersByTimeAsync(3000);
      expect(request).toHaveBeenCalledOnce();
      runtimeConfig.state.configNeedsApply = false;
      runtimeConfig.notify();
      await waitForSolid(() => expect(page.textContent).toContain("Preparing the model"));
      await vi.advanceTimersByTimeAsync(3000);
      runtimeConfig.state.configSnapshot!.appliedConfigHash = "running";
      runtimeConfig.notify();
      flush();
      previous.resolve({ state: "failed" });
      await vi.advanceTimersByTimeAsync(3000);
      await waitForSolid(() => expect(page.textContent).toContain("Model ready."));
      request.mockRejectedValue(statusTimeout());
      if (source === "Labs") {
        changeToggle(labToggle(page, "Local embeddings"), false);
        await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());
      }
      runtimeConfig.state.configSnapshot = {
        hash: "off",
        appliedConfigHash: "running",
        sourceConfig: {},
      };
      runtimeConfig.state.configNeedsApply = true;
      runtimeConfig.notify();
      await waitForSolid(() => expect(page.textContent).toContain("to turn off Local embeddings"));
      await vi.advanceTimersByTimeAsync(1000);
      unmount();

      const probe = vi.fn().mockResolvedValue({ state: "off" });
      const reopened = await mountPage({}, probe);
      reopened.runtimeConfig.state.configSnapshot!.appliedConfigHash = "running";
      reopened.runtimeConfig.state.configNeedsApply = true;
      reopened.runtimeConfig.notify();
      reopened.publish({
        ...reopened.connected,
        pluginCapabilities: { ok: true, descriptors: [], methods: ["onnx.embeddings.status"] },
      });
      flush();
      await vi.advanceTimersByTimeAsync(1000);
      expect(probe).not.toHaveBeenCalled();

      reopened.publish(connected);
      flush();
      await vi.advanceTimersByTimeAsync(1000);
      await waitForSolid(() =>
        expect(reopened.page.textContent).toContain("to turn off Local embeddings"),
      );
      reopened.runtimeConfig.state.configNeedsApply = false;
      reopened.runtimeConfig.notify();
      await waitForSolid(() =>
        expect(reopened.page.textContent).toContain("Install the ONNX plugin"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["failed", "Couldn’t prepare the model"],
    ["damaged", "move the model folder aside"],
    ["runtime", "Check the installation requirements"],
    ["permission", "write access to the model folder"],
  ])("refreshes readiness when the reloaded plugin reports %s", async (state, message) => {
    const request = vi.fn().mockResolvedValueOnce({ state: "ready" }).mockResolvedValue({ state });
    const { page, runtimeConfig, connected, publish } = await mountPage(
      {
        agents: { defaults: { experimental: { localEmbeddings: true } } },
      },
      request,
    );
    await waitForSolid(() => expect(page.textContent).toContain("Model ready."));
    publish({ ...connected, pluginCapabilities: { ok: true, generation: 2, descriptors: [] } });
    await waitForSolid(() => expect(page.textContent).toContain(message));
    changeToggle(labToggle(page, "Local embeddings"), false);
    await expectPatch(
      runtimeConfig,
      {
        agents: { defaults: { experimental: { localEmbeddings: null } } },
      },
      "localEmbeddings",
    );
  });

  it.each([
    [
      "Desktop on the computer running OpenClaw",
      "hostDesktop",
      false,
      hostDesktop({ enabled: true, managed: false, port: 5908, passwordFile: "/tmp/vnc-password" }),
      hostEnabled(false),
    ],
    ["Speech bubbles", "chatBubbles", true, {}, experimental({ chatBubbles: true })],
    ["Audio recordings", "audioRecordings", true, {}, experimental({ audioRecordings: true })],
    [
      "Desktop on the computer running OpenClaw",
      "hostDesktop",
      true,
      hostEnabled(false),
      hostEnabled(true),
    ],
    ["Cloud device desktop", "workerDesktop", true, workerDesktop(false), workerDesktop(true)],
    ["OpenClaw ID remote access", "openclawId", true, {}, openclawId({ enabled: true })],
    [
      "OpenClaw ID remote access",
      "openclawId",
      false,
      openclawId({ enabled: true, relayUrl: "https://relay.example.test/" }),
      openclawId({ enabled: false }),
    ],
  ])(
    "patches %s (%s) to %s through the canonical config flow: %j",
    async (label, feature, enabled, sourceConfig, expectedPatch) => {
      const { page, runtimeConfig } = await mountPage(sourceConfig);
      const toggle = labToggle(page, label);
      expect(toggle.checked).toBe(!enabled);
      changeToggle(toggle, enabled);
      await expectPatch(runtimeConfig, expectedPatch, feature);
      expect(runtimeConfig.refresh).not.toHaveBeenCalled();
    },
  );

  it("shows OpenClaw ID as a flag only, pointing to the account menu", async () => {
    const { page } = await mountPage(openclawId({ enabled: true }));
    const toggle = labToggle(page, "OpenClaw ID remote access");
    expect(toggle.checked).toBe(true);
    expect(page.textContent).toContain("from the account menu");
    expect(page.textContent).not.toContain("Make reachable");
    expect(page.textContent).not.toContain("Invite someone");
  });

  it("does not publish a retired save failure after a same-client reconnect", async () => {
    const { connected, publish, page, runtimeConfig, pendingPatch, toggle } = await startSave();
    await waitForSolid(() => expect(runtimeConfig.patch).toHaveBeenCalledOnce());

    await waitForSolid(() => {
      expect(toggle).toMatchObject({ checked: true, disabled: false });
      expect(toggle.hasAttribute("aria-disabled")).toBe(true);
      expect(labToggle(page, "Composer predictions").disabled).toBe(true);
    });
    runtimeConfig.state.configLoading = true;
    runtimeConfig.notify();
    await waitForSolid(() => expect(toggle.disabled).toBe(true));
    runtimeConfig.state.configLoading = false;
    runtimeConfig.notify();
    await waitForSolid(() => expect(toggle.disabled).toBe(false));
    toggle.click();
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    publish({ ...connected, phase: "reconnecting" });
    publish({ ...connected });
    await waitForSolid(() => {
      expect(toggle.checked).toBe(false);
      expect(toggle.hasAttribute("aria-disabled")).toBe(false);
      expect(labToggle(page, "Composer predictions").disabled).toBe(false);
    });
    pendingPatch.resolve(false);
    await pendingPatch.promise;
    flush();

    expect(page.querySelector('[role="alert"]')).toBeNull();
    expect(toggle.checked).toBe(false);
  });

  it("releases optimistic save presentation when navigation leaves Labs", async () => {
    const { page, runtimeConfig, router, pendingPatch, toggle } = await startSave();
    await waitForSolid(() => expect(toggle.checked).toBe(true));
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
    await router.navigate("usage", {});
    await waitForSolid(() => expect(toggle.checked).toBe(false));
    pendingPatch.reject(new Error("Retired save failed"));
    await waitForSolid(() => expect(page.querySelector('[role="alert"]')).toBeNull());
  });
});

describe("LabsPage Decision assistance", () => {
  it("keeps pending intent scoped through failure", async () => {
    const { page, runtimeConfig, pendingPatch, toggle } = await startSave("Decision assistance");
    await waitForSolid(() => {
      expect(toggle.checked).toBe(true);
      expect(toggle.hasAttribute("aria-disabled")).toBe(true);
    });
    expect(labRow(page, "Decision assistance").textContent).not.toContain("Preference saved.");
    runtimeConfig.state.configAutoSaveStatus = "rejected";
    runtimeConfig.state.lastError = "The setting was rejected";
    runtimeConfig.notify();
    pendingPatch.resolve(false);
    await pendingPatch.promise;
    await waitForSolid(() => {
      expect(labToggle(page, "Decision assistance").checked).toBe(false);
      expect(labRow(page, "Decision assistance").textContent).not.toContain(
        "Couldn’t load this setting",
      );
      expect(page.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(runtimeConfig.patch).toHaveBeenCalledOnce();
  });

  it.each(["missing", "loading", "read failure", "stale"])(
    "does not present %s configuration as an observed opt-out",
    async (state) => {
      const { page, runtimeConfig } = await mountPage({
        agents: { defaults: { experimental: { decisionAssistance: true } } },
      });
      if (state === "missing") {
        runtimeConfig.state.configSnapshot = null;
      }
      if (state === "loading") {
        runtimeConfig.state.configLoading = true;
      }
      if (state === "read failure") {
        runtimeConfig.state.lastError = "Configuration read failed";
      }
      if (state === "stale") {
        invalidateConfigConnection(runtimeConfig.state);
      }
      runtimeConfig.notify();
      flush();
      const row = labRow(page, "Decision assistance");
      expect(row.querySelector('input[role="switch"]')).toBeNull();
      expect(row.textContent).toContain(
        state === "loading" ? "Loading setting" : "Couldn’t load this setting",
      );
      expect(row.textContent).not.toContain("Default: Disabled");
      expect(runtimeConfig.patch).not.toHaveBeenCalled();
      if (state === "read failure") {
        row.querySelector<HTMLButtonElement>("button")!.click();
        expect(runtimeConfig.refresh).toHaveBeenCalledOnce();
        runtimeConfig.state.lastError = null;
        runtimeConfig.notify();
        flush();
        expect(labToggle(page, "Decision assistance").checked).toBe(true);
      }
    },
  );
});
