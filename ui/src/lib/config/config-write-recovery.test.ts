// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayHelloOk } from "../../api/gateway.ts";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import {
  createGatewayStoreTestStore,
  stubGatewayStoreTestGlobals,
} from "../../app/gateway-store.test-support.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { REDACTED_SENTINEL } from "../config-form-utils.ts";
import { setAvatarGatewayOrigin } from "../identity-avatar-context.ts";
import { expectCalls, expectStoredConfig } from "./config-suite.test-support.ts";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigServerMock,
  createConfigCapabilityHarness,
} from "./config-test-harness.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

beforeEach(() => vi.useFakeTimers());
const cleanups: Array<() => void | Promise<void>> = [];
function createHarness(request: Parameters<typeof createConfigCapabilityHarness>[0]) {
  const harness = createConfigCapabilityHarness(request);
  cleanups.push(() => {
    harness.runtimeConfig.setWritesSuspended(true);
    harness.runtimeConfig.dispose();
  });
  return harness;
}
const originalRaw = '{ "tools": { "exec": { "node": "original" } } }\n';
const nodePath = ["tools", "exec", "node"];
const nodeConfig = (node: string) => ({ tools: { exec: { node } } });
const rawForNode = (node: string) => `${JSON.stringify(nodeConfig(node), null, 2)}\n`;
function createRecoveryHarness(
  outcome: "own" | "uncommitted" | "foreign" = "own",
  initialRaw = originalRaw,
  writeMethod: "config.set" | "config.apply" = "config.set",
) {
  let storedRaw = initialRaw;
  let hash = "before";
  let getCount = 0;
  const firstAck = deferred<unknown>();
  let firstApply: Promise<boolean> | undefined;
  const recoveryRead = deferred();
  const submissions: Array<{ raw: string; baseHash: string }> = [];
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "config.get") {
      const config = JSON.parse(storedRaw) as Record<string, unknown>;
      const snapshot = {
        config,
        sourceConfig: config,
        raw: storedRaw,
        hash,
        configRevisionHash: hash,
        appliedConfigHash: "before",
        valid: true,
        issues: [],
      };
      if (++getCount === 2) {
        await recoveryRead.promise;
      }
      return snapshot;
    }
    if (method !== "config.set" && method !== "config.apply") {
      return {};
    }
    const submission = params as { raw: string; baseHash: string };
    submissions.push(submission);
    if (submission.baseHash !== hash) {
      throw gatewayRequestError(
        "INVALID_REQUEST",
        "config changed since last load; re-run config.get and retry",
      );
    }
    const first = submissions.length === 1;
    if (!first || outcome !== "uncommitted") {
      storedRaw = submission.raw;
      hash = first ? "own-commit" : "explicit-save";
    }
    return first ? firstAck.promise : { config: JSON.parse(storedRaw), hash };
  });
  const { runtimeConfig, publish, state } = createHarness(request);
  cleanups.push(() => {
    recoveryRead.resolve();
    firstAck.resolve({});
  });
  return {
    runtimeConfig,
    state,
    submissions,
    get storedRaw() {
      return storedRaw;
    },
    async start(edit = () => runtimeConfig.patchForm(nodePath, "submitted")) {
      await runtimeConfig.ensureLoaded();
      edit();
      firstApply = writeMethod === "config.apply" ? runtimeConfig.apply() : undefined;
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      expect(submissions).toHaveLength(1);
    },
    async reconnect(duringLoad?: () => void) {
      if (outcome === "foreign") {
        storedRaw = rawForNode("foreign");
        hash = "foreign";
      }
      firstAck.reject(new Error("socket closed"));
      publish(false);
      publish(true);
      duringLoad?.();
      recoveryRead.resolve();
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
      if (firstApply) {
        await expect(firstApply).resolves.toBe(false);
      }
      expect(submissions).toHaveLength(1);
    },
  };
}
describe("config write recovery", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });
  it.each([
    ["save", false],
    ["apply", false],
    ["save", true],
    ["apply", true],
  ] as const)("retries %s only on its Gateway (same target: %s)", async (operation, sameTarget) => {
    stubGatewayStoreTestGlobals();
    const store = createGatewayStoreTestStore();
    const serverA = createConfigServerMock();
    const serverB = sameTarget ? serverA : createConfigServerMock();
    const hello = gatewayHelloForMethods([
      "config.schema",
      "config.set",
      "config.apply",
      "config.patch",
    ]);
    const runtimeConfig = createRuntimeConfigCapability(store.gateway);
    const { state } = runtimeConfig;
    cleanups.push(async () => {
      runtimeConfig.setWritesSuspended(true);
      runtimeConfig.dispose();
      store.gateway.stop();
      await vi.dynamicImportSettled();
      setAvatarGatewayOrigin(null);
    });
    store.gateway.start();
    const originalUrl = store.current().gatewayUrl;
    store.current().request.mockImplementation(async (method, params) => {
      if (method === "config.set" || method === "config.apply") {
        throw new Error("Request timed out");
      }
      return serverA.request(method, params);
    });
    store.current().testOptions.onHello?.(hello);
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    await expect(
      operation === "apply" ? runtimeConfig.apply() : runtimeConfig.save(),
    ).resolves.toBe(false);
    store.gateway.connect({
      gatewayUrl: sameTarget
        ? `${originalUrl.replace(/\/+$/, "")}/`
        : "wss://other-gateway.example.test",
    });
    const replacement = store.current();
    const writeCalls = () =>
      replacement.request.mock.calls.filter(
        ([method]) => method === "config.set" || method === "config.apply",
      );
    replacement.request.mockImplementation(serverB.request);
    replacement.testOptions.onHello?.(hello);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.configForm).toEqual({ count: 2 });
    const retried = await runtimeConfig.retry();
    const writes = writeCalls();
    expect.soft(writes).toHaveLength(sameTarget ? 1 : 0);
    expect(retried).toBe(sameTarget);
    if (sameTarget) {
      expect(writes[0]?.[0]).toBe(operation === "apply" ? "config.apply" : "config.set");
    }
    await expectStoredConfig(serverB, { count: sameTarget ? 2 : 1 });
    if (!sameTarget) {
      expect(state.lastError).toContain("different Gateway");
      const originalDraftBase = state.configRawOriginal;
      await serverB.request("config.apply", {
        raw: JSON.stringify({ count: 2 }, null, 2) + "\n",
        baseHash: "hash-1",
      });
      await runtimeConfig.refresh();
      expect(state.configRawOriginal).toBe(originalDraftBase);
      expect(canReloadControlUiDocument()).toBe(false);
      await expect(runtimeConfig.retry()).resolves.toBe(false);
      expect(writeCalls()).toHaveLength(0);
      if (operation === "save") {
        store.gateway.connect({ gatewayUrl: originalUrl });
        store.current().request.mockImplementation(serverA.request);
        store.current().testOptions.onHello?.(hello);
        await vi.advanceTimersByTimeAsync(0);
        await expect(runtimeConfig.retry()).resolves.toBe(true);
        expect(serverA.submissions).toMatchObject([{ method: "config.set" }]);
      } else {
        await runtimeConfig.discardDraft();
        expect(state.configFormDirty).toBe(false);
        expect(canReloadControlUiDocument()).toBe(true);
        runtimeConfig.patchForm(["count"], 3);
        await expect(runtimeConfig.save()).resolves.toBe(true);
        await expectStoredConfig(serverB, { count: 3 });
      }
    }
  });
  it("shows unresolved reconnect uncertainty and preserves a revert when the old write later commits", async () => {
    const server = createConfigServerMock();
    const firstWrite = deferred<unknown>();
    let heldParams: unknown;
    let first = true;
    const request = vi.fn((method: string, params?: unknown) => {
      if (method === "config.set" && first) {
        first = false;
        heldParams = params;
        return firstWrite.promise;
      }
      return server.request(method, params);
    });
    const { runtimeConfig, publish, state } = createHarness(request);
    cleanups.push(() => firstWrite.resolve({}));
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.patchForm(["count"], 1);
    firstWrite.reject(new Error("Request timed out"));
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(canReloadControlUiDocument()).toBe(false);
    publish(false);
    expect.soft(canReloadControlUiDocument()).toBe(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.configForm).toEqual({ count: 1 });
    expect(state.configFormDirty).toBe(false);
    expect.soft(canReloadControlUiDocument()).toBe(false);
    expect(state.configAutoSaveStatus).toBe("error");
    expect(state.lastError).toContain("couldn’t confirm the last settings change");
    await expect(
      runtimeConfig.patch({ raw: { unrelated: true }, note: "synthetic toggle" }),
    ).resolves.toBe(false);
    expect(request.mock.calls.some(([method]) => method === "config.patch")).toBe(false);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expectCalls(request, "config.set", 1);
    await server.request("config.set", heldParams);
    await runtimeConfig.refresh();
    expect(state.configForm).toEqual({ count: 1 });
    expect(state).toMatchObject({ configFormDirty: true, configDraftBaseHash: "hash-2" });
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(canReloadControlUiDocument()).toBe(true);
    expect(server.submissions.map(({ raw }) => JSON.parse(raw))).toEqual([
      { count: 2 },
      { count: 1 },
    ]);
  });
  it.each([false, true])("retries interrupted Apply (persisted: %s)", async (persisted) => {
    const server = createConfigServerMock();
    let failApply = true;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.apply" && failApply) {
        failApply = false;
        if (persisted) {
          await server.request("config.set", params);
        }
        throw new Error("Apply outcome is unknown");
      }
      return server.request(method, params);
    });
    const { runtimeConfig, publish, state } = createHarness(request);
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    await expect(runtimeConfig.apply()).resolves.toBe(false);
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.configAutoSaveStatus).toBe("error");
    await expect(runtimeConfig.retry()).resolves.toBe(true);
    expectCalls(request, "config.apply", 2);
    expectCalls(request, "config.set", 0);
    expect(state).toMatchObject({ configNeedsApply: false, lastError: null });
    expect(canReloadControlUiDocument()).toBe(true);
  });
  it("reconciles the bytes dispatched after original-config parsing settles", async () => {
    const harness = createRecoveryHarness();
    const { runtimeConfig, submissions, state } = harness;
    const parsing = deferred();
    cleanups.push(() => parsing.resolve());
    await runtimeConfig.ensureLoaded();
    state.configRawOriginalParsePending = parsing.promise;
    runtimeConfig.patchForm(nodePath, "before-parse");
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expect(submissions).toHaveLength(0);
    runtimeConfig.patchForm(nodePath, "dispatched");
    parsing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(submissions).toEqual([{ raw: rawForNode("dispatched"), baseHash: "before" }]);
    runtimeConfig.patchForm(nodePath, "newer");
    await harness.reconnect();
    expect(state.configDraftBaseHash).toBe("own-commit");
    expect(state.configForm).toEqual(nodeConfig("newer"));
    expect(state.configAutoSaveStatus).toBe("paused");
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(submissions[1]).toEqual({ raw: rawForNode("newer"), baseHash: "own-commit" });
  });
  it("retains pending plugin allowlist ownership without removing authored entries", async () => {
    const harness = createRecoveryHarness(
      "own",
      JSON.stringify({ plugins: { allow: ["authored"], entries: {} } }),
    );
    const { runtimeConfig, submissions, state } = harness;
    await harness.start(() =>
      runtimeConfig.patchForm(["plugins", "entries", "first", "enabled"], true),
    );
    runtimeConfig.patchForm(["plugins", "entries", "pending", "enabled"], true);
    await harness.reconnect();
    runtimeConfig.patchForm(["plugins", "entries", "pending", "enabled"], false);
    runtimeConfig.patchForm(["plugins", "entries", "authored", "enabled"], false);
    expect(state.configForm?.plugins).toEqual({
      allow: ["authored", "first"],
      entries: {
        first: { enabled: true },
        pending: { enabled: false },
        authored: { enabled: false },
      },
    });
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(submissions).toHaveLength(1);
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(JSON.parse(harness.storedRaw).plugins.allow).toEqual(["authored", "first"]);
    expect(submissions[1]?.baseHash).toBe("own-commit");
  });
  const recoveryCases: Array<{
    outcome: "own" | "uncommitted" | "foreign";
    mode: "raw" | "form";
    edit: "revert" | "newer" | "none";
    next?: "raw" | "form";
    method?: "config.set" | "config.apply";
    duringLoad?: boolean;
  }> = [
    { outcome: "own", mode: "raw", edit: "revert", next: "raw" },
    { outcome: "own", mode: "form", edit: "revert", next: "form" },
    { outcome: "own", mode: "form", edit: "newer", next: "form" },
    { outcome: "own", mode: "raw", edit: "newer", next: "form" },
    { outcome: "own", mode: "form", edit: "newer", next: "form", duringLoad: true },
    { outcome: "foreign", mode: "raw", edit: "newer", method: "config.set" },
    { outcome: "foreign", mode: "form", edit: "newer", method: "config.apply" },
    { outcome: "own", mode: "form", edit: "none" },
    { outcome: "uncommitted", mode: "raw", edit: "revert" },
  ];
  it.each(recoveryCases)(
    "reconciles $outcome persistence with a $mode $edit (next: $next, pending read: $duringLoad)",
    async ({ outcome, mode, edit, next, method, duringLoad }) => {
      const harness = createRecoveryHarness(outcome, originalRaw, method);
      const { runtimeConfig, submissions, state } = harness;
      await harness.start();
      const node = edit === "revert" ? "original" : edit === "none" ? "submitted" : "newer";
      const pendingRaw = edit === "revert" ? originalRaw : `${rawForNode(node)}\n`;
      if (edit !== "none") {
        if (mode === "raw") {
          runtimeConfig.setRaw(pendingRaw);
        } else {
          runtimeConfig.patchForm(nodePath, node);
        }
        expect(state.configFormDirty).toBe(edit !== "revert");
      }
      await harness.reconnect(
        duringLoad
          ? () => {
              expect(runtimeConfig.canSet).toBe(true);
              expect(state.configSaving).toBe(false);
              runtimeConfig.patchForm(nodePath, "original");
              expect(state.configFormDirty).toBe(false);
            }
          : undefined,
      );
      if (outcome === "foreign") {
        expect(state).toMatchObject({
          configDraftBaseHash: "before",
          configRawOriginal: originalRaw,
        });
        expect(JSON.parse(state.configRaw)).toEqual(nodeConfig("newer"));
        expect(state.configAutoSaveStatus).toBe("conflict");
        expect(state.lastError).toContain("config changed since last load");
        await expect(runtimeConfig.save()).resolves.toBe(false);
        expect(harness.storedRaw).toBe(rawForNode("foreign"));
        expect(state.configAutoSaveStatus).toBe("conflict");
      } else if (!next) {
        expect(state).toMatchObject({
          configFormDirty: false,
          configRaw: harness.storedRaw,
          configRawOriginal: harness.storedRaw,
          configDraftBaseHash: outcome === "own" ? "own-commit" : "before",
          configAutoSaveStatus: outcome === "own" ? "idle" : "error",
        });
        if (outcome === "uncommitted") {
          expect(state.lastError).toContain("couldn’t confirm the last settings change");
        }
      } else {
        expect(state.configFormMode).toBe(mode);
        expect(JSON.parse(state.configRaw)).toEqual(nodeConfig(duringLoad ? "original" : node));
        if (duringLoad) {
          expect(state.configForm).toEqual(nodeConfig("original"));
        }
        if (mode === "raw") {
          expect(state.configRaw).toBe(pendingRaw);
        }
        expect(state).toMatchObject({
          configAutoSaveStatus: mode === "raw" ? "idle" : "paused",
          configFormDirty: true,
          configRawOriginal: rawForNode("submitted"),
        });
        expect(state.configFormOriginal).toEqual(nodeConfig("submitted"));
        expect(state).toMatchObject({ configDraftBaseHash: "own-commit", configNeedsApply: true });
        if (!duringLoad) {
          if (next === "raw") {
            runtimeConfig.setRaw(originalRaw);
          } else {
            if (mode === "raw") {
              runtimeConfig.setRaw(`${pendingRaw}\n`);
            }
            runtimeConfig.patchForm(nodePath, "original");
          }
        }
        expect(state).toMatchObject({
          configFormDirty: true,
          configAutoSaveStatus: next === "form" ? "paused" : "idle",
        });
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
        expect(submissions).toHaveLength(1);
        await expect(runtimeConfig.save()).resolves.toBe(true);
        expect(submissions[1]).toEqual({
          raw: next === "raw" ? originalRaw : rawForNode("original"),
          baseHash: "own-commit",
        });
        expect(state).toMatchObject({ configFormDirty: false, configAutoSaveStatus: "saved" });
      }
    },
  );
  it.each([
    {
      name: "its own save",
      stored: { count: 2, meta: { version: "new" } },
      sends: 1,
      settled: true,
    },
    { name: "a save that never arrived", stored: { count: 1 }, sends: 2, settled: true },
    { name: "someone else's change", stored: { count: 9 }, sends: 1, settled: false },
    {
      name: "a hidden secret",
      edit: { path: ["token"], value: "typed" },
      stored: { count: 1, token: REDACTED_SENTINEL },
      sends: 1,
      settled: false,
    },
  ])("recognizes $name after a dropped connection", async ({ edit, stored, sends, settled }) => {
    let config: Record<string, unknown> = { count: 1 };
    let hash = "before";
    const submissions: Array<{ raw: string; baseHash: string }> = [];
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method, params) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return { config, sourceConfig: config, raw, hash, valid: true, issues: [] };
      }
      if (method !== "config.set") {
        return {};
      }
      submissions.push(params as { raw: string; baseHash: string });
      if (submissions.length === 1) {
        return answer.promise;
      }
      config = JSON.parse(submissions[1]!.raw) as Record<string, unknown>;
      hash = "resent";
      return { config, hash };
    });
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(edit?.path ?? ["count"], edit?.value ?? 2);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expect(submissions).toHaveLength(1);
    if (sends === 1) {
      config = stored;
      hash = "after";
    }
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(submissions).toHaveLength(sends);
    expect(new Set(submissions.map(({ baseHash }) => baseHash))).toEqual(new Set(["before"]));
    expect(state.configFormDirty).toBe(!settled);
    expect(canReloadControlUiDocument()).toBe(settled);
    if (settled) {
      expect(state.lastError).toBeNull();
      expect(config).toMatchObject({ count: 2 });
    } else {
      expect(state.configAutoSaveStatus).toBe("conflict");
      expect(config).toEqual(stored);
    }
  });
  it("keeps an edit made after a save that never arrived paused", async () => {
    const harness = createRecoveryHarness("uncommitted");
    const { runtimeConfig, submissions, state } = harness;
    await harness.start();
    runtimeConfig.patchForm(nodePath, "newer");
    await harness.reconnect();
    expect(state).toMatchObject({ configAutoSaveStatus: "paused", lastError: null });
    expect(state.configForm).toEqual(nodeConfig("newer"));
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(submissions[1]).toEqual({ raw: rawForNode("newer"), baseHash: "before" });
  });
  it.each([
    { name: "the same setting", newer: { count: 3 }, stored: { count: 2, meta: "new" } },
    { name: "another setting", newer: { other: 5 }, stored: { count: 2, other: 1, meta: "new" } },
  ])("keeps typing in $name from looking like someone else's change", async ({ newer, stored }) => {
    let config: Record<string, unknown> = { count: 1, other: 1 };
    let hash = "before";
    const submissions: Array<{ raw: string; baseHash: string }> = [];
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method, params) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return { config, sourceConfig: config, raw, hash, valid: true, issues: [] };
      }
      if (method !== "config.set") {
        return {};
      }
      submissions.push(params as { raw: string; baseHash: string });
      if (submissions.length === 1) {
        return answer.promise;
      }
      config = JSON.parse(submissions[1]!.raw) as Record<string, unknown>;
      hash = "newer";
      return { config, hash };
    });
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    const [[key, value]] = Object.entries(newer) as [[string, number]];
    runtimeConfig.patchForm([key], value);
    config = { other: 1, ...stored };
    hash = "after";
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(state.configAutoSaveStatus).not.toBe("conflict");
    expect(state.lastError).toBeNull();
    expect(state.configForm).toEqual({ ...config, ...newer });
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]!.baseHash).toBe("after");
    expect(config).toEqual({ other: 1, ...stored, ...newer });
  });
  it("keeps someone else's setting when a newer edit empties the group they share", async () => {
    let config: Record<string, unknown> = {};
    let hash = "before";
    let sends = 0;
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method, params) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return { config, sourceConfig: config, raw, hash, valid: true, issues: [] };
      }
      if (method === "config.set") {
        sends += 1;
        if (sends === 1) {
          return answer.promise;
        }
        const next = params as { raw: string; baseHash: string };
        if (next.baseHash !== hash) {
          throw new Error("config changed since last load; re-run config.get and retry");
        }
        config = JSON.parse(next.raw) as Record<string, unknown>;
        return { config, hash };
      }
      return {};
    });
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["logging", "level"], "error");
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.removeFormValue(["logging", "level"]);
    config = { logging: { level: "error", consoleLevel: "warn" } };
    hash = "foreign";
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    await expect(runtimeConfig.save()).resolves.toBe(false);
    expect(config).toEqual({ logging: { level: "error", consoleLevel: "warn" } });
    expect(state.configAutoSaveStatus).toBe("conflict");
  });
  it("keeps a newer edit in conflict when someone else changed the same setting", async () => {
    let config: Record<string, unknown> = { level: "info", consoleLevel: "error" };
    let hash = "before";
    let sends = 0;
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return { config, sourceConfig: config, raw, hash, valid: true, issues: [] };
      }
      if (method === "config.set") {
        sends += 1;
        return answer.promise;
      }
      return {};
    });
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["level"], "debug");
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.patchForm(["consoleLevel"], "info");
    config = { level: "debug", consoleLevel: "warn" };
    hash = "foreign";
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(sends).toBe(1);
    expect(state.configAutoSaveStatus).toBe("conflict");
    expect(state.configDraftBaseHash).toBe("before");
    expect(state.configForm).toEqual({ level: "debug", consoleLevel: "info" });
    expect(canReloadControlUiDocument()).toBe(false);
  });
  it("does not take a field hidden from read-only access for a saved removal", async () => {
    let config: Record<string, unknown> = { scope: "main", groupScope: "shared" };
    let hash = "before";
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return { config, sourceConfig: config, raw, hash, valid: true, issues: [] };
      }
      return method === "config.set" ? answer.promise : {};
    });
    await runtimeConfig.ensureLoaded();
    runtimeConfig.removeFormValue(["groupScope"]);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    config = { scope: "main" };
    hash = "foreign";
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true, undefined, {
      type: "hello-ok",
      protocol: 1,
      auth: { role: "operator", scopes: ["operator.read"] },
      features: { methods: ["config.get", "config.set"] },
    } as GatewayHelloOk);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(state.configSnapshot?.hash).toBe("foreign");
    expect(state.configFormDirty).toBe(true);
    expect(canReloadControlUiDocument()).toBe(false);
  });
  it("does not take an unreadable file for a saved removal", async () => {
    const before = { count: 1 };
    let snapshot: Record<string, unknown> = {
      config: before,
      sourceConfig: before,
      raw: JSON.stringify(before),
      hash: "before",
      valid: true,
      issues: [],
    };
    const answer = deferred<unknown>();
    const { runtimeConfig, publish, state } = createHarness(async (method) =>
      method === "config.get" ? snapshot : method === "config.set" ? answer.promise : {},
    );
    await runtimeConfig.ensureLoaded();
    runtimeConfig.removeFormValue(["count"]);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    const issues = [{ path: "", message: "JSON5 parse failed" }];
    snapshot = { config: {}, sourceConfig: {}, raw: null, hash: "broken", valid: false, issues };
    answer.reject(new Error("socket closed"));
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(state.configSnapshot?.hash).toBe("broken");
    expect(state.configValid).toBe(false);
    expect(state.configIssues).toEqual(issues);
    expect(state.configFormDirty).toBe(true);
    expect(canReloadControlUiDocument()).toBe(false);
  });
  it("does not take someone else's applied settings for its own Apply", async () => {
    let config: Record<string, unknown> = { count: 1 };
    let hash = "saved";
    const { runtimeConfig, publish, state } = createHarness(async (method) => {
      if (method === "config.get") {
        const raw = JSON.stringify(config);
        return {
          config,
          sourceConfig: config,
          raw,
          hash,
          configRevisionHash: hash,
          appliedConfigHash: hash === "saved" ? "older" : hash,
          valid: true,
          issues: [],
        };
      }
      if (method === "config.apply") {
        throw new Error("socket closed");
      }
      return {};
    });
    await runtimeConfig.ensureLoaded();
    await expect(runtimeConfig.apply()).resolves.toBe(false);
    config = { count: 9 };
    hash = "foreign";
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(state.configAutoSaveStatus).toBe("conflict");
    expect(canReloadControlUiDocument()).toBe(false);
  });
  it.each([false, true])("pauses raw-first drafts (rejected edit: %s)", async (rejectFormEdit) => {
    const server = createConfigServerMock();
    const { runtimeConfig, publish, state } = createHarness(server.request);
    await runtimeConfig.ensureLoaded();
    runtimeConfig.setRaw('{"count":2}');
    publish(false);
    publish(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(state.configAutoSaveStatus).toBe("idle");
    expect(server.submissions).toHaveLength(0);
    if (rejectFormEdit) {
      runtimeConfig.setRaw("{");
      runtimeConfig.patchForm(["count"], 3);
      expect(state).toMatchObject({ configFormMode: "raw", configAutoSaveStatus: "error" });
      expect(state.configRaw).toBe("{");
    }
    runtimeConfig.setRaw('{"count":2}\n');
    runtimeConfig.patchForm(["count"], 3);
    expect.soft(state.configAutoSaveStatus).toBe("paused");
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(server.submissions).toHaveLength(0);
    await expect(runtimeConfig.save()).resolves.toBe(true);
    expect(server.submissions).toEqual([
      { method: "config.set", raw: '{\n  "count": 3\n}\n', baseHash: "hash-1" },
    ]);
    runtimeConfig.patchForm(["count"], 4);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expect(server.submissions[1]).toEqual({
      method: "config.set",
      raw: '{\n  "count": 4\n}\n',
      baseHash: "hash-2",
    });
  });
});
