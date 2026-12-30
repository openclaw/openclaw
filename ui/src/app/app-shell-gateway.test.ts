/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_APPEARANCE_PREFERENCE_KEYS } from "../../../packages/gateway-protocol/src/schema/ui-appearance-preferences.ts";
import type { UsersPrefsGetResult } from "../../../packages/gateway-protocol/src/schema/users.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { configSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigCapabilityHarness,
  createDeferredSetServerMock,
  createConfigServerMock,
  createGatewayHarness,
} from "../lib/config/config-test-harness.ts";
import { createRuntimeConfigCapability } from "../lib/config/runtime-config-capability.ts";
import { gatewayRequestError } from "../test-helpers/gateway-errors.test-support.ts";
import { holdReconnectReply } from "../test-helpers/reconnect-reply.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  createProfileAppearanceGateway,
  createShellConfig,
  holdProfileAppearanceRead,
  profileAppearanceReply,
} from "./app-shell-gateway.test-support.ts";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import { createGatewayMetadataObserver } from "./gateway-observers.ts";
import { UI_NAVIGATION_PREFERENCE_KEYS } from "./server-prefs-state.ts";
import { pushServerUiPrefs, resetServerUiPrefsSync } from "./server-prefs.ts";
import { loadSettings, patchSettings } from "./settings.ts";

describe("ShellGatewayOwner profile appearance integration", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    resetServerUiPrefsSync();
  });

  afterEach(() => {
    resetServerUiPrefsSync();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    "holds automatic config during a foreground retry (explicit refresh: %s)",
    async (explicit) => {
      const { context, owner, snapshot } = createProfileAppearanceGateway(null);
      const request = vi.fn(async () => configSnapshot({}));
      const auth = { role: "operator", scopes: ["operator.read"] };
      const client = {
        gatewayUrl: "ws://profile.test",
        request,
        auth,
      } as unknown as GatewayBrowserClient;
      const { gateway, publish } = createGatewayHarness(client);
      publish(false);
      const coordinator = createConnectionBootstrapCoordinator();
      const release = holdReconnectReply(client, coordinator);
      const runtimeConfig = createRuntimeConfigCapability(gateway, {
        current: () => null,
        subscribe: () => () => undefined,
        scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
      });
      Object.assign(context, { runtimeConfig });
      try {
        publish(true);
        Object.assign(snapshot, gateway.snapshot);
        const ready = owner.ensureRuntimeConfig(snapshot, runtimeConfig);
        expect(request).not.toHaveBeenCalled();
        if (explicit) {
          await runtimeConfig.refreshDisplay();
          expect(request).toHaveBeenCalledTimes(1);
        }
        release();
        await ready;
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      } finally {
        runtimeConfig.dispose();
      }
    },
  );

  it("replays offline preferences when hello precedes the config owner's connection publication", async () => {
    let config = { ui: { prefs: { accent: "#112233" } } };
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.patch") {
        config = JSON.parse((params as { raw: string }).raw);
        return { config, hash: "patched" };
      }
      return configSnapshot(config, "initial", JSON.stringify(config));
    });
    const { context, owner, snapshot } = createProfileAppearanceGateway(null);
    const client = { gatewayUrl: "ws://profile.test", request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    publish(false);
    const stopGateway = gateway.subscribe((next) => {
      Object.assign(snapshot, next);
      void owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    });
    const runtimeConfig = createRuntimeConfigCapability(gateway);
    Object.assign(context, { runtimeConfig });
    const stopConfig = runtimeConfig.subscribe(() => {
      void owner.ensureRuntimeConfig(snapshot, runtimeConfig);
    });
    try {
      pushServerUiPrefs(runtimeConfig, { accent: "#336699" });
      publish(true);
      await vi.dynamicImportSettled();
      await owner.ensureRuntimeConfig(snapshot, runtimeConfig);
      expect(request.mock.calls.filter(([method]) => method === "config.patch")).toEqual([
        [
          "config.patch",
          {
            raw: JSON.stringify({ ui: { prefs: { accent: "#336699" } } }),
            note: "control-ui prefs sync",
          },
        ],
      ]);
      expect(config.ui.prefs.accent).toBe("#336699");
    } finally {
      stopConfig();
      stopGateway();
      runtimeConfig.dispose();
    }
  });

  it.each(["context", "client", "profile", "config", "source", "offline", "reset"])(
    "discards lazy reconciliation after %s replacement",
    async (replacement) => {
      const { context, host, owner, snapshot, refreshTheme, request } =
        createProfileAppearanceGateway(null);
      patchSettings({ accent: "#112233" });
      const pending = owner.reconcileServerUiPrefs(context.runtimeConfig);
      if (replacement === "context") {
        Object.assign(host, { context: { ...context } });
      }
      if (replacement === "client") {
        snapshot.client = createProfileAppearanceGateway(null).snapshot.client;
      }
      if (replacement === "profile") {
        snapshot.selfUser = { id: "replacement" };
      }
      if (replacement === "config") {
        Object.assign(context.runtimeConfig.state, { configSnapshot: { config: {} } });
      }
      if (replacement === "source") {
        Object.assign(context, { runtimeConfig: { ...context.runtimeConfig } });
      }
      if (replacement === "offline") {
        snapshot.phase = "offline";
      }
      if (replacement === "reset") {
        owner.reset();
      }
      await pending;
      expect(loadSettings().accent).toBe("#112233");
      expect(refreshTheme).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(host.lastLocalePrefSignature).toBeNull();
    },
  );

  it.each(["bootstrap", "invalidation"])(
    "keeps %s and deduplicated callers pending through actual profile hydration",
    async (entry) => {
      const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
      const { readStarted, reply } = holdProfileAppearanceRead(request);
      if (entry === "invalidation") {
        owner.handleGatewayEvent({
          type: "event",
          event: "users.prefs.changed",
          payload: { profileId: "profile-owner", keys: ["ui.accent"] },
        });
        await readStarted.promise;
      }
      const ready =
        entry === "bootstrap"
          ? owner.ensureRuntimeConfig(snapshot, context.runtimeConfig)
          : owner.reconcileServerUiPrefs(context.runtimeConfig);
      if (entry === "bootstrap") {
        expect(owner.ensureRuntimeConfig(snapshot, context.runtimeConfig)).toBe(ready);
      }
      let complete = false;
      void ready.then(() => {
        complete = true;
      });
      await readStarted.promise;
      expect(complete).toBe(false);
      reply.resolve(profileAppearanceReply("#336699"));
      await vi.dynamicImportSettled();
      expect(request).toHaveBeenCalledOnce();
      await ready;
      expect(complete).toBe(true);
      expect(loadSettings().accent).toBe("#336699");
      await owner.reconcileServerUiPrefs(context.runtimeConfig);
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it("restores profile overrides while operator defaults are still loading", async () => {
    const { context, owner, snapshot, request, refreshTheme } =
      createProfileAppearanceGateway("profile-owner");
    const { readStarted, reply } = holdProfileAppearanceRead(request);
    const config = createDeferred();
    Object.assign(context.runtimeConfig.state, { configSnapshot: null });
    vi.spyOn(context.runtimeConfig, "ensureDisplayLoaded").mockImplementation(async () => {
      await config.promise;
      Object.assign(context.runtimeConfig.state, {
        configSnapshot: { config: { ui: { prefs: { theme: "knot" } } } },
      });
    });
    patchSettings({ theme: "claw", accent: "#112233" });
    const ready = owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    await readStarted.promise;
    const applied = createDeferred();
    refreshTheme.mockImplementationOnce(applied.resolve);
    reply.resolve(profileAppearanceReply("#336699"));
    await applied.promise;
    expect(loadSettings()).toMatchObject({ theme: "claw", accent: "#336699", sidebarEntries: [] });
    config.resolve();
    await ready;
    expect(loadSettings()).toMatchObject({ theme: "knot", accent: "#336699", sidebarEntries: [] });
    expect(request).toHaveBeenCalledOnce();
  });

  it("reconciles a profile read retired by a theme commit without reusing its pending source", async () => {
    const { context, owner, snapshot } = createProfileAppearanceGateway("profile-owner");
    const writeStarted = createDeferred();
    const writeReply = createDeferred<unknown>();
    const readStarted = createDeferred();
    const readReply = createDeferred<unknown>();
    const commitStarted = createDeferred();
    let reconciliation: Promise<void> | undefined;
    let reads = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "themes.set") {
        writeStarted.resolve();
        return writeReply.promise;
      }
      expect(method).toBe("users.prefs.get");
      reads += 1;
      if (reads === 2) {
        readStarted.resolve();
        return readReply.promise;
      }
      return {
        status: "ok",
        entries: {
          "ui.accent": reads === 1 ? "#336699" : "#22c55e",
          "ui.themeMode": reads === 1 ? "dark" : "light",
          "ui.railShortcuts": [],
        },
      };
    });
    Object.assign(snapshot.client!, { request });
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    patchSettings({ themeMode: "light" });
    pushServerUiPrefs(
      context.runtimeConfig,
      { themeMode: "light" },
      {
        profileId: "profile-owner",
        canWrite: true,
        afterCommit: () => {
          reconciliation = owner.reconcileCommittedServerUiPrefs(context.runtimeConfig, false);
          commitStarted.resolve();
        },
      },
    );
    await writeStarted.promise;
    owner.handleGatewayEvent({
      type: "event",
      event: "users.prefs.changed",
      payload: { profileId: "profile-owner", keys: ["ui.themeMode"] },
    });
    await readStarted.promise;
    writeReply.resolve({ application: "saved" });
    await commitStarted.promise;
    readReply.resolve({
      status: "ok",
      entries: { "ui.accent": "#ff0000", "ui.themeMode": "light", "ui.railShortcuts": [] },
    });
    await reconciliation;
    expect(loadSettings()).toMatchObject({ accent: "#22c55e", themeMode: "light" });
  });

  it("releases runtime bootstrap while delaying automatic appearance reads until the reconnect reply", async () => {
    const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
    const release = holdReconnectReply(snapshot.client!);
    request.mockResolvedValue(profileAppearanceReply("#445566"));
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    owner.handleGatewayEvent({ type: "event", event: "users.prefs.changed" });
    owner.handleGatewayEvent({ type: "event", event: "users.prefs.changed" });
    expect(request).not.toHaveBeenCalled();
    release();
    await vi.dynamicImportSettled();
    expect(request).toHaveBeenCalledOnce();
    expect(loadSettings().accent).toBe("#445566");
  });

  it("reads fresh profile appearance after reconnecting with the same client", async () => {
    const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
    request.mockResolvedValue(profileAppearanceReply("#336699"));
    owner.synchronizeGateway(snapshot);
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    expect(loadSettings().accent).toBe("#336699");

    const connected = { ...snapshot };
    snapshot.phase = "reconnecting";
    createGatewayMetadataObserver(() => true).synchronize(connected, snapshot);
    owner.synchronizeGateway(snapshot);
    request.mockResolvedValue(profileAppearanceReply("#445566"));
    snapshot.phase = "connected";
    owner.synchronizeGateway(snapshot);
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    expect(loadSettings().accent).toBe("#445566");
  });

  it.each(["error", "no_durable_identity"])(
    "automatically recovers an initial %s profile read on the same connection",
    async (failure) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
      patchSettings({ theme: "claw", themeMode: "system" });
      const saved: UsersPrefsGetResult = {
        status: "ok",
        entries: {
          "ui.theme": "knot",
          "ui.themeMode": "dark",
          "ui.fontUi": "jetbrains-mono",
          "ui.fontChat": "lora",
          "ui.railShortcuts": [],
        },
      };
      request.mockResolvedValue(saved);
      if (failure === "error") {
        request.mockRejectedValueOnce(new Error("temporary preference read failure"));
      } else {
        request.mockResolvedValueOnce({ status: "no_durable_identity" });
      }
      await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
      expect(loadSettings()).toMatchObject({ theme: "claw", themeMode: "system" });
      owner.synchronizeGateway(snapshot);
      await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.dynamicImportSettled();
      expect(loadSettings()).toMatchObject({
        theme: "knot",
        themeMode: "dark",
        fontUi: "jetbrains-mono",
        fontChat: "lora",
      });
      await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("bounds automatic failures but allows later synchronization to retry", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
    request.mockRejectedValue(new Error("preferences offline"));
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    await owner.reconcileServerUiPrefs(context.runtimeConfig);
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    expect(request).toHaveBeenCalledOnce();
    for (const delay of [1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await vi.dynamicImportSettled();
    }
    expect(request).toHaveBeenCalledTimes(4);
    await vi.runAllTimersAsync();
    expect(request).toHaveBeenCalledTimes(4);
    request.mockResolvedValue(profileAppearanceReply("#445566"));
    owner.synchronizeGateway(snapshot);
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    expect(loadSettings().accent).toBe("#445566");
    await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each(["disconnect", "reset", "profile"])(
    "retires a scheduled profile retry on %s",
    async (replacement) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { context, owner, snapshot, request } = createProfileAppearanceGateway("profile-owner");
      request.mockRejectedValue(new Error("preferences offline"));
      await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
      if (replacement === "disconnect") {
        snapshot.phase = "reconnecting";
        owner.synchronizeGateway(snapshot);
      } else if (replacement === "reset") {
        owner.reset();
      } else {
        snapshot.selfUser = { id: "replacement" };
      }
      await vi.runAllTimersAsync();
      await vi.dynamicImportSettled();
      expect(request).toHaveBeenCalledOnce();
      request.mockResolvedValue(profileAppearanceReply("#445566"));
      snapshot.phase = "connected";
      await owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
      expect(loadSettings().accent).toBe("#445566");
    },
  );

  it("applies the current config when an independent profile read finishes", async () => {
    const { context, owner, snapshot, request, refreshTheme, invalidate } =
      createProfileAppearanceGateway("profile-owner");
    const { readStarted, reply } = holdProfileAppearanceRead(request);
    const ready = owner.ensureRuntimeConfig(snapshot, context.runtimeConfig);
    await readStarted.promise;
    expect(refreshTheme).toHaveBeenCalledOnce();
    refreshTheme.mockClear();
    Object.assign(context.runtimeConfig.state, {
      configSnapshot: { config: { ui: { prefs: { theme: "knot" } } } },
    });
    reply.resolve(profileAppearanceReply("#336699"));
    await ready;
    expect(loadSettings()).toMatchObject({ theme: "knot", accent: "#336699" });
    expect(refreshTheme).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "loads and caches profile appearance (matching browser mirror: %s)",
    async (mirrored) => {
      if (mirrored) {
        patchSettings({ gatewayUrl: "ws://profile.test", accent: "#336699" });
      }
      const {
        completeProfileAppearance,
        context,
        owner,
        refreshTheme,
        invalidate,
        request,
        snapshot,
      } = createProfileAppearanceGateway(mirrored ? "profile-owner" : null);
      owner.synchronizeGateway(snapshot);
      if (!mirrored) {
        owner.handleGatewayEvent({
          type: "event",
          event: "users.prefs.changed",
          payload: { profileId: "someone-else", keys: ["ui.accent"] },
        });
        expect(request).not.toHaveBeenCalled();
        snapshot.selfUser = { id: "profile-owner" };
        owner.synchronizeGateway(snapshot);
        void owner.reconcileServerUiPrefs(context.runtimeConfig);
        expect(refreshTheme).not.toHaveBeenCalled();
        expect(loadSettings().accent).toBeUndefined();
      }
      await completeProfileAppearance();
      await vi.dynamicImportSettled();
      expect(refreshTheme).toHaveBeenCalledTimes(2);
      expect(invalidate).toHaveBeenCalledOnce();
      expect(refreshTheme).toHaveBeenCalledWith({ notify: true });
      expect(loadSettings().accent).toBe("#336699");
      expect(request).toHaveBeenCalledExactlyOnceWith("users.prefs.get", {
        keys: [
          ...Object.values(UI_APPEARANCE_PREFERENCE_KEYS),
          ...Object.values(UI_NAVIGATION_PREFERENCE_KEYS),
        ],
      });
      request.mockClear();
      const configState = context.runtimeConfig.state as { configSnapshot: { config: unknown } };
      configState.configSnapshot = {
        config: { ui: { prefs: { accent: "#884422" } }, agents: { defaults: {} } },
      };
      await owner.reconcileServerUiPrefs(context.runtimeConfig);
      expect(request).not.toHaveBeenCalled();
      expect(loadSettings().accent).toBe("#336699");
    },
  );

  it.each(["profile-owner", "canonical-owner"])(
    "refreshes current profile appearance for its routed %s invalidation",
    async (eventProfileId) => {
      const { completeProfileAppearance, owner, refreshTheme, request, snapshot } =
        createProfileAppearanceGateway("profile-owner");
      owner.synchronizeGateway(snapshot);
      await completeProfileAppearance();
      expect(loadSettings().accent).toBe("#336699");
      request.mockClear();
      refreshTheme.mockClear();

      owner.handleGatewayEvent({
        type: "event",
        event: "users.prefs.changed",
        payload: {
          profileId: eventProfileId,
          keys: ["ui.accent"],
          entries: { "ui.accent": "#ffffff" },
        },
      });

      expect(loadSettings().accent).toBe("#336699");
      await completeProfileAppearance("#224466");
      expect(loadSettings().accent).toBe("#224466");
      expect(request).toHaveBeenCalledOnce();
      expect(refreshTheme).toHaveBeenCalledOnce();
    },
  );
});

describe("ShellGatewayOwner config invalidation", () => {
  it("permits saving after a blocked field discard's uncertain write is confirmed", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    let heldParams: unknown;
    let failFirst = true;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.set" && failFirst) {
        failFirst = false;
        heldParams = params;
        throw new Error("Transport acknowledgement unavailable");
      }
      return server.request(method, params);
    });
    const { runtimeConfig } = createConfigCapabilityHarness(request);
    try {
      await runtimeConfig.ensureLoaded();
      runtimeConfig.patchForm(["count"], 2);
      await expect(runtimeConfig.flushFormChanges()).resolves.toBe(false);
      await expect(runtimeConfig.discardFormValue(["count"])).resolves.toBe(false);
      expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
      expect(runtimeConfig.state.lastError).toBeTruthy();
      await expect(
        runtimeConfig.patch({ raw: { unrelated: true }, note: "synthetic toggle" }),
      ).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      expect(request.mock.calls.filter(([method]) => method === "config.set")).toHaveLength(1);
      await server.request("config.set", heldParams);
      await runtimeConfig.refresh();
      runtimeConfig.patchForm(["count"], 3);
      await expect(runtimeConfig.save()).resolves.toBe(true);
      expect(runtimeConfig.state.configForm).toEqual({ count: 3 });
      expect(server.submissions.map(({ raw }) => JSON.parse(raw))).toEqual([
        { count: 2 },
        { count: 3 },
      ]);
    } finally {
      runtimeConfig.setWritesSuspended(true);
      runtimeConfig.dispose();
    }
  });

  it("retries persisted but unapplied configuration on the confirmed revision after reconnect", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    let attempts = 0;
    let persistedHash: string | undefined;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.apply") {
        const submitted = params as { raw: string; baseHash: string };
        attempts++;
        if (attempts === 1) {
          const ack = (await server.request("config.set", params)) as { hash: string };
          persistedHash = ack.hash;
          throw gatewayRequestError("UNAVAILABLE", "configuration persisted but was not applied");
        }
        if (submitted.baseHash !== persistedHash) {
          throw gatewayRequestError(
            "INVALID_REQUEST",
            "config changed since last load; re-run config.get and retry",
          );
        }
      }
      return server.request(method, params);
    });
    const { runtimeConfig, publish } = createConfigCapabilityHarness(request);
    try {
      await runtimeConfig.ensureLoaded();
      runtimeConfig.patchForm(["count"], 2);
      await expect(runtimeConfig.apply()).resolves.toBe(false);
      publish(false);
      publish(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeConfig.state.lastError).toContain("was not applied");
      expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
      await expect(runtimeConfig.apply()).resolves.toBe(true);
      expect(attempts).toBe(2);
      expect(runtimeConfig.state.configNeedsApply).toBe(false);
      expect(runtimeConfig.state.lastError).toBeNull();
    } finally {
      runtimeConfig.setWritesSuspended(true);
      runtimeConfig.dispose();
    }
  });

  it.each(["confirmed", "unconfirmed"])(
    "handles a persisted Apply whose runtime revision is %s",
    async (outcome) => {
      vi.useFakeTimers();
      const server = createConfigServerMock();
      let applied = false;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config.apply") {
          await server.request("config.set", params);
          throw gatewayRequestError("UNAVAILABLE", "configuration persisted but was not applied");
        }
        const response = await server.request(method, params);
        if (method === "config.get" && applied) {
          const snapshot = response as { configRevisionHash: string };
          return { ...snapshot, appliedConfigHash: snapshot.configRevisionHash };
        }
        return response;
      });
      const { runtimeConfig } = createConfigCapabilityHarness(request);
      try {
        await runtimeConfig.ensureLoaded();
        await expect(runtimeConfig.apply()).resolves.toBe(false);
        expect(runtimeConfig.state.lastError).toContain("was not applied");
        if (outcome === "confirmed") {
          applied = true;
          await runtimeConfig.refresh({ background: true });
          expect(runtimeConfig.state.configNeedsApply).toBe(false);
          expect(runtimeConfig.state.lastError).toBeNull();
        } else {
          runtimeConfig.patchForm(["count"], 2);
          await expect(runtimeConfig.discardFormValue(["count"])).resolves.toBe(false);
          expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
          expect(runtimeConfig.state.configNeedsApply).toBe(true);
          expect(runtimeConfig.state.lastError).toBeTruthy();
        }
        expect(server.submissions).toHaveLength(1);
      } finally {
        runtimeConfig.setWritesSuspended(true);
        runtimeConfig.dispose();
      }
    },
  );

  it.each(["failed", "superseded"] as const)(
    "retains a reverted autosave through a %s reconnect read and successor refresh",
    async (reconnectRead) => {
      vi.useFakeTimers();
      const { request: serverRequest, firstSet, submissions } = createDeferredSetServerMock();
      const heldRead = createDeferred<unknown>();
      let interceptRead = false;
      const request = vi.fn((method: string, params?: unknown) => {
        if (method === "config.get" && interceptRead) {
          interceptRead = false;
          return reconnectRead === "failed"
            ? Promise.reject(new Error("reconnect read unavailable"))
            : heldRead.promise;
        }
        return serverRequest(method, params);
      });
      const { runtimeConfig, publish } = createConfigCapabilityHarness(request);
      try {
        await runtimeConfig.ensureLoaded();
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        runtimeConfig.patchForm(["count"], 1);
        interceptRead = true;
        publish(false);
        publish(true);
        await vi.advanceTimersByTimeAsync(0);
        await runtimeConfig.refresh();
        heldRead.resolve({ config: { count: 1 }, raw: '{"count":1}', hash: "hash-1", valid: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
        expect(runtimeConfig.state.configFormDirty).toBe(true);
        expect(runtimeConfig.state.configDraftBaseHash).toBe("hash-2");
        expect(submissions).toHaveLength(1);
      } finally {
        runtimeConfig.setWritesSuspended(true);
        firstSet.resolve({});
        heldRead.resolve({});
        runtimeConfig.dispose();
      }
    },
  );

  it("retains an uncertain save after a definitive retry rejection", async () => {
    vi.useFakeTimers();
    const { request: serverRequest, firstSet } = createDeferredSetServerMock();
    let saves = 0;
    let failRecoveryRead = false;
    const patchRequest = vi.fn(async () => ({
      config: { count: 2, featureEnabled: true },
      hash: "patch-hash",
    }));
    const request = vi.fn((method: string, params?: unknown) => {
      if (method === "config.get" && failRecoveryRead) {
        return Promise.reject(new Error("Recovery read failed"));
      }
      if (method === "config.set" && ++saves === 2) {
        return Promise.reject(
          gatewayRequestError(
            "INVALID_REQUEST",
            "config changed since last load; re-run config.get and retry",
          ),
        );
      }
      return method === "config.patch" ? patchRequest() : serverRequest(method, params);
    });
    const { runtimeConfig, owner } = createShellConfig(request);
    try {
      await runtimeConfig.ensureLoaded();
      runtimeConfig.patchForm(["count"], 2);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      runtimeConfig.patchForm(["count"], 1);
      firstSet.reject(new Error("Request timed out"));
      await vi.advanceTimersByTimeAsync(0);
      failRecoveryRead = true;
      await expect(runtimeConfig.save()).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeConfig.state.lastError).toContain("Recovery read failed");
      expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");
      await expect(
        runtimeConfig.patch({ raw: { featureEnabled: true }, note: "synthetic toggle" }),
      ).resolves.toBe(false);
      expect(patchRequest).not.toHaveBeenCalled();
      expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
      failRecoveryRead = false;
      owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
      expect(runtimeConfig.state.configFormDirty).toBe(true);
      expect(saves).toBe(2);
    } finally {
      runtimeConfig.setWritesSuspended(true);
      owner.dispose();
      runtimeConfig.dispose();
    }
  });

  it.each([false, true])(
    "reconciles a timed-out save before retrying a newer edit (explicit refresh: %s)",
    async (explicitRefresh) => {
      vi.useFakeTimers();
      const { request: serverRequest, submissions, firstSet } = createDeferredSetServerMock();
      let writes = 0;
      const request = vi.fn((method: string, params?: unknown) => {
        if (
          method === "config.set" &&
          ++writes > 1 &&
          (params as { baseHash: string }).baseHash !== "hash-2"
        ) {
          return Promise.reject(
            gatewayRequestError(
              "INVALID_REQUEST",
              "config changed since last load; re-run config.get and retry",
            ),
          );
        }
        return serverRequest(method, params);
      });
      const { runtimeConfig, context, owner } = createShellConfig(request);
      Object.assign(context, {
        agents: { state: { agentsList: null }, refreshList: vi.fn(async () => null) },
        agentSelection: { state: { selectedId: null } },
      });
      try {
        await runtimeConfig.ensureLoaded();
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        firstSet.reject(new Error("Request timed out"));
        await vi.advanceTimersByTimeAsync(0);
        owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
        runtimeConfig.patchForm(["count"], 3);
        if (explicitRefresh) {
          await runtimeConfig.refresh();
        }
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        expect(writes).toBe(2);
        expect(runtimeConfig.state.configForm).toEqual({ count: 3 });
        if (!explicitRefresh) {
          expect(runtimeConfig.state.configDraftBaseHash).toBe("hash-2");
          expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");
          await expect(runtimeConfig.retry()).resolves.toBe(true);
        }
        expect(submissions.map(({ raw }) => JSON.parse(raw))).toEqual([{ count: 2 }, { count: 3 }]);
        expect(runtimeConfig.state.configForm).toEqual({ count: 3 });
        expect(runtimeConfig.state.configFormDirty).toBe(false);
      } finally {
        runtimeConfig.setWritesSuspended(true);
        owner.dispose();
        runtimeConfig.dispose();
      }
    },
  );

  it.each([false, true])(
    "keeps a timed-out revert when an independent patch follows a refreshed snapshot (foreign: %s)",
    async (foreign) => {
      vi.useFakeTimers();
      const { request: serverRequest, firstSet } = createDeferredSetServerMock();
      const patchRequest = vi.fn(async () => ({
        config: { count: foreign ? 3 : 2, featureEnabled: true },
        hash: "patch-hash",
      }));
      const request = vi.fn((method: string, params?: unknown) =>
        method === "config.patch" ? patchRequest() : serverRequest(method, params),
      );
      const { runtimeConfig, owner } = createShellConfig(request);
      try {
        await runtimeConfig.ensureLoaded();
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        runtimeConfig.patchForm(["count"], 1);
        if (foreign) {
          serverRequest.mockResolvedValueOnce(
            configSnapshot({ count: 3 }, "foreign-hash", '{\n  "count": 3\n}\n'),
          );
        }
        owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
        await vi.advanceTimersByTimeAsync(0);
        firstSet.reject(new Error("Request timed out"));
        await vi.advanceTimersByTimeAsync(0);

        await expect(
          runtimeConfig.patch({ raw: { featureEnabled: true }, note: "synthetic toggle" }),
        ).resolves.toBe(!foreign);
        expect(patchRequest).toHaveBeenCalledTimes(foreign ? 0 : 1);
        expect(runtimeConfig.state.configForm?.count).toBe(1);
        expect(runtimeConfig.state.configDraftBaseHash).toBe(foreign ? "hash-1" : "patch-hash");
        if (!foreign) {
          expect(runtimeConfig.state.configForm?.featureEnabled).toBe(true);
          expect(runtimeConfig.state.configFormDirty).toBe(true);
        }
      } finally {
        runtimeConfig.setWritesSuspended(true);
        firstSet.resolve({});
        owner.dispose();
        runtimeConfig.dispose();
      }
    },
  );

  it.each([
    { mode: "form", refresh: "event", foreign: false },
    { mode: "raw", refresh: "event", foreign: false },
    { mode: "form", refresh: "reconnect", foreign: false },
    { mode: "raw", refresh: "reconnect", foreign: false },
    { mode: "form", refresh: "reconnect", foreign: true },
    { mode: "raw", refresh: "reconnect", foreign: true },
  ] as const)(
    "retains a $mode no-op edit across $refresh (foreign snapshot: $foreign)",
    async ({ mode, refresh, foreign }) => {
      vi.useFakeTimers();
      const { request, submissions, firstSet } = createDeferredSetServerMock();
      const { runtimeConfig, publish, owner } = createShellConfig(request);
      try {
        await runtimeConfig.ensureLoaded();
        const originalRaw = runtimeConfig.state.configRawOriginal;
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        runtimeConfig.patchForm(["count"], 1);
        firstSet.reject(new Error("Request timed out"));
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "raw") {
          runtimeConfig.setRaw(originalRaw);
        } else {
          runtimeConfig.patchForm(["count"], 1);
        }

        if (foreign) {
          request.mockResolvedValueOnce(
            configSnapshot({ count: 3 }, "foreign-hash", '{\n  "count": 3\n}\n'),
          );
        }
        if (refresh === "reconnect") {
          publish(false);
          publish(true);
        } else {
          owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(runtimeConfig.state.configSnapshot?.config).toEqual({ count: foreign ? 3 : 2 });
        expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
        expect(runtimeConfig.state.configRaw).toBe(originalRaw);
        expect(runtimeConfig.state.configDraftBaseHash).toBe(foreign ? "hash-1" : "hash-2");
        expect(runtimeConfig.state.configFormDirty).toBe(true);
        expect(submissions).toHaveLength(1);
        if (foreign) {
          expect(runtimeConfig.state.configRawOriginal).toBe(originalRaw);
          expect(runtimeConfig.state.configAutoSaveStatus).toBe("conflict");
          await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
          expect(submissions).toHaveLength(1);
          runtimeConfig.dispose();
          expect(submissions).toHaveLength(1);
        } else {
          expect(runtimeConfig.state.lastError).toBeNull();
          await expect(runtimeConfig.save()).resolves.toBe(true);
          expect(submissions[1]).toEqual({ raw: originalRaw, baseHash: "hash-2" });
        }
      } finally {
        if (foreign) {
          runtimeConfig.setWritesSuspended(true);
        }
        firstSet.resolve({});
        owner.dispose();
        runtimeConfig.dispose();
      }
    },
  );

  it("adopts a preserved foreign snapshot after a definitive save rejection", async () => {
    vi.useFakeTimers();
    const { request, firstSet } = createDeferredSetServerMock();
    const { runtimeConfig, owner } = createShellConfig(request);
    try {
      await runtimeConfig.ensureLoaded();
      runtimeConfig.patchForm(["count"], 2);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      runtimeConfig.patchForm(["count"], 1);
      request.mockResolvedValueOnce(
        configSnapshot({ count: 3 }, "foreign-hash", '{\n  "count": 3\n}\n'),
      );
      owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
      firstSet.reject(
        new GatewayRequestError({ code: "INVALID_REQUEST", message: "Write rejected" }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeConfig.state.configForm).toEqual({ count: 3 });
      expect(runtimeConfig.state.configDraftBaseHash).toBe("foreign-hash");
      expect(runtimeConfig.state.configFormDirty).toBe(false);
    } finally {
      firstSet.resolve({});
      owner.dispose();
      runtimeConfig.dispose();
    }
  });

  it.each([false, true])(
    "reconciles a revert after a failed save (definitive rejection: %s)",
    async (rejected) => {
      vi.useFakeTimers();
      const { request, submissions, firstSet } = createDeferredSetServerMock();
      const { runtimeConfig, context, owner } = createShellConfig(request);
      Object.assign(context, {
        agents: { state: { agentsList: null }, refreshList: vi.fn(async () => null) },
        agentSelection: { state: { selectedId: null } },
      });

      try {
        await runtimeConfig.ensureLoaded();
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        runtimeConfig.patchForm(["count"], 3);
        runtimeConfig.patchForm(["count"], 1);
        firstSet.reject(
          rejected
            ? new GatewayRequestError({ code: "INVALID_REQUEST", message: "Write rejected" })
            : new Error("Request timed out"),
        );
        await vi.advanceTimersByTimeAsync(0);
        if (rejected) {
          expect(runtimeConfig.state.configAutoSaveStatus).toBe("idle");
          expect(runtimeConfig.state.lastError).toBeNull();
          request.mockResolvedValueOnce(
            configSnapshot({ count: 1 }, "hash-1", '{\n  "count": 1\n}\n'),
          );
        }

        owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);

        expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
        expect(runtimeConfig.state.configFormDirty).toBe(!rejected);
        expect(runtimeConfig.state.configAutoSaveStatus).toBe(rejected ? "idle" : "error");
        if (!rejected) {
          expect(runtimeConfig.state.lastError).toContain("Request timed out");
        }
        expect(submissions).toHaveLength(1);
        runtimeConfig.dispose();
        await vi.advanceTimersByTimeAsync(0);
        expect(submissions).toHaveLength(1);
      } finally {
        firstSet.resolve({});
        owner.dispose();
        runtimeConfig.dispose();
      }
    },
  );

  it("shows a committed independent patch when its acknowledgement fails after config.changed", async () => {
    vi.useFakeTimers();
    const patchAck = createDeferred<unknown>();
    let count = 1;
    const request = vi.fn((method: string) => {
      if (method === "config.get") {
        return Promise.resolve(
          configSnapshot({ count }, `hash-${count}`, JSON.stringify({ count })),
        );
      }
      if (method === "config.patch") {
        count = 2;
        return patchAck.promise;
      }
      return Promise.resolve({});
    });
    const { runtimeConfig, owner } = createShellConfig(request);

    try {
      await runtimeConfig.ensureLoaded();
      const patched = runtimeConfig.patch({ raw: { count: 2 }, note: "synthetic patch" });
      owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
      await vi.advanceTimersByTimeAsync(0);
      patchAck.reject(new Error("Acknowledgement lost"));

      await expect(patched).resolves.toBe(false);
      expect(runtimeConfig.state.configSnapshot?.config).toEqual({ count: 2 });
      expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
      expect(runtimeConfig.state.configDraftBaseHash).toBe("hash-2");
      expect(runtimeConfig.state.configFormDirty).toBe(false);
    } finally {
      patchAck.resolve({});
      owner.dispose();
      runtimeConfig.dispose();
    }
  });

  it.each(["form", "raw"] as const)(
    "retains a mid-save %s revert across config.changed",
    async (mode) => {
      vi.useFakeTimers();
      const { request, submissions, firstSet } = createDeferredSetServerMock();
      const { runtimeConfig, owner } = createShellConfig(request);

      try {
        await runtimeConfig.ensureLoaded();
        const originalRaw = runtimeConfig.state.configRawOriginal;
        runtimeConfig.patchForm(["count"], 2);
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        expect(submissions).toHaveLength(1);

        runtimeConfig.patchForm(["count"], 1);
        owner.handleGatewayEvent({ type: "event", event: "config.changed", payload: {} });
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "raw") {
          runtimeConfig.setRaw(originalRaw);
          expect(runtimeConfig.state.configRaw).toBe(originalRaw);
          expect(runtimeConfig.state.configRawOriginal).toBe(originalRaw);
          expect(runtimeConfig.state.configDraftBaseHash).toBe("hash-1");
        }
        const draftBeforeAck = runtimeConfig.state.configForm;

        firstSet.resolve({});
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "raw") {
          expect(submissions).toHaveLength(1);
          await expect(runtimeConfig.save()).resolves.toBe(true);
        }

        expect(draftBeforeAck).toEqual({ count: 1 });
        expect(submissions).toEqual([
          { raw: '{\n  "count": 2\n}\n', baseHash: "hash-1" },
          { raw: '{\n  "count": 1\n}\n', baseHash: "hash-2" },
        ]);
        expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
        expect(runtimeConfig.state.configFormDirty).toBe(false);
        expect(runtimeConfig.state.configAutoSaveStatus).toBe("saved");
      } finally {
        firstSet.resolve({});
        owner.dispose();
        runtimeConfig.dispose();
      }
    },
  );
});
