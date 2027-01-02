// @vitest-environment node
import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { CloudWorkerConfigSave } from "../../pages/cloud-workers/cloud-worker-config-save.ts";
import { configRawForDisplay } from "./config-draft-model.ts";
import {
  expectFeedback,
  configServerTransport,
  expectStoredConfig,
  createPatchServer,
  configHarness,
  loadedConfig,
  expectCalls,
} from "./config-suite.test-support.ts";
import { CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS } from "./config-test-harness.ts";

const CONFLICT = "config changed since last load; re-run config.get and retry";
beforeEach(() => vi.useFakeTimers());
const persistedConfig = { hash: "hash-2", config: { count: 1, enabled: false } };
const disableFeature = { raw: { enabled: false }, note: "Disable feature" };
const createRecoveryCapability = (request: Parameters<typeof configHarness>[0]) =>
  loadedConfig(request, true);
function createPersistedFailureTransport(
  options: {
    method?: "config.set" | "config.patch";
    message?: string;
    failureDetails?: (ack: unknown) => unknown;
    beforeFailure?: () => Promise<void>;
  } = {},
) {
  const server = createPatchServer();
  let failAfterPersist = true;
  let requestId = 0;
  const responseErrors: unknown[] = [];
  const transport = configServerTransport(
    (frame) => {
      return server.request(frame.method, frame.params).then(
        async (payload) => {
          if (frame.method !== (options.method ?? "config.patch") || !failAfterPersist) {
            return { ok: true, payload };
          }
          failAfterPersist = false;
          await options.beforeFailure?.();
          return {
            ok: false,
            error: {
              code: "UNAVAILABLE",
              details: options.failureDetails
                ? options.failureDetails(payload)
                : { persistedConfig: payload },
              message:
                options.message ??
                "config.patch persisted but was not applied to the active Gateway",
            },
          };
        },
        (error: unknown) => ({
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    },
    () => `patch-recovery-${++requestId}`,
  );
  transport.start();
  const request: GatewayBrowserClient["request"] = <T = unknown>(
    method: string,
    params?: unknown,
  ) =>
    transport.request<T>(method, params).catch((error: unknown) => {
      responseErrors.push(error);
      throw error;
    });
  return { ...server, request, responseErrors };
}
describe("config patch recovery", () => {
  it("reports only this patch's failure, not the unconfirmed draft that blocks it", async () => {
    const server = createPatchServer();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.set" || method === "config.patch") {
        throw new Error("Write outcome unknown");
      }
      return server.request(method, params);
    });
    const { runtimeConfig, state } = await createRecoveryCapability(request);
    const reported = vi.fn();
    runtimeConfig.patchForm(["count"], 2);

    await expect(runtimeConfig.patch(disableFeature, reported)).resolves.toBe(false);
    expect(reported).not.toHaveBeenCalled();
    expectCalls(request, "config.set", 1);
    expectCalls(request, "config.patch", 0);
    expect(state.configForm).toMatchObject({ count: 2 });

    await runtimeConfig.discardDraft();
    await expect(runtimeConfig.patch(disableFeature, reported)).resolves.toBe(false);
    expect(reported).toHaveBeenCalledOnce();
    expectFeedback(state, "error", "Write outcome unknown");
    expectCalls(request, "config.patch", 1);

    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
    expect(reported).toHaveBeenCalledOnce();
    expectCalls(request, "config.patch", 1);
    expectCalls(request, "config.set", 1);
  });

  it.each(["config.set", "config.patch"] as const)(
    "keeps %s saved-but-deferred feedback and revision instead of reporting saved",
    async (method) => {
      const message =
        "Configuration saved but deferred: plugin advisor still has retained work. It applies after that work finishes or after a Gateway restart.";
      const { request, store } = createPersistedFailureTransport({
        method,
        message,
        failureDetails: (ack) => ({ persistedConfig: ack, application: { status: "deferred" } }),
      });
      const { runtimeConfig, state } = await createRecoveryCapability(request);
      if (method === "config.set") {
        runtimeConfig.patchForm(["enabled"], false);
      }
      await expect(
        method === "config.set" ? runtimeConfig.save() : runtimeConfig.patch(disableFeature),
      ).resolves.toBe(false);
      expectFeedback(state, "deferred", expect.stringContaining(message));
      expect(state).toMatchObject({
        configSnapshot: { hash: "hash-2", config: { enabled: false } },
        configFormDirty: false,
        configNeedsApply: true,
        configSaveReceipts: 0,
      });
      await expectStoredConfig(store, { count: 1, enabled: false });
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS * 2);
      expect(store.submissions).toHaveLength(1);
    },
  );
  it.each([
    [true, { persistedConfig: { hash: "unconfirmed", config: { enabled: false } } }],
    ...[
      {},
      { persistedConfig: { hash: "", config: { count: 1, enabled: false } } },
      { persistedConfig: { hash: "hash-2", config: [] } },
      { publication: "partial", rollbackStatus: "restored", persistedConfig },
      { publication: "complete", rollbackStatus: "unknown", persistedConfig },
    ].map((details) => [false, details] as const),
  ] as const)("rejects invalid receipts (local: %s): %j", async (local, details) => {
    const server = createPersistedFailureTransport({ failureDetails: () => details });
    const request: GatewayBrowserClient["request"] = async (method, params) => {
      if (local && method === "config.patch") {
        throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Local failure", details });
      }
      return server.request(method, params);
    };
    const { runtimeConfig, state } = await createRecoveryCapability(request);
    runtimeConfig.setRaw('{ "count": 7 }\n');
    await expect(runtimeConfig.patch(disableFeature)).resolves.toBe(false);
    expect(state.configSnapshot?.hash).toBe("hash-1");
    expect(state).toMatchObject({
      configNeedsApply: false,
      configRaw: '{ "count": 7 }\n',
      configAutoSaveStatus: "error",
    });
    if (local) {
      expect(server.store.submissions).toHaveLength(0);
    }
  });
  it.each(["disconnect", "replace"] as const)(
    "ignores a persisted receipt after %s",
    async (change) => {
      const persisted = deferred();
      const response = deferred();
      const server = createPersistedFailureTransport({
        beforeFailure: async () => {
          persisted.resolve();
          await response.promise;
        },
      });
      const { runtimeConfig, state, publish } = await createRecoveryCapability(server.request);
      runtimeConfig.setRaw('{ "count": 7 }\n');
      const patch = runtimeConfig.patch(disableFeature);
      await persisted.promise;
      publish(false);
      if (change === "replace") {
        const replacement = createPersistedFailureTransport();
        const client = configHarness(replacement.request, true).state.client;
        if (!client) {
          throw new Error("replacement fixture must have a client");
        }
        publish(true, client);
        await runtimeConfig.refresh();
      }
      const before = state.configSnapshot;
      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.configSnapshot).toBe(before);
      expect(state).toMatchObject({ configNeedsApply: false, configRaw: '{ "count": 7 }\n' });
      runtimeConfig.dispose();
      await expect(patch).resolves.toBe(false);
    },
  );
  it.each([
    { mode: "raw", foreign: false },
    { mode: "form", foreign: false },
    { mode: "raw", foreign: true },
  ] as const)(
    "adopts a persisted patch without overwriting a $mode draft or foreign write ($foreign)",
    async ({ mode, foreign }) => {
      const { store, request, responseErrors } = createPersistedFailureTransport();
      const { runtimeConfig, state, publish } = await createRecoveryCapability(request);
      if (mode === "raw") {
        runtimeConfig.setRaw('{ "count": 7 }\n');
      } else {
        runtimeConfig.patchForm(["count"], 7);
        publish(false);
        publish(true);
        await runtimeConfig.refresh();
        expect(state.configAutoSaveStatus).toBe("paused");
      }
      await expect(runtimeConfig.patch(disableFeature)).resolves.toBe(false);
      expect(responseErrors[0]).toBeInstanceOf(GatewayRequestError);
      expect(isGatewayProtocolResponseError(responseErrors[0])).toBe(true);
      if (mode === "raw") {
        expect(state.configRaw).toBe('{ "count": 7 }\n');
      } else {
        expect(state.configForm).toEqual({ count: 7, enabled: false });
      }
      expect(state.configAutoSaveStatus).toBe(mode === "raw" ? "conflict" : "error");
      if (mode === "form") {
        expect(state.lastError).toContain("was not applied");
      }
      expect(state.configFormDirty).toBe(true);
      await expect(store.request("config.get")).resolves.toMatchObject({
        config: { count: 1, enabled: false },
        hash: "hash-2",
      });
      if (foreign) {
        await store.request("config.set", {
          raw: '{"count":3,"enabled":true}',
          baseHash: "hash-2",
        });
        await expect(runtimeConfig.retry()).resolves.toBe(false);
        expect(state).toMatchObject({
          configAutoSaveStatus: "conflict",
          configRaw: '{ "count": 7 }\n',
        });
        expect(store.submissions).toHaveLength(2);
        await expectStoredConfig(store, { count: 3, enabled: true });
        return;
      }
      await expect(runtimeConfig.retry()).resolves.toBe(true);
      expect(state.configFormDirty).toBe(true);
      expect(state.configSnapshot?.hash).toBe("hash-2");
      expect(state.configNeedsApply).toBe(true);
      if (mode === "raw") {
        expect(state).toMatchObject({
          configRaw: '{ "count": 7 }\n',
          configAutoSaveStatus: "conflict",
        });
      } else {
        expect(state.configForm).toEqual({ count: 7, enabled: false });
        expect(state.configAutoSaveStatus).toBe("paused");
      }
      expect(store.submissions).toHaveLength(1);
    },
  );
  it.each(["paused", "background"] as const)(
    "recovers a patch with %s feedback",
    async (scenario) => {
      const server = createPatchServer();
      let rejectPatch = false;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config.patch" && rejectPatch) {
          throw new Error("permission denied");
        }
        return server.request(method, params);
      });
      const { runtimeConfig, state, publish } = await createRecoveryCapability(request);
      if (scenario === "paused") {
        runtimeConfig.patchForm(["count"], 7);
        publish(false);
        publish(true);
        await runtimeConfig.refresh();
        expect(state.configAutoSaveStatus).toBe("paused");
      } else {
        await expect(runtimeConfig.patch({ raw: { count: 2 }, note: "First edit" })).resolves.toBe(
          true,
        );
      }
      const raw = scenario === "paused" ? { enabled: false } : { count: 3 };
      rejectPatch = true;
      await expect(runtimeConfig.patch({ raw, note: "Second edit" })).resolves.toBe(false);
      expect(state).toMatchObject({
        configAutoSaveStatus: "error",
        lastError: "permission denied",
        configFormDirty: scenario === "paused",
      });
      if (scenario === "background") {
        await vi.advanceTimersByTimeAsync(250);
        expectCalls(request, "config.get", 2);
        expectFeedback(state, "error", "permission denied");
      }
      rejectPatch = false;
      await expect(runtimeConfig.retry()).resolves.toBe(true);
      const config = { count: scenario === "paused" ? 1 : 2, ...raw };
      await expect(server.store.request("config.get")).resolves.toMatchObject({ config });
      expect(state.configAutoSaveStatus).toBe(scenario === "paused" ? "paused" : "saved");
      if (scenario === "paused") {
        expect(state.configFormDirty).toBe(true);
        expect(state.configForm).toEqual({ count: 7, enabled: false });
      } else {
        expect(state.lastError).toBeNull();
      }
    },
  );
  it.each(["present", "retired"] as const)(
    "keeps earlier recovery when the Cloud action is %s",
    async (presentation) => {
      const server = createPatchServer();
      let id = 0;
      const notes: string[] = [];
      const cloudSent = deferred();
      const completeCloud = deferred();
      const transport = configServerTransport(
        async (frame) => {
          if (frame.method === "config.patch") {
            const { note } = frame.params as { note: string };
            notes.push(note);
            if (notes.length === 2) {
              cloudSent.resolve();
              await completeCloud.promise;
            }
            if (notes.length <= 2) {
              return {
                ok: false,
                error: {
                  code: "UNAVAILABLE",
                  retryable: true,
                  message: notes.length === 1 ? "Earlier outcome unknown" : "Could not start",
                  details: notes.length === 2 ? { reason: "request-start-timeout" } : undefined,
                },
              };
            }
          }
          return { ok: true, payload: await server.request(frame.method, frame.params) };
        },
        () => String(++id),
      );
      transport.start();
      const request: GatewayBrowserClient["request"] = (method, params) =>
        transport.request(method, params);
      const { state, runtimeConfig } = await createRecoveryCapability(request);
      await expect(
        runtimeConfig.patchFromSnapshot(() => ({ options: disableFeature })),
      ).resolves.toBe(false);
      expectFeedback(state, "error", "Earlier outcome unknown");
      let presented = true;
      const cloud = new CloudWorkerConfigSave(() => {});
      const notStarted = vi.fn(() => "Cloud action didn’t start");
      const saving = cloud.save(runtimeConfig, () => true, {
        build: () => ({ patch: { count: 2 } }),
        note: "Cloud action",
        canDispatch: () => true,
        canPresent: () => presented,
        failed: () => "Cloud save failed",
        notStarted,
        success: () => "Cloud saved",
      });
      await cloudSent.promise;
      presented = presentation === "present";
      completeCloud.resolve();
      await expect(saving).resolves.toBe(false);
      expect(notStarted).toHaveBeenCalledTimes(presented ? 1 : 0);
      expectFeedback(state, "error", "Earlier outcome unknown");
      await expect(runtimeConfig.retry()).resolves.toBe(true);
      expect(notes).toEqual(["Disable feature", "Cloud action", "Disable feature"]);
      await expectStoredConfig(server, { count: 1, enabled: false });
    },
  );

  it("keeps a later shared retry failure in shared recovery instead of the old Cloud toast", async () => {
    const server = createPatchServer();
    let sequence = 0;
    const notes: string[] = [];
    const transport = configServerTransport(
      async (frame) => {
        if (frame.method === "config.patch") {
          notes.push((frame.params as { note: string }).note);
          if (notes.length <= 2) {
            return {
              ok: false,
              error: {
                code: "UNAVAILABLE",
                retryable: true,
                message: notes.length === 1 ? "Cloud outcome unknown" : "Retry could not start",
                details: notes.length === 2 ? { reason: "request-start-timeout" } : undefined,
              },
            };
          }
        }
        return { ok: true, payload: await server.request(frame.method, frame.params) };
      },
      () => String(++sequence),
    );
    transport.start();
    const { state, runtimeConfig } = await createRecoveryCapability((method, params) =>
      transport.request(method, params),
    );
    const cloud = new CloudWorkerConfigSave(() => {});
    const notStarted = vi.fn(() => "Cloud action didn’t start");
    await expect(
      cloud.save(runtimeConfig, () => true, {
        build: () => ({ patch: { count: 2 } }),
        note: "Cloud action",
        canDispatch: () => true,
        canPresent: () => true,
        failed: () => "Cloud save failed",
        notStarted,
        success: () => "Cloud saved",
      }),
    ).resolves.toBe(false);
    expectFeedback(state, "error", "Cloud outcome unknown");
    await expect(runtimeConfig.retry()).resolves.toBe(false);
    expectFeedback(state, "error", "Retry could not start");
    expect(notStarted).not.toHaveBeenCalled();
    await expect(runtimeConfig.retry()).resolves.toBe(true);
    expect(notes).toEqual(["Cloud action", "Cloud action", "Cloud action"]);
    await expectStoredConfig(server, { count: 2 });
  });

  it("clears a scalar patch conflict after refresh and a successful Workshop retry", async () => {
    const server = createPatchServer();
    const { runtimeConfig, state } = await createRecoveryCapability(server.request);
    await server.store.request("config.set", { raw: '{"count":7}', baseHash: "hash-1" });
    const patch = {
      raw: {
        plugins: { entries: { "skill-workshop": { config: { autonomous: { mode: "off" } } } } },
      },
      note: "Disable Skill Workshop self-learning",
    };
    await expect(runtimeConfig.patch(patch)).resolves.toBe(false);
    expectFeedback(state, "conflict", expect.stringContaining(CONFLICT));
    await runtimeConfig.refresh();
    expectFeedback(state, "idle", null);
    const first = runtimeConfig.patch(patch);
    const second = runtimeConfig.patch(disableFeature);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(server.store.submissions.map(({ baseHash }) => baseHash)).toEqual([
      "hash-1",
      "hash-2",
      "hash-3",
    ]);
    expect(state.configSnapshot?.hash).toBe("hash-4");
    const expected = {
      count: 7,
      plugins: { entries: { "skill-workshop": { config: { autonomous: { mode: "off" } } } } },
      enabled: false,
    };
    await expectStoredConfig(server.store, expected);
    expect(state.configForm).toEqual(expected);
    expectFeedback(state, "saved", null);
  });
  it.each(["raw", "form"] as const)(
    "keeps a %s draft conflict through refresh and patch",
    async (mode) => {
      const server = createPatchServer();
      const patchStarted = deferred();
      const releasePatch = deferred();
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config.patch") {
          patchStarted.resolve();
          await releasePatch.promise;
        }
        return server.request(method, params);
      });
      const { runtimeConfig, state } = await createRecoveryCapability(request);
      const editCount = (count: number) => {
        if (mode === "raw") {
          runtimeConfig.setRaw(`{ "count": ${count} }\n`);
        } else {
          runtimeConfig.patchForm(["count"], count);
        }
      };
      editCount(2);
      await server.store.request("config.set", { raw: '{"count":9}', baseHash: "hash-1" });
      await expect(runtimeConfig.save()).resolves.toBe(false);
      expect(state.configAutoSaveStatus).toBe("conflict");
      await runtimeConfig.refresh();
      expectFeedback(state, "conflict", expect.stringContaining(CONFLICT));
      const patch = runtimeConfig.patch(disableFeature);
      await patchStarted.promise;
      editCount(3);
      const draftRaw = configRawForDisplay(state);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      releasePatch.resolve();
      await expect(patch).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
      expect(state).toMatchObject({
        configAutoSaveStatus: "conflict",
        lastError: expect.stringContaining(CONFLICT),
        configFormDirty: true,
        configFormMode: mode,
      });
      expect(configRawForDisplay(state)).toBe(draftRaw);
      expect(state.configFormOriginal).toEqual({ count: 1 });
      expect(state.configDraftBaseHash).toBe("hash-3");
      await expectStoredConfig(server.store, { count: 9, enabled: false });
    },
  );
  it("offers reload when the patch snapshot has no hash and sends no write", async () => {
    const server = createPatchServer();
    const request = vi.fn(async (method: string, params?: unknown) => {
      const response = await server.request(method, params);
      return method === "config.get" ? { ...response, hash: null } : response;
    });
    const { runtimeConfig, state } = await createRecoveryCapability(request);
    await expect(runtimeConfig.patch({ raw: { count: 2 }, note: "Change count" })).resolves.toBe(
      false,
    );
    expectFeedback(state, "conflict", expect.stringContaining("Config hash missing"));
    expectCalls(request, "config.patch", 0);
    await expectStoredConfig(server.store, { count: 1 });
  });
  it.each(["rejected", "pending"] as const)(
    "retires %s patches without replacing retry intent",
    async (settlement) => {
      const server = createPatchServer();
      const stalePatch = deferred<unknown>();
      const patchStarted = deferred();
      let patchCount = 0;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config.patch") {
          if (++patchCount === 1) {
            patchStarted.resolve();
            if (settlement === "pending") {
              return stalePatch.promise;
            }
            throw new Error("old connection rejected the patch");
          }
          if (patchCount === 2) {
            throw new Error("current patch rejected");
          }
        }
        return server.request(method, params);
      });
      const { runtimeConfig, state, publish } = await createRecoveryCapability(request);
      const oldWrite = runtimeConfig.patch({ raw: { count: 2 }, note: "Old edit" });
      await patchStarted.promise;
      if (settlement === "rejected") {
        await expect(oldWrite).resolves.toBe(false);
      }
      publish(false);
      publish(true);
      await runtimeConfig.refresh();
      if (settlement === "pending") {
        await expect(
          runtimeConfig.patch({ raw: { count: 3 }, note: "Current edit" }),
        ).resolves.toBe(false);
        stalePatch.reject(new Error("old patch rejected"));
        await expect(oldWrite).resolves.toBe(false);
        expectFeedback(state, "error", "current patch rejected");
      } else {
        runtimeConfig.patchForm(["count"], 4);
      }
      await expect(runtimeConfig.retry()).resolves.toBe(true);
      await expectStoredConfig(server.store, { count: settlement === "pending" ? 3 : 4 });
      expectCalls(request, "config.patch", settlement === "pending" ? 3 : 1);
      expectFeedback(state, "saved", null);
    },
  );
  it.each(["access", "builder"] as const)("rechecks %s before retrying a patch", async (guard) => {
    const server = createPatchServer();
    let rejectPatch = true;
    let allowed = false;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.patch" && rejectPatch) {
        throw new Error("write unavailable");
      }
      return server.request(method, params);
    });
    const { runtimeConfig, state } = await createRecoveryCapability(request);
    await expect(
      runtimeConfig.patch({
        raw: { count: 2 },
        note: "Old edit",
        ...(guard === "access" ? { canDispatch: () => rejectPatch || allowed } : {}),
      }),
    ).resolves.toBe(false);
    rejectPatch = false;
    if (guard === "access") {
      await expect(runtimeConfig.retry()).resolves.toBe(false);
      expectCalls(request, "config.patch", 1);
      expectCalls(request, "config.set", 0);
      await expectStoredConfig(server.store, { count: 1 });
    } else {
      await expect(
        runtimeConfig.patchFromSnapshot((config) =>
          allowed
            ? { options: { raw: { count: 3, selectedFrom: config.count }, note: "Current edit" } }
            : { error: "Selection unavailable" },
        ),
      ).resolves.toBe(false);
      expectFeedback(state, "error", "Selection unavailable");
      await server.store.request("config.set", { raw: '{"count":7}', baseHash: "hash-1" });
      await runtimeConfig.refresh();
    }
    allowed = true;
    await expect(runtimeConfig.retry()).resolves.toBe(true);
    await expect(server.store.request("config.get")).resolves.toMatchObject({
      config: guard === "access" ? { count: 2 } : { count: 3, selectedFrom: 7 },
    });
    expectFeedback(state, "saved", null);
  });

  it.each([
    { raw: { enabled: false }, stored: { count: 1, enabled: false }, saved: true },
    { raw: { count: null }, stored: {}, saved: true },
    { raw: { enabled: false }, stored: null, saved: false },
    { raw: { count: null }, stored: null, saved: false },
  ])("settles lost change $raw from stored config $stored", async ({ raw, stored, saved }) => {
    const server = createPatchServer();
    const dropped = deferred<unknown>();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method !== "config.patch") {
        return server.request(method, params);
      }
      if (stored) {
        await server.store.request("config.set", {
          raw: JSON.stringify(stored),
          baseHash: "hash-1",
        });
      }
      return dropped.promise;
    });
    const { runtimeConfig, state, publish } = await createRecoveryCapability(request);
    const settled = vi.fn();
    const result = runtimeConfig.patchFromSnapshot(() => ({ options: { raw, note: "Edit" } }));
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    publish(false);
    dropped.reject(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    publish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledWith(saved);
    expect(state.configSaveReceipts).toBe(saved ? 1 : 0);
    expectCalls(request, "config.patch", 1);
  });
  it.each(["offline", "stopped"] as const)(
    "stops waiting for a lost change when the connection ends as %s",
    async (phase) => {
      const server = createPatchServer();
      const dropped = deferred<unknown>();
      const request = vi.fn(async (method: string, params?: unknown) =>
        method === "config.patch" ? dropped.promise : server.request(method, params),
      );
      const { client, runtimeConfig, publish } = await createRecoveryCapability(request);
      const settled = vi.fn();
      void runtimeConfig.patch(disableFeature).then(settled);
      await vi.advanceTimersByTimeAsync(0);
      publish(false);
      dropped.reject(new Error("socket closed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      publish(false, client, undefined, undefined, phase);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledWith(false);
    },
  );
  it("confirms a lost change when only the first read after the reconnect fails", async () => {
    const server = createPatchServer();
    const dropped = deferred<unknown>();
    let reads = 0;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.get" && ++reads === 2) {
        throw new Error("read failed");
      }
      const response = await server.request(method, params);
      return method === "config.patch" ? dropped.promise : response;
    });
    const { runtimeConfig, publish } = await createRecoveryCapability(request);
    const settled = vi.fn();
    void runtimeConfig.patch(disableFeature).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    publish(false);
    dropped.reject(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(0);
    publish(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalledWith(true);
    expectCalls(request, "config.patch", 1);
  });
  it("does not confirm a lost change from an older snapshot when the read fails", async () => {
    const server = createPatchServer();
    const dropped = deferred<unknown>();
    let reads = 0;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.patch") {
        return dropped.promise;
      }
      if (method === "config.get" && ++reads > 1) {
        throw new Error("read failed");
      }
      return server.request(method, params);
    });
    const { runtimeConfig, publish } = await createRecoveryCapability(request);
    const result = runtimeConfig.patch({ raw: { count: 1 }, note: "Same count" });
    await vi.advanceTimersByTimeAsync(0);
    publish(false);
    dropped.reject(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(0);
    publish(true);
    const settled = vi.fn();
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
    runtimeConfig.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalledWith(false);
  });
  it.each(["failed", "invalid"] as const)(
    "keeps a lost removal open while reads are %s, then settles it from a valid one",
    async (kind) => {
      const server = createPatchServer();
      const dropped = deferred<unknown>();
      let broken = false;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config.patch") {
          return dropped.promise;
        }
        if (method === "config.get" && broken) {
          if (kind === "failed") {
            throw new Error("read failed");
          }
          return { config: {}, raw: "{}", hash: "hash-9", valid: false, issues: [] };
        }
        return server.request(method, params);
      });
      const { runtimeConfig, state, publish } = await createRecoveryCapability(request);
      const settled = vi.fn();
      void runtimeConfig.patch({ raw: { count: null }, note: "Remove" }).then(settled);
      await vi.advanceTimersByTimeAsync(0);
      publish(false);
      dropped.reject(new Error("socket closed"));
      broken = true;
      publish(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).not.toHaveBeenCalled();
      expect(state.configSaveReceipts).toBe(0);
      broken = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toHaveBeenCalledWith(false);
    },
  );
  it.each([
    { name: "after the check began", waiting: true },
    { name: "before the check began", waiting: false },
  ])("stops waiting for a lost change when the Gateway is replaced $name", async ({ waiting }) => {
    const server = createPatchServer();
    const dropped = deferred<unknown>();
    const request = vi.fn(async (method: string, params?: unknown) =>
      method === "config.patch" ? dropped.promise : server.request(method, params),
    );
    const { runtimeConfig, publish } = await createRecoveryCapability(request);
    const settled = vi.fn();
    void runtimeConfig.patch(disableFeature).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    if (waiting) {
      publish(false);
      dropped.reject(new Error("socket closed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
    }
    publish(false, configHarness(request, true).client, undefined, undefined, "connecting");
    dropped.reject(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledWith(false);
  });
  it("does not confirm a lost change on a replacement client", async () => {
    const server = createPatchServer();
    const dropped = deferred<unknown>();
    const request = vi.fn(async (method: string, params?: unknown) => {
      const response = await server.request(method, params);
      return method === "config.patch" ? dropped.promise : response;
    });
    const { runtimeConfig, publish } = await createRecoveryCapability(request);
    const result = runtimeConfig.patch(disableFeature);
    await vi.advanceTimersByTimeAsync(0);
    publish(false);
    dropped.reject(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(0);
    publish(true, configHarness(request, true).client);
    await expect(result).resolves.toBe(false);
    expectCalls(request, "config.patch", 1);
  });
});
