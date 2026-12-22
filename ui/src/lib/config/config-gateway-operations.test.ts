// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSnapshot } from "../../api/types.ts";
import { i18n } from "../../i18n/index.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import * as clipboard from "../clipboard.ts";
import * as toast from "../toast.ts";
import { openConfigFile } from "./config-gateway-operations.ts";
import { configSnapshot } from "./config-snapshot.test-support.ts";
import { createPatchServer, loadedConfig } from "./config-suite.test-support.ts";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigCapabilityHarness,
  createGatewayHarness,
  createConfigServerMock,
} from "./config-test-harness.ts";
import { mockRequest } from "./config-write.test-support.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

registerSettingsEnglish();

describe("config gateway operations", () => {
  it.each([true, false])(
    "localizes config file failures when clipboard copy is %s",
    async (copied) => {
      const translate = vi
        .spyOn(i18n, "t")
        .mockImplementation((key, params) => key + ":" + (params?.path ?? ""));
      vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(copied);
      const showToast = vi.spyOn(toast, "showToast").mockReturnValue(true);
      const path = "/user/config.json";
      const { state } = createConfigCapabilityHarness(
        vi.fn().mockResolvedValue({ ok: false, path }),
      );
      await openConfigFile(state);
      const key = copied ? "configView.filePathCopied" : "configView.filePath";
      expect(state.lastError).toBe("configView.fileOpenFailed:\n\n" + key + ":" + path);
      expect(translate).toHaveBeenCalledWith(key, { path });
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: state.lastError }));
      vi.restoreAllMocks();
    },
  );
  it.each(["config.get", "config.schema"] as const)(
    "retires an in-flight %s when read access is revoked on the same client",
    async (method) => {
      const pending = deferred<unknown>();
      const dispatched = deferred();
      const response =
        method === "config.get"
          ? { config: { endpoint: "restricted" }, hash: "restricted", valid: true, issues: [] }
          : { schema: { type: "object" }, uiHints: {}, version: "restricted" };
      const request = vi
        .fn()
        .mockImplementationOnce(() => {
          dispatched.resolve();
          return pending.promise;
        })
        .mockResolvedValue(response);
      const client = createTestGatewayClient(request);
      const { gateway, publish } = createGatewayHarness(client);
      const runtimeConfig = createRuntimeConfigCapability(gateway);
      const { state } = runtimeConfig;
      const refresh = () =>
        method === "config.get" ? runtimeConfig.refresh() : runtimeConfig.refreshSchema();
      try {
        const loading = refresh();
        await Promise.race([dispatched.promise, loading]);
        expect(request).toHaveBeenCalledWith(method, {});
        publish(true, client, gatewayHelloForMethods([method], ["operator.sessions.read"]));
        publish(true, client);
        pending.resolve(response);
        await loading;
        expect(state).toMatchObject({
          configSnapshot: null,
          configSchema: null,
          configForm: null,
          configLoading: false,
          configSchemaLoading: false,
        });

        await refresh();
        expect(
          method === "config.get"
            ? runtimeConfig.state.configSnapshot?.hash
            : runtimeConfig.state.configSchemaVersion,
        ).toBe("restricted");
      } finally {
        runtimeConfig.dispose();
      }
    },
  );

  it("config.apply adopts the canonical receipt before saving an in-flight edit", async () => {
    vi.useFakeTimers();
    const ack = deferred<unknown>();
    const server = createConfigServerMock();
    const canonical = { count: 2, ui: { prefs: { locale: "fr" } } };
    let firstWrite = true;
    const request = vi.fn(async (operation: string, params?: unknown) => {
      if (operation === "config.apply" && firstWrite) {
        firstWrite = false;
        await server.request(operation, params);
        await ack.promise;
        return { config: canonical, hash: "hash-2" };
      }
      if (operation === "config.get" && !firstWrite) {
        return { config: canonical, hash: "hash-2", valid: true, issues: [] };
      }
      return server.request(operation, params);
    });
    const { runtimeConfig } = await loadedConfig(request);
    runtimeConfig.patchForm(["count"], 2);
    const applied = runtimeConfig.apply();
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    runtimeConfig.patchForm(["count"], 3);
    ack.resolve({});
    await expect(applied).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);

    expect(request).toHaveBeenCalledWith("config.apply", {
      raw: expect.any(String),
      baseHash: "hash-1",
    });
    expect(server.submissions).toHaveLength(2);
    expect(server.submissions[1]?.baseHash).toBe("hash-2");
    expect(server.submissions.map(({ raw }) => JSON.parse(raw))).toEqual([
      { count: 2 },
      { ...canonical, count: 3 },
    ]);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    runtimeConfig.dispose();
  });

  it("copies the config path when opening the file fails", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator);
    const request = vi.fn(async (method: string) => {
      if (method === "config.get") {
        return {
          config: {},
          hash: "hash-1",
          path: "/tmp/openclaw.json",
          valid: true,
          issues: [],
        };
      }
      if (method === "config.openFile") {
        return { ok: false, error: "not supported", path: "/tmp/openclaw.json" };
      }
      return {};
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway);
    await runtimeConfig.ensureLoaded();

    await runtimeConfig.openFile();
    expect(writeText).toHaveBeenCalledWith("/tmp/openclaw.json");
    expect(runtimeConfig.state.lastError).toContain("File path copied to clipboard");
    runtimeConfig.dispose();
  });

  it("config.set does not report Saved while edits made during the reload are still dirty", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    let deferReload: ReturnType<typeof deferred<unknown>> | null = null;
    const request = vi.fn(async (method: string, params?: unknown) => {
      const response = await server.request(method, params);
      if (method === "config.get") {
        if (deferReload) {
          const pending = deferReload;
          deferReload = null;
          return pending.promise.then(() => response);
        }
      }
      return response;
    });
    const { runtimeConfig } = await loadedConfig(request);

    const reloadGate = deferred<unknown>();
    deferReload = reloadGate;
    runtimeConfig.patchForm(["count"], 2);
    const save = runtimeConfig.save();
    await vi.advanceTimersByTimeAsync(0);
    runtimeConfig.patchForm(["count"], 3);
    reloadGate.resolve({});
    await expect(save).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(runtimeConfig.state.configFormDirty).toBe(true);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("idle");

    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("saved");
    runtimeConfig.dispose();
  });

  it("adopts config.patch acknowledgements for consecutive queued patches", async () => {
    const { request, store } = createPatchServer();
    const { runtimeConfig } = await loadedConfig(request);

    const first = runtimeConfig.patch({ raw: { first: true }, note: "first test patch" });
    const second = runtimeConfig.patch({ raw: { second: true }, note: "second test patch" });

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(request).toHaveBeenCalledWith("config.patch", {
      raw: JSON.stringify({ first: true }),
      baseHash: "hash-1",
      note: "first test patch",
    });
    expect(store.submissions.map(({ baseHash }) => baseHash)).toEqual(["hash-1", "hash-2"]);
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-3");
    expect(runtimeConfig.state.configForm).toEqual({ count: 1, first: true, second: true });
    runtimeConfig.dispose();
  });

  it("orders a patch acknowledgement after an older in-flight config load", async () => {
    vi.useFakeTimers();
    const staleLoad = deferred<ConfigSnapshot>();
    let getCalls = 0;
    const request = mockRequest({
      "config.get": () => {
        getCalls += 1;
        if (getCalls === 2) {
          return staleLoad.promise;
        }
        return configSnapshot({ count: 1 }, "hash-1", '{"count":1}');
      },
      "config.patch": () => ({ config: { count: 1, patched: true }, hash: "hash-2" }),
      "config.set": () => ({ config: { count: 1, patched: true }, hash: "hash-2" }),
    });
    const { runtimeConfig } = await loadedConfig(request);

    const staleRefresh = runtimeConfig.refresh();
    expect(getCalls).toBe(2);
    await expect(
      runtimeConfig.patch({ raw: { patched: true }, note: "ordered patch test" }),
    ).resolves.toBe(true);
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-2");

    staleLoad.resolve(configSnapshot({ count: 1 }, "hash-1", '{"count":1}'));
    await staleRefresh;
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-2");
    expect(runtimeConfig.state.configForm).toEqual({ count: 1, patched: true });
    await runtimeConfig.refresh();
    expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-1");
    expect(runtimeConfig.state.configForm).toEqual({ count: 1 });
    runtimeConfig.dispose();
  });
});
