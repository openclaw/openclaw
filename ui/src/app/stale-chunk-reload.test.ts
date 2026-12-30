import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import { i18n } from "../i18n/index.ts";
import { bindBrowserHttpFailures, notifyBrowserAuthRestored } from "./browser-http.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";
import {
  dispatchPreloadError,
  memoryStorage,
  stubDocumentNavigation,
} from "./stale-chunk-reload.test-support.ts";
import {
  cancelStaleChunkRecovery,
  installMissingStylesheetRecovery,
  installStaleChunkReloadListener,
  isStaleChunkImportError,
  retryControlUiImport,
  retryStaleChunkReloadWhenReachable,
  scheduleStaleChunkReload,
} from "./stale-chunk-reload.ts";

const GUARD_KEY = "openclaw.controlUi.staleChunkReloadBuildId";
const PROBE_TIMEOUT_MS = 10_000;

function guard(buildId: string, at = Date.now()) {
  return JSON.stringify({ buildId, at });
}

function stubDocumentFetch(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    const response = responses.shift();
    if (!response) {
      throw new Error("unexpected document probe");
    }
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubHangingDocumentFetch() {
  const fetchMock = vi.fn<typeof fetch>(
    async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("document probe aborted")), {
          once: true,
        });
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 });
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(async () => {
  cancelStaleChunkRecovery();
  await vi.advanceTimersByTimeAsync(0);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
  document.documentElement.style.removeProperty("--openclaw-css-ok");
  document.documentElement.removeAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
});

describe("isStaleChunkImportError", () => {
  it.each([
    ["Importing a module script failed.", true],
    ["Failed to fetch dynamically imported module: /assets/lazy.js", true],
    ["error loading dynamically imported module: /assets/lazy.js", true],
    ["Load failed", false],
  ])("classifies the browser TypeError %s", (message, expected) => {
    expect(isStaleChunkImportError(new TypeError(message))).toBe(expected);
  });

  it.each([false, true])(
    "leaves route recovery to its retry owner (persistent failure: %s)",
    async (persistent) => {
      const replace = stubDocumentNavigation();
      const uninstall = installStaleChunkReloadListener();
      const reload = vi.fn();
      const probe = vi.fn().mockRejectedValue(new TypeError("offline"));
      vi.stubGlobal("fetch", probe);
      const failImport = async () => {
        const error = new TypeError("Failed to fetch dynamically imported module");
        dispatchPreloadError(error);
        throw error;
      };
      const load = vi
        .fn<() => Promise<string>>()
        .mockImplementationOnce(failImport)
        .mockImplementation(persistent ? failImport : async () => "loaded");
      const completion = retryControlUiImport(load).catch(async (error: unknown) => {
        expect(isStaleChunkImportError(error)).toBe(true);
        return scheduleStaleChunkReload({ reload, storage: memoryStorage() });
      });
      try {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reload).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
        expect(load).toHaveBeenCalledOnce();
        probe.mockImplementation(
          async (_input, init) =>
            new Response(
              init?.method === "HEAD"
                ? null
                : `<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO=${JSON.stringify(CONTROL_UI_BUILD_INFO)};</script>`,
            ),
        );
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(1);
        await expect(completion).resolves.toBe(persistent ? true : "loaded");
        expect(load).toHaveBeenCalledTimes(2);
        expect(reload).toHaveBeenCalledTimes(persistent ? 1 : 0);
        expect(replace).not.toHaveBeenCalled();
      } finally {
        uninstall();
      }
    },
  );
  it("refetches cached asset errors before retrying the import", async () => {
    let observe: PerformanceObserverCallback | undefined;
    const failed = {
      name: `${location.origin}/assets/dependency-AbCd1234.js`,
      initiatorType: "script",
      responseStatus: 404,
    };
    const webKitImport = {
      name: `${location.origin}/dashboard/assets/templates-catalog-AbCd1234.js`,
      initiatorType: "other",
      transferSize: 0,
      decodedBodySize: 0,
    };
    const resources = [
      failed,
      webKitImport,
      { ...webKitImport, name: `${location.origin}/assets/cached-AbCd1234.js`, transferSize: 300 },
      { ...webKitImport, name: `${location.origin}/api/status?next=/assets/module-AbCd1234.js` },
      { ...webKitImport, name: "https://other.example/assets/module-AbCd1234.js" },
    ];
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        constructor(callback: PerformanceObserverCallback) {
          observe = callback;
        }
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
    const uninstall = installStaleChunkReloadListener();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        requests.push(`${init?.cache} ${input instanceof Request ? input.url : input.toString()}`);
        return new Response(null, { status: 200 });
      }),
    );
    const load = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(async () => {
        observe?.(
          { getEntries: () => resources } as unknown as PerformanceObserverEntryList,
          {} as PerformanceObserver,
        );
        throw new TypeError("Failed to fetch dynamically imported module");
      })
      .mockResolvedValue("loaded");
    try {
      const pending = retryControlUiImport(load);
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toBe("loaded");
      expect(requests.filter((request) => request.startsWith("reload "))).toEqual([
        `reload ${failed.name}`,
        `reload ${webKitImport.name}`,
      ]);
      expect(requests.indexOf(`reload ${failed.name}`)).toBeGreaterThan(0);
    } finally {
      uninstall();
    }
  });

  it("does not retry a failed CSS preload without its styles after reachability returns", async () => {
    const probe = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", probe);
    const failure = new Error("Unable to preload CSS for /assets/route-AbCd1234.css");
    const load = vi.fn().mockRejectedValue(failure);
    const pending = retryControlUiImport(load);
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledOnce();
    probe.mockResolvedValue(new Response(null, { status: 200 }));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    expect(load).toHaveBeenCalledOnce();
  });

  it("does not rerun a retired route loader after reconnect", async () => {
    const probe = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", probe);
    const controller = new AbortController();
    const load = vi
      .fn()
      .mockRejectedValue(new TypeError("Failed to fetch dynamically imported module"));
    const pending = retryControlUiImport(load, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    probe.mockResolvedValue(new Response(null, { status: 200 }));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    expect(load).toHaveBeenCalledOnce();
  });
  it("ignores unrelated errors and non-error values", () => {
    expect(isStaleChunkImportError(new Error("request failed"))).toBe(false);
    expect(isStaleChunkImportError("Importing a module script failed.")).toBe(false);
    expect(isStaleChunkImportError(undefined)).toBe(false);
  });
});

describe("document reload ownership", () => {
  it.each(["automatic", "manual"])(
    "checks live owners before and after the %s document probe",
    async (mode) => {
      const response = deferred<Response>();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(() => response.promise)
        .mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const reload = vi.fn();
      const storage = memoryStorage();
      let allowed = false;
      const onBlocked = vi.fn();
      const release = registerControlUiReloadGuard(() => allowed, onBlocked);
      const attempt = () =>
        mode === "automatic"
          ? scheduleStaleChunkReload({ storage, reload })
          : retryStaleChunkReloadWhenReachable({ storage, reload, timeoutMs: 0 });
      try {
        await expect(attempt()).resolves.toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(onBlocked).toHaveBeenCalledTimes(mode === "manual" ? 1 : 0);

        allowed = true;
        const pending = attempt();
        expect(fetchMock).toHaveBeenCalledOnce();
        allowed = false;
        response.resolve(new Response(null, { status: 200 }));
        await expect(pending).resolves.toBe(false);
        expect(reload).not.toHaveBeenCalled();
        expect(storage.getItem(GUARD_KEY)).toBeNull();
        expect(onBlocked).toHaveBeenCalledTimes(mode === "manual" ? 2 : 0);

        release();
        vi.advanceTimersByTime(6_000);
        await expect(attempt()).resolves.toBe(true);
        expect(reload).toHaveBeenCalledOnce();
      } finally {
        release();
      }
    },
  );

  it("does not release another owner's reload protection", async () => {
    const firstBlocked = vi.fn();
    const secondBlocked = vi.fn();
    const releaseFirst = registerControlUiReloadGuard(() => false, firstBlocked);
    const releaseSecond = registerControlUiReloadGuard(() => false, secondBlocked);
    const probe = stubDocumentFetch(new Response(null, { status: 200 }));
    const reload = vi.fn();
    const retry = () => retryStaleChunkReloadWhenReachable({ reload, storage: memoryStorage() });
    try {
      releaseFirst();
      await expect(retry()).resolves.toBe(false);
      expect(probe).not.toHaveBeenCalled();
      expect(firstBlocked).not.toHaveBeenCalled();
      expect(secondBlocked).toHaveBeenCalledOnce();
      releaseSecond();
      await expect(retry()).resolves.toBe(true);
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      releaseFirst();
      releaseSecond();
    }
  });
});

describe("scheduleStaleChunkReload", () => {
  it("keeps an immediate retry available when an edit blocks a pending probe", async () => {
    const storage = memoryStorage();
    const probe = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValueOnce(probe.promise).mockResolvedValue(new Response()),
    );
    const reload = vi.fn();
    const attempt = () => scheduleStaleChunkReload({ storage, reload, buildId: "new" });
    const pending = attempt();
    const release = registerControlUiReloadGuard(() => false, vi.fn());
    try {
      probe.resolve(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetch).toHaveBeenCalledOnce();
      await expect(pending).resolves.toBe(false);
      expect(storage.getItem(GUARD_KEY)).toBeNull();
    } finally {
      release();
    }
    await expect(attempt()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("allows only the required replacement past an editable draft", async () => {
    stubDocumentFetch(new Response());
    const release = registerControlUiReloadGuard((reason) => reason === "required-update", vi.fn());
    const opts = { storage: memoryStorage(), reload: vi.fn(), buildId: "new" };
    try {
      await expect(scheduleStaleChunkReload(opts)).resolves.toBe(false);
      await expect(
        scheduleStaleChunkReload({ ...opts, reason: "refused-handshake" }),
      ).resolves.toBe(false);
      const stop = registerControlUiReloadGuard(() => false, vi.fn());
      try {
        await expect(
          scheduleStaleChunkReload({ ...opts, reason: "required-update" }),
        ).resolves.toBe(false);
      } finally {
        stop();
      }
      await expect(scheduleStaleChunkReload({ ...opts, reason: "required-update" })).resolves.toBe(
        true,
      );
      expect(opts.reload).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });

  it.each([{ draw: 0.25, delayMs: 500 }])(
    "spreads build recovery once per target: %j",
    async ({ draw, delayMs }) => {
      vi.useFakeTimers();
      vi.mocked(Math.random).mockReturnValue(draw);
      const reload = vi.fn();
      const storage = memoryStorage();
      const fetchMock = stubDocumentFetch(new Response(null, { status: 200 }));
      const recover = () => scheduleStaleChunkReload({ buildId: "new-build", storage, reload });
      const first = recover();
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      const joined = recover();
      await vi.advanceTimersByTimeAsync(delayMs - 101);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(Promise.all([first, joined])).resolves.toEqual([true, false]);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(reload).toHaveBeenCalledOnce();
      expect(storage.getItem(GUARD_KEY)).toBe(guard("new-build"));
      await expect(recover()).resolves.toBe(false);
      expect(reload).toHaveBeenCalledOnce();
    },
  );

  it.each(["online", "visible"])("wakes a pending recovery when %s", async (signal) => {
    const reload = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = scheduleStaleChunkReload({ storage: memoryStorage(), reload });
    await vi.advanceTimersByTimeAsync(60_000);
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    if (signal === "online") {
      window.dispatchEvent(new Event("online"));
    } else {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("retires a generic wait when a newer build takes over", async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    const fetchMock = stubDocumentFetch(
      new Response(null, { status: 503 }),
      new Response(null, { status: 200 }),
    );
    const older = scheduleStaleChunkReload({ storage, reload });
    await vi.advanceTimersByTimeAsync(0);
    await expect(scheduleStaleChunkReload({ buildId: "new-build", storage, reload })).resolves.toBe(
      true,
    );
    await expect(older).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("never schedules another automatic reload in a document already being replaced", async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    const probe = stubDocumentFetch(new Response(null, { status: 200 }));
    await expect(scheduleStaleChunkReload({ storage, reload })).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(29_999);
    await expect(scheduleStaleChunkReload({ storage, reload })).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(scheduleStaleChunkReload({ storage, reload })).resolves.toBe(false);
    expect(probe).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("defers recovery in a reloaded document until the loop guard expires", async () => {
    const reload = vi.fn();
    const storage = memoryStorage({ [GUARD_KEY]: guard(CONTROL_UI_BUILD_INFO.buildId) });
    const fetchMock = stubDocumentFetch(new Response(null, { status: 200 }));
    const pending = scheduleStaleChunkReload({ storage, reload });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not replace an active Gateway build target with a generic chunk failure", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage();
    stubDocumentFetch(new Response(null, { status: 503 }), new Response(null, { status: 200 }));
    const targeted = scheduleStaleChunkReload({
      buildId: "gateway-target",
      storage,
      reload: () => reload("targeted"),
    });
    await vi.advanceTimersByTimeAsync(0);
    const generic = scheduleStaleChunkReload({ storage, reload: () => reload("generic") });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(Promise.all([targeted, generic])).resolves.toEqual([true, false]);
    expect(reload).toHaveBeenCalledExactlyOnceWith("targeted");
    expect(storage.getItem(GUARD_KEY)).toBe(guard("gateway-target"));
  });

  it("never lets a persisted build guard suppress recovery for a newer build", async () => {
    const reload = vi.fn();
    const storage = memoryStorage({ [GUARD_KEY]: guard("build-a") });
    stubDocumentFetch(new Response(null, { status: 200 }));
    const guardedRecovery = scheduleStaleChunkReload({
      buildId: "build-a",
      storage,
      reload,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).not.toHaveBeenCalled();
    await expect(
      scheduleStaleChunkReload({
        buildId: "build-b",
        storage,
        reload,
      }),
    ).resolves.toBe(true);
    await expect(guardedRecovery).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(GUARD_KEY)).toBe(guard("build-b"));
  });

  it("does not auto-reload when the guard cannot be persisted", async () => {
    const reload = vi.fn();
    stubDocumentFetch(new Response(null, { status: 200 }), new Response(null, { status: 200 }));
    await expect(
      scheduleStaleChunkReload({
        storage: null,
        reload,
      }),
    ).resolves.toBe(false);
    await expect(
      scheduleStaleChunkReload({
        storage: {
          getItem: () => null,
          setItem: () => {
            throw new Error("quota exceeded");
          },
        },
        reload,
      }),
    ).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("applies an in-memory cooldown after bounded recovery expires", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = scheduleStaleChunkReload({ buildId: "build-a", storage, reload });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(storage.getItem(GUARD_KEY)).toBeNull();
    const attempts = fetchMock.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    await expect(scheduleStaleChunkReload({ buildId: "build-a", storage, reload })).resolves.toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledTimes(attempts);

    await vi.advanceTimersByTimeAsync(5_000);
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(scheduleStaleChunkReload({ buildId: "build-a", storage, reload })).resolves.toBe(
      true,
    );
    expect(reload).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(attempts + 1);
  });

  it("probes a newer build immediately after an older build exhausted recovery", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const older = scheduleStaleChunkReload({ buildId: "build-a", storage, reload });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(older).resolves.toBe(false);
    const attempts = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(scheduleStaleChunkReload({ buildId: "build-b", storage, reload })).resolves.toBe(
      true,
    );
    expect(fetchMock).toHaveBeenCalledTimes(attempts + 1);
    expect(reload).toHaveBeenCalledOnce();
    expect(storage.getItem(GUARD_KEY)).toBe(guard("build-b"));
  });

  it.each([false, true])(
    "reprobes a newer build after its joined older-build probe fails (replacement: %s)",
    async (replaceOwner) => {
      vi.useFakeTimers();
      const olderProbe = deferred<Response>();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () => olderProbe.promise)
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const reload = vi.fn();
      const storage = memoryStorage();

      const olderBuild = scheduleStaleChunkReload({
        buildId: "build-a",
        storage,
        reload,
      });
      let ownsNewerBuild = true;
      const newerBuild = scheduleStaleChunkReload({
        buildId: "build-b",
        storage,
        reload,
        canReload: () => ownsNewerBuild,
      });
      const results = [olderBuild, newerBuild];
      if (replaceOwner) {
        ownsNewerBuild = false;
        results.push(scheduleStaleChunkReload({ buildId: "build-b", storage, reload }));
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);

      olderProbe.resolve(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(Promise.all(results)).resolves.toEqual(
        replaceOwner ? [false, false, true] : [false, true],
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(storage.getItem(GUARD_KEY)).toBe(guard("build-b"));
    },
  );

  it("reloads only the newest build after a shared document probe succeeds", async () => {
    const sharedProbe = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>(async () => sharedProbe.promise);
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const storage = memoryStorage();

    const olderBuild = scheduleStaleChunkReload({
      buildId: "build-a",
      storage,
      reload,
    });
    const newerBuild = scheduleStaleChunkReload({
      buildId: "build-b",
      storage,
      reload,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    sharedProbe.resolve(new Response(null, { status: 200 }));
    await expect(Promise.all([olderBuild, newerBuild])).resolves.toEqual([false, true]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(GUARD_KEY)).toBe(guard("build-b"));
  });

  it("keeps target state isolated by storage while sharing document probes", async () => {
    vi.useFakeTimers();
    const sharedProbe = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>(async () => sharedProbe.promise);
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const firstStorage = memoryStorage();
    const secondStorage = memoryStorage();

    const first = scheduleStaleChunkReload({
      buildId: "first-build",
      storage: firstStorage,
      reload,
    });
    const second = scheduleStaleChunkReload({
      buildId: "second-build",
      storage: secondStorage,
      reload,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    sharedProbe.resolve(new Response(null, { status: 503 }));
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(
      retryStaleChunkReloadWhenReachable({
        reload,
        storage: firstStorage,
        timeoutMs: 0,
      }),
    ).resolves.toBe(true);
    expect(firstStorage.getItem(GUARD_KEY)).toBe(guard("first-build"));
    expect(secondStorage.getItem(GUARD_KEY)).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("preserves the automatic target when a manual retry joins its probe", async () => {
    const sharedProbe = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => sharedProbe.promise),
    );
    const reload = vi.fn();
    const storage = memoryStorage({ [GUARD_KEY]: "displayed-build" });

    const automatic = scheduleStaleChunkReload({
      buildId: "target-build",
      storage,
      reload: () => reload("automatic"),
    });
    const manual = retryStaleChunkReloadWhenReachable({
      reload: () => reload("manual"),
      storage,
      timeoutMs: 0,
    });
    sharedProbe.resolve(new Response(null, { status: 200 }));

    await expect(Promise.all([automatic, manual])).resolves.toEqual([true, false]);
    expect(reload).toHaveBeenCalledExactlyOnceWith("automatic");
    expect(storage.getItem(GUARD_KEY)).toBe(guard("target-build"));
  });

  it("preserves the automatic target when it joins a manual probe", async () => {
    const sharedProbe = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => sharedProbe.promise),
    );
    const reload = vi.fn();
    const storage = memoryStorage({ [GUARD_KEY]: "displayed-build" });

    const manual = retryStaleChunkReloadWhenReachable({
      reload: () => reload("manual"),
      storage,
      timeoutMs: 0,
    });
    const automatic = scheduleStaleChunkReload({
      buildId: "target-build",
      storage,
      reload: () => reload("automatic"),
    });
    sharedProbe.resolve(new Response(null, { status: 200 }));

    await expect(Promise.all([manual, automatic])).resolves.toEqual([true, false]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(GUARD_KEY)).toBe(guard("target-build"));
    await expect(
      retryStaleChunkReloadWhenReachable({
        reload: () => reload("later"),
        storage,
        timeoutMs: 0,
      }),
    ).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("settles and aborts a hanging document probe after its deadline", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const fetchMock = stubHangingDocumentFetch();
    const retry = retryStaleChunkReloadWhenReachable({ reload, timeoutMs: 0 });

    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    const result = expect(retry).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    await result;

    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("stops automatic probes after a manual refresh succeeds during its retry delay", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const storage = memoryStorage();

    const automatic = scheduleStaleChunkReload({ buildId: "gateway-target", storage, reload });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const reloadedAt = Date.now();
    await expect(
      retryStaleChunkReloadWhenReachable({ reload, storage, timeoutMs: 0 }),
    ).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(automatic).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
    expect(storage.getItem(GUARD_KEY)).toBe(guard("gateway-target", reloadedAt));
  });

  it("lets a dismissed surface retire generic recovery but not a Gateway build target", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const storage = memoryStorage();

    const generic = scheduleStaleChunkReload({ storage, reload });
    await vi.advanceTimersByTimeAsync(0);
    cancelStaleChunkRecovery(storage);
    await expect(generic).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).not.toHaveBeenCalled();

    const targeted = scheduleStaleChunkReload({ buildId: "gateway-target", storage, reload });
    cancelStaleChunkRecovery(storage);
    await expect(targeted).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("starts fresh recovery for a surface that fails right after a dismissal", async () => {
    const heldProbe = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => heldProbe.promise)
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const storage = memoryStorage();

    const dismissed = scheduleStaleChunkReload({ storage, reload });
    await vi.advanceTimersByTimeAsync(0);
    cancelStaleChunkRecovery(storage);
    const rearmed = scheduleStaleChunkReload({ storage, reload });
    heldProbe.resolve(new Response(null, { status: 503 }));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);

    await expect(dismissed).resolves.toBe(false);
    await expect(rearmed).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps automatic recovery running after a failed manual retry", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    const storage = memoryStorage();

    const automatic = scheduleStaleChunkReload({ storage, reload });
    const manual = retryStaleChunkReloadWhenReachable({ reload, storage, timeoutMs: 0 });
    await expect(manual).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(automatic).resolves.toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("retryStaleChunkReloadWhenReachable single-shot", () => {
  it.each([
    { routeBase: "", resourceBase: "", automatic: false },
    { routeBase: "/control", resourceBase: "/control", automatic: false },
    { routeBase: "/portable", resourceBase: "", automatic: false },
    { routeBase: "/control", resourceBase: "/control", automatic: true },
    { routeBase: "", resourceBase: "", automatic: false, devGateway: true },
  ])(
    "reloads a chat deep link through its serving document ($routeBase, $resourceBase, automatic: $automatic, dev: $devGateway)",
    async ({ routeBase, resourceBase, automatic, devGateway }) => {
      const replace = stubDocumentNavigation();
      const location = new URL(
        `http://localhost${routeBase}/chat/main/12345678aaaa40008000000000000001?view=split#files`,
      );
      Object.assign(window.location, { href: location.href, pathname: location.pathname });
      document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, resourceBase);
      if (devGateway) {
        vi.stubGlobal("OPENCLAW_UI_DEV_GATEWAY", {
          gatewayUrl: "ws://gateway.example/control",
          proxyPath: "/__gateway__",
        });
      }
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const target = new URL(input instanceof Request ? input.url : input, location);
        return new Response(null, {
          status: target.pathname === `${resourceBase}/index.html` ? 200 : 405,
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        automatic
          ? scheduleStaleChunkReload()
          : retryStaleChunkReloadWhenReachable({ timeoutMs: 0 }),
      ).resolves.toBe(true);

      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `${location.origin}${resourceBase}/index.html`,
        expect.objectContaining({
          cache: "no-store",
          headers: { "X-OpenClaw-Reachability-Probe": "1" },
        }),
      );
      expect(replace).toHaveBeenCalledOnce();
      const destination = new URL(replace.mock.calls[0]![0]);
      expect(destination.pathname).toBe(location.pathname);
      expect(destination.searchParams.get("view")).toBe("split");
      expect(destination.hash).toBe("#files");
    },
  );
});

describe("retryStaleChunkReloadWhenReachable", () => {
  it.each(["before", "during"] as const)(
    "does not reload when recovery is retired %s the document probe",
    async (retirement) => {
      const response = deferred<Response>();
      const probe = vi.fn<typeof fetch>(() => response.promise);
      vi.stubGlobal("fetch", probe);
      const reload = vi.fn();
      let current = retirement === "during";
      const pending = retryStaleChunkReloadWhenReachable({ canReload: () => current, reload });
      current = false;
      response.resolve(new Response(null, { status: 200 }));
      await expect(pending).resolves.toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(probe).toHaveBeenCalledTimes(retirement === "during" ? 1 : 0);
    },
  );

  it("admits one reload when retries complete together", async () => {
    const reachable = deferred<Response>();
    const reload = vi.fn();
    const storage = memoryStorage({ [GUARD_KEY]: "replacement-build" });
    const probe = vi.fn<typeof fetch>(() => reachable.promise);
    vi.stubGlobal("fetch", probe);
    const retries = [
      retryStaleChunkReloadWhenReachable({ reload, storage }),
      retryStaleChunkReloadWhenReachable({ reload, storage }),
    ];
    reachable.resolve(new Response(null, { status: 200 }));
    await expect(Promise.all(retries)).resolves.toEqual([true, false]);
    expect(probe).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(GUARD_KEY)).toBe(guard(CONTROL_UI_BUILD_INFO.buildId));
  });
});

describe("installMissingStylesheetRecovery", () => {
  function setReadyState(readyState: DocumentReadyState) {
    return vi.spyOn(document, "readyState", "get").mockReturnValue(readyState);
  }

  function dispatchStylesheetError(href = "/assets/index-AbCd1234.css") {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
    link.dispatchEvent(new Event("error"));
    link.remove();
  }

  it.each(["/fonts/geist.css", "/themes/claw.css", "/plugins/example/style.css"])(
    "ignores optional stylesheet failure: %s",
    async (href) => {
      const replace = stubDocumentNavigation();
      setReadyState("loading");
      const probe = stubDocumentFetch();
      const uninstall = installMissingStylesheetRecovery();
      try {
        dispatchStylesheetError(href);
        await vi.advanceTimersByTimeAsync(0);
        expect(probe).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
        expect(document.querySelector('[role="alert"]')).toBeNull();
      } finally {
        uninstall();
      }
    },
  );

  it("does nothing when the stylesheet sentinel is present and removes listeners", () => {
    stubDocumentNavigation();
    setReadyState("complete");
    document.documentElement.style.setProperty("--openclaw-css-ok", "1");
    const fetchMock = stubDocumentFetch();
    const uninstall = installMissingStylesheetRecovery();
    try {
      window.dispatchEvent(new Event("load"));
      dispatchStylesheetError();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });

  it("schedules recovery when the sentinel is missing at load", async () => {
    const replace = stubDocumentNavigation();
    setReadyState("loading");
    const fetchMock = stubDocumentFetch(new Response(null, { status: 200 }));
    const uninstall = installMissingStylesheetRecovery();
    try {
      window.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      expect(replace).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it("shows a reload banner when automatic recovery is unavailable", async () => {
    stubDocumentNavigation();
    const translate = vi.spyOn(i18n, "t").mockImplementation((key) => {
      if (key === "lazyView.stylesFailed") {
        return "Localized stylesheet failure";
      }
      if (key === "common.reload") {
        return "Localized reload";
      }
      return key;
    });
    setReadyState("complete");
    const fetchMock = stubDocumentFetch(
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
    );
    const uninstall = installMissingStylesheetRecovery();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
      const banner = document.querySelector<HTMLElement>('[role="alert"]');
      const reloadButton = banner?.querySelector<HTMLButtonElement>("button");
      expect(banner?.textContent).toContain("Localized stylesheet failure");
      expect(reloadButton?.textContent).toBe("Localized reload");
      expect(translate).toHaveBeenCalledWith("lazyView.stylesFailed", undefined);
      expect(translate).toHaveBeenCalledWith("common.reload", undefined);
      reloadButton?.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(banner?.isConnected).toBe(true);
    } finally {
      uninstall();
    }
  });

  it("detects at most once when the resource error and load paths both fire", async () => {
    const replace = stubDocumentNavigation();
    setReadyState("loading");
    const fetchMock = stubDocumentFetch(new Response(null, { status: 200 }));
    const uninstall = installMissingStylesheetRecovery();
    try {
      dispatchStylesheetError();
      window.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(0);
      expect(replace).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it("uninstall removes the banner and listeners", async () => {
    stubDocumentNavigation();
    const readyState = setReadyState("loading");
    const fetchMock = stubDocumentFetch(new Response(null, { status: 503 }));
    const uninstallListeners = installMissingStylesheetRecovery();
    uninstallListeners();
    dispatchStylesheetError();
    window.dispatchEvent(new Event("load"));
    expect(fetchMock).not.toHaveBeenCalled();

    readyState.mockReturnValue("complete");
    const uninstall = installMissingStylesheetRecovery();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
      uninstall();
      expect(document.querySelector('[role="alert"]')).toBeNull();
      dispatchStylesheetError();
      window.dispatchEvent(new Event("load"));
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });
});

describe("retryStaleChunkReloadWhenReachable deadline enforcement", () => {
  it("resolves at the remaining deadline even when a fetch does not settle on abort", async () => {
    const response = deferred<Response>();
    const probe = vi.fn<typeof fetch>(() => response.promise);
    vi.stubGlobal("fetch", probe);
    const reload = vi.fn();
    const pending = retryStaleChunkReloadWhenReachable({ reload, timeoutMs: 5_000 });
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      response.resolve(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});

it("keeps probing past a wall-clock step before the wait deadline", async () => {
  const reload = vi.fn();
  const probe = stubDocumentFetch(new Response(null, { status: 503 }));
  const pending = retryStaleChunkReloadWhenReachable({ reload, timeoutMs: 5_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledOnce();
  vi.setSystemTime(Date.now() + 10_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(probe.mock.calls.length).toBeGreaterThan(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(pending).resolves.toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

describe("proxy access refusal during chunk recovery", () => {
  it.each([
    [
      "opaqueredirect",
      () =>
        Object.defineProperty(new Response(null, { status: 302 }), "type", {
          value: "opaqueredirect",
        }),
    ],
    ["401", () => new Response(null, { status: 401 })],
    ["403", () => new Response(null, { status: 403 })],
  ])(
    "hands %s document probes to browser auth recovery without reloading",
    async (_kind, makeResponse) => {
      const failures: Array<string | null> = [];
      const stop = bindBrowserHttpFailures((url) => failures.push(url));
      const fetchMock = vi.fn<typeof fetch>(async () => makeResponse());
      vi.stubGlobal("fetch", fetchMock);
      const reload = vi.fn();
      try {
        await expect(retryStaleChunkReloadWhenReachable({ reload, timeoutMs: 0 })).resolves.toBe(
          false,
        );
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringMatching(/\/index\.html$/),
          expect.objectContaining({ redirect: "manual" }),
        );
        expect(failures).toEqual([null]);
        expect(reload).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    },
  );

  it("wakes retryControlUiImport immediately when browser auth is restored", async () => {
    const failures: Array<string | null> = [];
    const stop = bindBrowserHttpFailures((url) => failures.push(url));
    let authenticated = false;
    const fetchMock = vi.fn<typeof fetch>(async () =>
      authenticated
        ? new Response(
            `<script>globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO=${JSON.stringify(CONTROL_UI_BUILD_INFO)};</script>`,
          )
        : Object.defineProperty(new Response(null, { status: 302 }), "type", {
            value: "opaqueredirect",
          }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValueOnce("loaded-after-auth");
    try {
      const pending = retryControlUiImport(load);
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toEqual([null]);
      expect(load).toHaveBeenCalledOnce();
      authenticated = true;
      notifyBrowserAuthRestored();
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toBe("loaded-after-auth");
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
});
