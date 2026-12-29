import { createRastermill, encodePngRgba } from "rastermill";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { openReadinessWindow } from "./computer-readiness-window.js";
import { checkGatewayComputerReadiness } from "./computer-readiness.js";
import type { GatewayComputerService } from "./computer-service.js";
import { computerCapabilities } from "./computer.test-support.js";

vi.mock("./computer-readiness-window.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./computer-readiness-window.js")>()),
  openReadinessWindow: vi.fn(),
}));
vi.mock("./native-computer-launch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-computer-launch.js")>()),
  openNativeReadinessWindow: async (
    { title, field }: { title: string; field: string },
    open: (
      input: Parameters<typeof openReadinessWindow>[0],
    ) => ReturnType<typeof openReadinessWindow>,
  ) => open({ title, field, env: {} }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const png = encodePngRgba(new Uint8Array(100 * 30 * 4).fill(255), 100, 30);
const processor = createRastermill({ execution: "internal" });

function capture(field: string, size: number, stale: boolean) {
  const width = 26 * size + 37;
  const pixels = new Uint8Array(width * 40 * 4).fill(255);
  const bits = Number.parseInt(field.slice(0, 6), 16) ^ (stale ? 1 : 0);
  for (let x = 0; x < 26 * size; x++) {
    const tile = Math.floor(x / size);
    const color =
      tile === 0 || tile === 25
        ? [0, 255, 255]
        : bits & (1 << (24 - tile))
          ? [0, 0, 0]
          : [255, 255, 255];
    for (let y = 9; y < 29; y++) {
      pixels.set(color, (y * width + 13 + x) * 4);
    }
  }
  return encodePngRgba(pixels, width, 40);
}

function windowImage(field: string, fault?: string) {
  switch (fault) {
    case "image":
      return undefined;
    case "text":
      return "aW1hZ2U=";
    case "truncated":
      return png.subarray(0, 33).toString("base64");
    case "white-window":
      return png.toString("base64");
    default:
      return capture(field, 8, fault === "stale-window").toString("base64");
  }
}

function setup(fault?: string, env: NodeJS.ProcessEnv = {}, release?: () => Promise<unknown>) {
  const caps = computerCapabilities({ id: "cua-computer", label: "Test", generation: "one" }, [
    "screenshot",
    "list_windows",
    "get_window_state",
    "left_click",
    "key",
    "set_value",
  ]);
  caps.targets = ["screen", "element", "window"];
  if (fault === "no-snapshot") {
    caps.actions = caps.actions.filter((action) => action !== "screenshot");
  }
  caps.observations = ["image", "accessibility"];
  caps.deliveryModes = fault === "foreground" ? ["foreground"] : ["background", "foreground"];
  const lost = new AbortController();
  const stop = new AbortController();
  const focused = createDeferredCore<boolean>();
  const verified = createDeferredCore();
  let current = true;
  const close = vi.fn(async () => {
    current = fault !== "revoked";
  });
  let title = "",
    field = "",
    value = "",
    revision = 0;
  vi.mocked(openReadinessWindow).mockImplementation((params) => {
    title = params.title;
    field = params.field;
    if (fault === "prefocused") {
      focused.resolve(false);
    }
    return {
      ready: Promise.resolve(),
      async armClick() {
        if (fault === "blur") {
          lost.abort();
        }
      },
      focused: focused.promise,
      verified: verified.promise,
      close,
      lost: lost.signal,
    };
  });
  const invoke = vi.fn<GatewayComputerService["invoke"]>(async ({ command, params }) => {
    if (command === "screen.snapshot") {
      if (fault === "desktop") {
        throw new Error("Desktop capture unavailable");
      }
      const desktop =
        fault === "black-desktop"
          ? encodePngRgba(
              new Uint8Array(100 * 30 * 4).fill(0).map((_, i) => (i % 4 === 3 ? 255 : 0)),
              100,
              30,
            )
          : capture(field, 4, fault === "stale-desktop");
      const jpeg = (await processor.encode(desktop, { format: "jpeg", quality: 80 })).data.toString(
        "base64",
      );
      return {
        format: "jpeg",
        base64: fault === "format" ? png.toString("base64") : jpeg,
        displayFrameId: fault === "frame" ? undefined : "frame",
      };
    }
    switch (params.action) {
      case "list_windows":
        return {
          ok: true,
          details: {
            windows: [
              { windowRef: "user", title: "other" },
              { windowRef: "test", title: fault === "session" ? "other" : title },
            ],
          },
        };
      case "get_window_state": {
        revision++;
        if (
          (fault === "before-write" && revision === 2) ||
          (fault === "between-writes" && revision === 3)
        ) {
          lost.abort();
        }
        return {
          ok: true,
          observation: {
            kind: "window",
            format: "png",
            base64: params.includeScreenshot ? windowImage(field, fault) : undefined,
            observationId: fault === "stale" ? "old" : String(revision),
            elements: [
              {
                elementRef: "entry" + revision,
                role: "text",
                label: fault === "identity" && revision > 1 ? "other" : field,
                value,
                bounds: { x: 0, y: 0, width: 100, height: 30 },
              },
            ],
          },
        };
      }
      case "left_click":
        if (fault === "prefocused" || fault === "focus-only") {
          focused.resolve(false);
          return { ok: true, effect: "unverifiable" };
        }
        if (fault === "refusal") {
          throw new Error("COMPUTER_REFUSED_background_unavailable: private details");
        }
        if (fault === "lost") {
          lost.abort();
        }
        if (fault === "cancel") {
          stop.abort();
        }
        if (fault !== "timeout") {
          focused.resolve(fault !== "confirmed");
        }
        return { ok: true, effect: fault === "confirmed" ? "confirmed" : "unverifiable" };
      case "set_value":
      case "key":
        if (fault === "blur-success") {
          lost.abort();
        }
        if (fault === "takeover") {
          throw new Error("Input paused");
        }
        if (fault !== "noop") {
          value = typeof params.value === "string" ? params.value : value + String(params.keys);
        }
        if (value === "ok") {
          verified.resolve();
        }
        return { ok: true };
      case "__close_execution":
        if (release) {
          return release();
        }
        if (fault === "cleanup") {
          throw new Error("close failed");
        }
        return { ok: true };
      default:
        throw new Error("Unexpected action");
    }
  });
  const run = () =>
    checkGatewayComputerReadiness({
      computer: {
        status: async () => ({ configured: true, available: true, computerUse: caps }),
        invoke,
      },
      assertCurrent() {
        if (!current) {
          throw new Error("Desktop session changed");
        }
      },
      signal: stop.signal,
      env,
    });
  const requests = () => invoke.mock.calls.map(([request]) => request);
  const actions = () => requests().map(({ params, command }) => params.action ?? command);
  return { run, close, requests, actions, stop };
}

it.each(["darwin", "win32"] as const)("requires a new click on %s", async (platform) => {
  mockProcessPlatform(platform);
  const control = setup();
  expect(await control.run()).toEqual({ ready: true });
  expect(await setup("confirmed").run()).toEqual({ ready: true });
  const early = setup("prefocused");
  expect(await early.run()).toEqual({ ready: false, step: "click" });
  expect(early.requests().some(({ params }) => params.action === "key")).toBe(false);
  expect(early.close).toHaveBeenCalledOnce();
  expect(early.requests().some(({ params }) => params.action === "left_click")).toBe(false);
  const noop = setup("focus-only");
  expect(await noop.run()).toEqual({ ready: false, step: "click" });
  expect(noop.actions()).toEqual([
    "list_windows",
    "get_window_state",
    "screen.snapshot",
    "left_click",
    "__close_execution",
  ]);
});

it.each([undefined, 5000, 95000])(
  "uses the readiness budget for the window and a separate cleanup wait (%s)",
  async (ms) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "desktop.readiness": ms, "desktop.readiness-cleanup": ms && ms + 1 }),
    );
    try {
      const timers = vi.spyOn(AbortSignal, "timeout");
      const f = setup();
      expect(await f.run()).toEqual({ ready: true });
      expect(timers).toHaveBeenCalledWith(ms ?? 60000);
      expect(timers).toHaveBeenCalledWith(ms === undefined ? 35000 : ms + 1);
      expect(openReadinessWindow).toHaveBeenCalledWith(expect.anything(), ms ?? 60000);
      expect(f.close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("requires a fresh targeted observation per click and key and reads back both characters", async () => {
  const f = setup();
  expect(await f.run()).toEqual({ ready: true });
  const requests = f.requests();
  expect(f.actions()).toEqual([
    "list_windows",
    "get_window_state",
    "screen.snapshot",
    "left_click",
    "get_window_state",
    "key",
    "get_window_state",
    "key",
    "get_window_state",
    "__close_execution",
  ]);
  expect(requests[2]?.params).toMatchObject({
    executionId: requests[0]?.params.executionId,
    screenIndex: 0,
    format: "jpeg",
  });
  expect(
    requests
      .filter((r) => r.params.action === "get_window_state")
      .map((r) => r.params.includeScreenshot),
  ).toEqual([true, false, false, false]);
  for (const [index, keys] of [undefined, "o", "k"].entries()) {
    expect(requests[index * 2 + 3]?.params).toEqual({
      executionId: requests[0]?.params.executionId,
      action: keys ? "key" : "left_click",
      ...(keys ? { keys } : {}),
      deliveryMode: "background",
      windowRef: "test",
      elementRef: "entry" + (index + 1),
      observationId: String(index + 1),
    });
  }
  expect(new Set(requests.map((r) => r.owner)).size).toBe(1);
  expect(new Set(requests.map((r) => r.idempotencyKey)).size).toBe(requests.length);
  expect(f.close).toHaveBeenCalledOnce();
});

it.runIf(process.platform === "linux")(
  "scopes the X11 click to the armed field and uses background text entry only",
  async () => {
    const env = { XDG_SESSION_TYPE: "x11", DISPLAY: ":99" };
    const f = setup(undefined, env);
    expect(await f.run()).toEqual({ ready: true });
    const requests = f.requests();
    const target = { windowRef: "test", executionId: requests[0]?.params.executionId };
    expect(
      requests
        .filter((r) => r.params.action === "left_click" || r.params.action === "set_value")
        .map((r) => r.params),
    ).toEqual([
      {
        ...target,
        action: "left_click",
        deliveryMode: "foreground",
        elementRef: "entry1",
        observationId: "1",
      },
      {
        ...target,
        action: "set_value",
        value: "o",
        deliveryMode: "background",
        elementRef: "entry2",
        observationId: "2",
      },
      {
        ...target,
        action: "set_value",
        value: "ok",
        deliveryMode: "background",
        elementRef: "entry3",
        observationId: "3",
      },
    ]);
    const blurred = setup("blur", env);
    expect(await blurred.run()).toEqual({ ready: false, step: "click" });
    expect(blurred.actions()).toEqual([
      "list_windows",
      "get_window_state",
      "screen.snapshot",
      "__close_execution",
    ]);
    expect(blurred.close).toHaveBeenCalledOnce();
  },
);

it.runIf(process.platform === "linux").each([
  ["before-write", 0],
  ["between-writes", 1],
  ["blur-success", 1],
] as const)(
  "rejects X11 proof on %s despite successful driver responses",
  async (fault, writes) => {
    const f = setup(fault, { XDG_SESSION_TYPE: "x11", DISPLAY: ":99" });
    expect(await f.run()).toMatchObject({ ready: false });
    const requests = f.requests();
    const entries = requests.filter((r) => r.params.action === "set_value");
    expect(entries).toHaveLength(writes);
    if (fault === "between-writes") {
      const read = requests.findLast((r) => r.params.action === "get_window_state");
      expect(read?.signal?.aborted).toBe(false);
      expect(() => read?.assertCurrent()).toThrow();
    }
    for (const request of entries) {
      expect(request.params).toMatchObject({
        windowRef: "test",
        value: "o",
        deliveryMode: "background",
      });
    }
    expect(requests.some((r) => r.params.action === "key" || r.params.action === "type")).toBe(
      false,
    );
    expect(requests.at(-1)?.params.action).toBe("__close_execution");
    expect(f.close).toHaveBeenCalledOnce();
  },
);

it("does not select X11 activation on an XWayland display", async () => {
  const f = setup("refusal", {
    XDG_SESSION_TYPE: "wayland",
    WAYLAND_DISPLAY: "wayland-0",
    DISPLAY: ":99",
  });
  expect(await f.run()).toEqual({ ready: false, step: "unsupported" });
  expect(f.actions()).toEqual([
    "list_windows",
    "get_window_state",
    "screen.snapshot",
    "left_click",
    "__close_execution",
  ]);
  expect(f.requests()[3]?.params.deliveryMode).toBe("background");
});

it.each(["foreground", "no-snapshot"])(
  "rejects unsupported provider (%s) before opening a fixture",
  async (fault) => {
    const f = setup(fault);
    expect(await f.run()).toEqual({ ready: false, step: "unsupported" });
    expect(openReadinessWindow).not.toHaveBeenCalled();
    expect(f.requests()).toHaveLength(0);
  },
);

it.each([
  ["session", "window", 0],
  ["white-window", "capture", 0],
  ["black-desktop", "capture", 0],
  ["stale-window", "capture", 0],
  ["stale-desktop", "capture", 0],
  ["image", "capture", 0],
  ["text", "capture", 0],
  ["truncated", "capture", 0],
  ["desktop", "capture", 0],
  ["frame", "capture", 0],
  ["format", "capture", 0],
  ["refusal", "unsupported", 1],
  ["identity", "focus", 1],
  ["stale", "focus", 1],
  ["lost", "click", 1],
  ["cancel", "cancelled", 1],
  ["takeover", "type", 2],
  ["noop", "readback", 2],
  ["cleanup", "cleanup", 3],
  ["revoked", "cancelled", 3],
] as const)("stops and releases its execution on %s", async (fault, step, inputs) => {
  const f = setup(fault);
  expect(await f.run()).toEqual({ ready: false, step });
  expect(
    f.requests().filter((r) => ["key", "left_click"].includes(String(r.params.action))),
  ).toHaveLength(inputs);
  expect(f.requests().at(-1)?.params.action).toBe("__close_execution");
  expect(f.close).toHaveBeenCalledOnce();
});

it.each(["close", "release", "cancel", "cleanup timeout", "close rejected", "unknown release"])(
  "separates verified interaction from cleanup: %s",
  async (scenario) => {
    const interaction = new AbortController();
    const cleanup = new AbortController();
    vi.spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(interaction.signal)
      .mockReturnValueOnce(cleanup.signal);
    const started = createDeferredCore();
    const finish = createDeferredCore();
    const f = setup(undefined, {}, async () => {
      started.resolve();
      if (scenario === "release") {
        await finish.promise;
      }
      return scenario === "unknown release" ? {} : { ok: true };
    });
    if (scenario !== "release") {
      f.close.mockImplementation(() => finish.promise);
    }
    const result = f.run();
    await started.promise;
    interaction.abort();
    if (scenario === "cancel") {
      f.stop.abort();
    }
    if (scenario === "cleanup timeout") {
      cleanup.abort();
    }
    if (scenario === "close rejected") {
      finish.reject(new Error("Window still open"));
    } else {
      finish.resolve();
    }
    expect(await result).toEqual(
      scenario === "close" || scenario === "release"
        ? { ready: true }
        : { ready: false, step: scenario === "cancel" ? "cancelled" : "cleanup" },
    );
  },
);

it("times out waiting for independent focus confirmation without typing", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const f = setup("timeout");
  const result = f.run();
  await vi.waitFor(() => expect(f.requests().at(-1)?.params.action).toBe("left_click"));
  deadline.abort();
  expect(await result).toEqual({ ready: false, step: "timeout" });
  expect(f.requests().at(-1)?.params.action).toBe("__close_execution");
  expect(f.close).toHaveBeenCalledOnce();
});
