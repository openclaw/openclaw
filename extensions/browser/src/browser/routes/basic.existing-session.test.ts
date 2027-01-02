import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import chromeExtensionManifest from "../../../chrome-extension/manifest.json" with { type: "json" };
import { useAutoCleanupTempDirTracker } from "../../../test-support.js";
import { BrowserTabNotFoundError } from "../errors.js";
import type { ProfileContext } from "../server-context.js";
import { makeBrowserProfile } from "../server-context.test-harness.js";
import { createRouteFixture } from "./request.test-support.js";

const graphics = vi.hoisted(() => ({ endpoint: vi.fn(), read: vi.fn() }));

vi.mock("../chrome-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chrome-mcp.js")>()),
  getChromeMcpPid: vi.fn(() => 4321),
  probeChromeMcpSnapshot: vi.fn(async () => undefined),
}));

vi.mock("../chrome.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chrome.js")>()),
  getChromeWebSocketEndpoint: graphics.endpoint,
}));
vi.mock("../cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cdp.helpers.js")>()),
  withCdpSocket: graphics.read,
}));

const { ProfileRestartRequiredError } = await import("../server-context.lifecycle.js");
const { probeChromeMcpSnapshot } = await import("../chrome-mcp.js");
const { registerBrowserBasicRoutes } = await import("./basic.js");

type Reachability = (
  timeoutMs?: number,
  options?: { ephemeral?: boolean; signal?: AbortSignal },
) => Promise<boolean>;
type ProbeOptions = {
  ready?: boolean;
  isReachable?: Reachability;
  executablePath?: string;
};

function makeState(
  profileOverrides: Parameters<typeof makeBrowserProfile>[0] = {},
  options: ProbeOptions = {},
) {
  const profile = makeBrowserProfile({
    headless: true,
    headlessSource: "default",
    ...profileOverrides,
  });
  const ready = options.ready ?? false;
  const isReachable =
    options.isReachable ?? (async () => profile.driver === "existing-session" && ready);
  const isTransportAvailable: ProfileContext["isTransportAvailable"] = async (
    ms,
    signal,
    probe,
  ) => {
    if (ready && probe) {
      const pageReady = await isReachable(ms, { ephemeral: true, signal });
      probe.onResult(pageReady ? 1 : null);
    }
    return ready;
  };
  return {
    resolved: {
      enabled: true,
      headless: profile.headless,
      noSandbox: false,
      executablePath: options.executablePath,
    },
    profiles: new Map(),
    forProfile: () => ({ profile, isHttpReachable: async () => ready, isTransportAvailable }),
  };
}

function existingState(options: ProbeOptions = {}) {
  return makeState(
    {
      name: "chrome-live",
      driver: "existing-session",
      cdpPort: 0,
      cdpUrl: "",
      headless: false,
      headlessSource: undefined,
      attachOnly: true,
    },
    { ready: true, ...options },
  );
}

async function callRoute(params: {
  route?: "/" | "/doctor" | "/start";
  query?: Record<string, unknown>;
  state: ReturnType<typeof makeState>;
  signal?: AbortSignal;
  forProfile?: () => unknown;
  expectedStatus?: number;
}) {
  const routes = createRouteFixture();
  registerBrowserBasicRoutes(routes.app, {
    state: () => params.state,
    forProfile: params.forProfile ?? params.state.forProfile,
  } as never);

  const response = await routes.request(
    params.route === "/start" ? "post" : "get",
    params.route ?? "/",
    {
      query: params.query ?? { profile: params.state.forProfile().profile.name },
      ...(params.signal ? { signal: params.signal } : {}),
    },
  );
  expect(response.statusCode).toBe(params.expectedStatus ?? 200);
  expect(response.body).toBeTypeOf("object");
  return response.body as Record<string, unknown>;
}

function trackLaunch(
  state: ReturnType<typeof makeState>,
  mode: { headless?: boolean; headlessSource?: string } = {},
) {
  state.profiles.set("openclaw", {
    running: {
      pid: 222,
      exe: { kind: "chromium" },
      cdpPort: 18800,
      ...mode,
    },
  });
}

describe("basic browser routes", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.skipIf(process.platform !== "linux")(
    "doctor diagnoses an executable that cannot load without launching a browser",
    async () => {
      const executablePath = path.join(tempDirs.make("browser-doctor-"), "chrome");
      fs.writeFileSync(
        executablePath,
        "#!/bin/sh\necho 'error while loading shared libraries: libnss3.so: cannot open shared object file' >&2\nexit 127\n",
        { mode: 0o700 },
      );
      const state = makeState({ executablePath });
      const report = await callRoute({ state, route: "/doctor" });
      expect(report.ok).toBe(false);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "managed-executable",
          status: "fail",
          summary: expect.stringContaining("libnss3.so"),
        }),
      );
      expect(JSON.stringify(report.checks)).not.toContain("launchable");
      expect((await callRoute({ state })).detectError).toBeNull();
    },
  );

  beforeEach(() => {
    graphics.endpoint.mockReset();
    graphics.read.mockReset();
  });

  it("reports version drift only from the selected extension profile owner", async () => {
    const outdatedVersion = chromeExtensionManifest.version === "2.0.0" ? "1.0.0" : "2.0.0";
    const state = {
      ...makeState({ name: "chrome", driver: "extension", attachOnly: true }, { ready: true }),
      extensionRelays: new Map([
        ["chrome", { bridge: { identity: { extensionVersion: outdatedVersion } } }],
        ["other", { bridge: { identity: { extensionVersion: chromeExtensionManifest.version } } }],
      ]),
    };

    const report = await callRoute({
      route: "/doctor",
      query: { profile: "chrome" },
      state,
    });
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: "extension-version",
        status: "warn",
      }),
    );
    expect(report.status).not.toHaveProperty("chromeExtension");
  });

  it("releases the doctor transaction, restarts once, and retries the live probe", async () => {
    const ensureBrowserAvailable = vi.fn(async () => {});
    const ensureTabAvailable = vi
      .fn()
      .mockRejectedValueOnce(new ProfileRestartRequiredError())
      .mockResolvedValueOnce({
        targetId: "7",
        url: "https://example.com",
      });
    const state = existingState();
    const profileCtx = {
      ...state.forProfile(),
      ensureBrowserAvailable,
      ensureTabAvailable,
    };
    await callRoute({
      state,
      forProfile: () => profileCtx,
      route: "/doctor",
      query: { profile: "chrome-live", deep: "true" },
    });
    expect(ensureBrowserAvailable).toHaveBeenCalledOnce();
    expect(ensureTabAvailable).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["open", true, true],
    ["closed", false, false],
    ["closed while its helper runs", true, false],
  ])("deep doctor reports the attach it tested with Chrome %s", async (_name, running, open) => {
    let attached = false;
    const state = existingState({ ready: running, isReachable: async () => attached });
    const report = await callRoute({
      state,
      forProfile: () => ({
        ...state.forProfile(),
        ensureTabAvailable: async () => {
          if (!open) {
            throw new Error("Could not connect to Chrome");
          }
          attached = true;
          return { targetId: "7", url: "https://example.com" };
        },
      }),
      route: "/doctor",
      query: { profile: "chrome-live", deep: "true" },
    });
    const status = open ? "pass" : "fail";
    const advice = open ? {} : { fixHint: expect.stringContaining("chrome://inspect") };
    expect(report).toMatchObject({
      ok: open,
      status: { running, pageReady: open },
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "attach-target", status, ...advice }),
        expect.objectContaining({ id: "live-snapshot", status }),
      ]),
    });
  });

  it.each([
    {
      page: "an allowed page",
      url: "about:blank",
      snapshots: 1,
      expected: { status: "pass" },
    },
    {
      page: "a page the browser policy blocks",
      url: "http://127.0.0.1:3000/",
      snapshots: 0,
      expected: {
        status: "fail",
        summary: "browser navigation blocked by policy",
        fixHint:
          "Open a page that browser policy allows in the current tab, or select an allowed tab with openclaw browser --browser-profile chrome-live focus <tab>, then retry with openclaw browser --browser-profile chrome-live doctor --deep.",
      },
    },
    {
      page: "an allowed page whose tab is gone",
      url: "about:blank",
      snapshotError: new BrowserTabNotFoundError(),
      snapshots: 1,
      expected: {
        status: "fail",
        summary: expect.stringContaining("tab not found"),
        fixHint:
          "List the open tabs with openclaw browser --browser-profile chrome-live tabs, select one with openclaw browser --browser-profile chrome-live focus <tab>, then retry with openclaw browser --browser-profile chrome-live doctor --deep.",
      },
    },
    {
      page: "an allowed page whose snapshot fails",
      url: "about:blank",
      snapshotError: new Error("snapshot failed"),
      snapshots: 1,
      expected: {
        status: "fail",
        summary: "Error: snapshot failed",
        fixHint:
          "Run openclaw browser --browser-profile chrome-live start, then retry with openclaw browser --browser-profile chrome-live doctor --deep.",
      },
    },
  ])("deep doctor applies the page policy to $page", async (row) => {
    vi.mocked(probeChromeMcpSnapshot).mockClear();
    if (row.snapshotError) {
      vi.mocked(probeChromeMcpSnapshot).mockRejectedValueOnce(row.snapshotError);
    }
    const state = existingState();
    Object.assign(state.resolved, { ssrfPolicy: { dangerouslyAllowPrivateNetwork: false } });
    const report = await callRoute({
      state,
      forProfile: () => ({
        ...state.forProfile(),
        ensureTabAvailable: async () => ({ targetId: "7", url: row.url }),
      }),
      route: "/doctor",
      query: { profile: "chrome-live", deep: "true" },
    });
    expect(report.checks).toContainEqual(
      expect.objectContaining({ id: "live-snapshot", ...row.expected }),
    );
    expect(vi.mocked(probeChromeMcpSnapshot).mock.calls).toEqual(
      Array.from({ length: row.snapshots }, () => [
        expect.objectContaining({ assertCurrentUrlAllowed: expect.any(Function) }),
      ]),
    );
  });

  it("deep doctor keeps the live check's hint for a managed profile", async () => {
    const state = makeState();
    const report = await callRoute({
      state,
      forProfile: () => ({
        ...state.forProfile(),
        ensureTabAvailable: async () => {
          throw new BrowserTabNotFoundError();
        },
      }),
      route: "/doctor",
      query: { deep: "true" },
    });
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: "live-snapshot",
        status: "fail",
        fixHint: "Run openclaw browser start, then retry with openclaw browser doctor --deep.",
      }),
    );
  });

  it.each([
    ["not started", false],
    ["started, with only its helper running", true],
  ])("plain doctor does not contact an existing session that is %s", async (_name, running) => {
    const ensureTabAvailable = vi.fn();
    const state = existingState({ ready: running, isReachable: async () => false });
    const report = await callRoute({
      state,
      forProfile: () => ({ ...state.forProfile(), ensureTabAvailable }),
      route: "/doctor",
      query: { profile: "chrome-live" },
    });
    expect(ensureTabAvailable).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      ok: false,
      status: { running, pageReady: false },
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "attach-target", status: "fail", summary: "Not attached" }),
      ]),
    });
  });

  it("discovers registered engines and reports the selected lightpanda contract", async () => {
    const response = await callRoute({
      state: makeState({ engine: "lightpanda", attachOnly: true }),
    });
    expect(response).toMatchObject({
      engine: "lightpanda",
      sessionScope: "connection",
      screenshotFidelity: "none",
    });
    expect(response.availableEngines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "lightpanda", launchMode: "attach-only" }),
        expect.objectContaining({ id: "chromium", launchMode: "managed-or-attach" }),
      ]),
    );
  });

  it.each([
    {
      name: "local profile",
      route: "/doctor",
      profile: { executablePath: process.execPath },
      executablePath: "/definitely-missing-global-chromium",
    },
    {
      name: "remote profile",
      route: "/",
      profile: {
        cdpHost: "remote.example",
        cdpIsLoopback: false,
        cdpUrl: "http://remote.example:9222",
        executablePath: "/definitely-missing-ignored-profile-chromium",
      },
      executablePath: process.execPath,
    },
  ] as const)(
    "detects the owning executable for $name",
    async ({ route, profile, executablePath }) => {
      const response = await callRoute({
        route,
        state: makeState(profile, { executablePath }),
      });
      expect(route === "/doctor" ? response.status : response).toMatchObject({
        executablePath: profile.executablePath,
        detectedBrowser: "custom",
        detectedExecutablePath: process.execPath,
        detectError: null,
      });
      if (route === "/doctor") {
        expect(response.ok).toBe(true);
      }
    },
  );

  it("reports request-local headless source for tracked local launches", async () => {
    const state = makeState({
      cdpUrl: "http://openclaw:relay-token@127.0.0.1:18800",
    });
    trackLaunch(state, { headless: true, headlessSource: "request" });

    const response = await callRoute({ state });

    expect(response).toMatchObject({
      profile: "openclaw",
      pid: 222,
      chosenBrowser: "chromium",
      cdpUrl: "http://127.0.0.1:18800",
      headless: true,
      headlessSource: "request",
      graphics: null,
    });
    expect(graphics.endpoint).not.toHaveBeenCalled();
  });

  it("keeps status passive and inspects graphics only for deep doctor", async () => {
    const clock = vi.spyOn(Date, "now");
    onTestFinished(() => clock.mockRestore());
    const unavailable = {
      status: "unavailable",
      observedAt: 123,
      reason: "SystemInfo.getInfo timed out",
    } as const;
    const available = {
      status: "available",
      observedAt: 456,
      acceleration: "unknown",
    } as const;
    graphics.endpoint.mockResolvedValue({ url: "ws://127.0.0.1:18800/devtools/browser" });
    graphics.read
      .mockRejectedValueOnce(new Error(unavailable.reason))
      .mockResolvedValue({ gpu: {} });
    const state = makeState({}, { ready: true });
    trackLaunch(state);

    expect((await callRoute({ state })).graphics).toBeNull();
    expect(graphics.read).not.toHaveBeenCalled();
    for (const expected of [unavailable, available, available]) {
      clock.mockReturnValue(expected.observedAt);
      const report = await callRoute({ state, route: "/doctor", query: { deep: "true" } });
      expect(report.status).toMatchObject({ graphics: expected });
    }
    expect((await callRoute({ state })).graphics).toMatchObject(available);
    expect(graphics.read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["true", {}, undefined],
    ["maybe", {}, 'Invalid headless value. Use "true" or "false".'],
    [
      "true",
      { name: "chrome-live", driver: "existing-session", attachOnly: true },
      'Headless start override is only supported for locally launched openclaw profiles. Profile "chrome-live" is attach-only, remote, or existing-session.',
    ],
  ] as const)("validates start headless=%s for %j", async (headless, profile, error) => {
    const ensureBrowserAvailable = vi.fn(async () => {});
    const state = makeState({ headless: false, ...profile });
    const body = await callRoute({
      route: "/start",
      state,
      query: { headless },
      expectedStatus: error ? 400 : 200,
      forProfile: () => ({ profile: state.forProfile().profile, ensureBrowserAvailable }),
    });
    if (error) {
      expect(body.error).toBe(error);
      expect(ensureBrowserAvailable).not.toHaveBeenCalled();
    } else {
      expect(body).toEqual({ ok: true, profile: "openclaw" });
      expect(ensureBrowserAvailable).toHaveBeenCalledWith({ headless: true });
    }
  });

  it("cancels an in-flight Chrome MCP page-readiness probe", async () => {
    const controller = new AbortController();
    const cancellation = new Error("browser status cancelled");
    const isReachable = vi.fn<Reachability>(
      async (_timeoutMs, options) =>
        await new Promise<boolean>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(cancellation), {
            once: true,
          });
        }),
    );

    const pending = callRoute({
      state: existingState({ isReachable }),
      signal: controller.signal,
      expectedStatus: 500,
    });
    await vi.waitFor(() => expect(isReachable).toHaveBeenCalledOnce());
    controller.abort(cancellation);

    const response = await pending;
    expect(response.error).toBe("Error: browser status cancelled");
    const [, options] = expectDefined(isReachable.mock.calls[0], "reachability probe");
    expect(options?.signal).toMatchObject({ aborted: true, reason: cancellation });
  });
});
