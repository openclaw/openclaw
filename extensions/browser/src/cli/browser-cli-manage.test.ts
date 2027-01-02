import { AsyncWorkScope } from "openclaw/plugin-sdk/concurrency-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserStatus, ProfileStatus } from "../browser/client.js";
import { buildBrowserDoctorReport } from "../browser/doctor.js";
import {
  createBrowserManageProgram,
  getBrowserManageGatewayMock,
} from "./browser-cli-manage.test-helpers.js";
import { getBrowserCliRuntime, getBrowserCliRuntimeCapture } from "./browser-cli.test-support.js";

const runtime = getBrowserCliRuntime();
const capture = getBrowserCliRuntimeCapture();
const gateway = getBrowserManageGatewayMock();

function mockBrowserResponses(responses: Record<string, Record<string, unknown>>) {
  gateway.mockImplementation(async (_method, _opts, req) => responses[req.path ?? ""] ?? {});
}

function makeStatus(overrides: Partial<BrowserStatus> = {}) {
  return {
    enabled: true,
    profile: "chrome-live",
    driver: "existing-session" as const,
    transport: "chrome-mcp" as const,
    running: true,
    headless: false,
    ...overrides,
  };
}

function mockResponse(path: string, response: Record<string, unknown>) {
  mockBrowserResponses({ [path]: response });
}

function makeProfile(overrides: Partial<ProfileStatus> = {}) {
  return {
    name: "chrome-live",
    tabCount: 2,
    ...makeStatus(),
    ...overrides,
  };
}

function mockDoctor(
  report: Record<string, unknown> & { status: Partial<BrowserStatus> },
  tabs: Record<string, unknown>[] = [],
  profiles = [{ name: report.status.profile, running: true }],
) {
  mockBrowserResponses({
    "/doctor": report,
    "/profiles": { profiles },
    "/tabs": { running: true, tabs },
  });
}

async function run(args: string[]) {
  await createBrowserManageProgram().parseAsync(["browser", ...args], { from: "user" });
}

async function statusOutput(overrides: Partial<BrowserStatus>) {
  mockResponse("/", makeStatus(overrides));
  await run(["--browser-profile", overrides.profile ?? "chrome-live", "status"]);
  return lastRuntimeLog();
}

const secretUrl =
  "https://alice:supersecretpasswordvalue1234@example.com/chrome?token=supersecrettokenvalue1234567890";
function expectRedactedUrl(output: string) {
  expect(output).toContain("cdpUrl: https://example.com/chrome?token=supers…7890");
  for (const secret of [
    "alice",
    "supersecretpasswordvalue1234",
    "supersecrettokenvalue1234567890",
  ]) {
    expect(output).not.toContain(secret);
  }
}

function graphics(
  overrides: Partial<Extract<NonNullable<BrowserStatus["graphics"]>, { status: "available" }>>,
) {
  return {
    status: "available" as const,
    observedAt: 123,
    acceleration: "hardware" as const,
    renderer: "ANGLE (Intel)",
    vendor: "Intel",
    version: "OpenGL ES 3.0",
    backend: "(gl=angle,angle=metal)",
    devices: [],
    featureStatus: {},
    disabledFeatures: [],
    driverBugWorkarounds: [],
    videoDecoding: [],
    videoEncoding: [],
    ...overrides,
  };
}

function lastRuntimeLog(): string {
  const calls = runtime.log.mock.calls;
  const value = calls[calls.length - 1]?.[0];
  if (typeof value !== "string") {
    throw new Error("expected browser CLI runtime log");
  }
  return value;
}

function expectHumanOutput(exitCode: number) {
  expect(runtime.writeJson).not.toHaveBeenCalled();
  expect(runtime.exit).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(exitCode);
}

describe("browser manage output", () => {
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = 0;
    gateway.mockClear();
    capture.resetRuntimeCapture();
    runtime.exit.mockClear();
    runtime.writeJson.mockClear();
  });

  afterEach(() => {
    process.exitCode = previousExitCode ?? 0;
  });

  const userDataDir = "/Users/test/Library/Application Support/BraveSoftware/Brave-Browser";
  it.each([
    {
      overrides: { headlessSource: "default" },
      includes: ["transport: chrome-mcp", "headless: false (default)"],
      excludes: ["cdpPort:", "cdpUrl:"],
    },
    {
      overrides: { profile: "brave-live", userDataDir, color: "#FB542B" },
      includes: [`userDataDir: ${userDataDir}`],
      excludes: [],
    },
    {
      overrides: { cdpUrl: secretUrl, userDataDir },
      includes: ["transport: chrome-mcp"],
      excludes: ["userDataDir:"],
    },
    {
      overrides: { driver: "openclaw", transport: "cdp", graphics: graphics({}) },
      includes: ["graphics: hardware; renderer ANGLE (Intel); backend (gl=angle,angle=metal)"],
      excludes: [],
    },
  ] satisfies { overrides: Partial<BrowserStatus>; includes: string[]; excludes: string[] }[])(
    "renders status facts without leaking unrelated fields: $overrides",
    async ({ overrides, includes, excludes }) => {
      const output = await statusOutput(overrides);
      expect(includes.filter((text) => !output.includes(text))).toEqual([]);
      expect(excludes.filter((text) => output.includes(text))).toEqual([]);
      if ("cdpUrl" in overrides) {
        expectRedactedUrl(output);
      }
    },
  );
  it.each([false, true])("renders profiles with remote=%s", async (remote) => {
    mockResponse("/profiles", {
      profiles: [
        makeProfile(remote ? { name: "remote", transport: "cdp", cdpUrl: secretUrl } : {}),
      ],
    });
    await run(["profiles"]);
    const output = lastRuntimeLog();
    if (remote) {
      expectRedactedUrl(output);
    } else {
      expect(output).toContain("chrome-live: running (2 tabs) [existing-session]");
      expect(output).toContain("transport: chrome-mcp");
      expect(output).not.toContain("port: 0");
    }
  });

  it.each([
    { profile: "chrome-live", transport: "chrome-mcp", driver: ["--driver", "existing-session"] },
    { profile: "remote", transport: "cdp", driver: [] },
  ])(
    "redacts cdpUrl after creating a $transport profile",
    async ({ profile, transport, driver }) => {
      mockResponse("/profiles/create", {
        profile,
        transport,
        cdpUrl: secretUrl,
        isRemote: true,
      });
      await run(["create-profile", "--name", profile, ...driver, "--cdp-url", secretUrl]);

      const output = lastRuntimeLog();
      expect(output).toContain(`Created profile "${profile}"`);
      if (transport === "chrome-mcp") {
        expect(output).toContain("transport: chrome-mcp");
      }
      expectRedactedUrl(output);
    },
  );

  it("prints suggested tab references while keeping raw target ids visible", async () => {
    mockResponse("/tabs", {
      running: true,
      tabs: [
        {
          targetId: "RAW_TARGET_1",
          suggestedTargetId: "docs",
          tabId: "t1",
          label: "docs",
          title: "Docs",
          url: "https://docs.example.com",
        },
      ],
    });
    await run(["tabs"]);

    const output = lastRuntimeLog();
    expect(output).toContain("use: docs");
    expect(output).toContain("tab: t1");
    expect(output).toContain("label:docs");
    expect(output).toContain("id: RAW_TARGET_1");
  });

  it.each(["", "  "])("rejects blank close target %j", async (target) => {
    await expect(run(["close", target])).rejects.toThrow("Tab reference cannot be blank");
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    { action: "select", index: "1.9", json: false },
    { action: "close", index: "abc", json: false },
    { action: "select", index: "0", json: true },
    { action: "close", index: "abc", json: true },
  ])(
    "rejects tab $action $index with json=$json before actions",
    async ({ action, index, json }) => {
      await expect(run([...(json ? ["--json"] : []), "tab", action, index])).rejects.toThrow(
        json ? "index must be a positive integer" : "__exit__:1",
      );
      expect(capture.runtimeErrors).toEqual(json ? [] : ["index must be a positive integer"]);
      expect(runtime.exit).toHaveBeenCalledTimes(json ? 0 : 1);
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it("rejects unsupported profile drivers before creating a profile", async () => {
    await expect(run(["create-profile", "--name", "test", "--driver", "chromium"])).rejects.toThrow(
      "__exit__:1",
    );

    expect(capture.runtimeErrors.at(-1)).toContain("--driver must be openclaw or existing-session");
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    {
      status: "warn",
      summary: "running 2.0.0; bundled 2.2.0 (mismatch)",
      fixHint: "Reload the OpenClaw extension.",
      line: "WARN extension-version: running 2.0.0; bundled 2.2.0 (mismatch); Reload the OpenClaw extension.",
    },
    {
      status: "info",
      summary: "version data unavailable",
      fixHint: undefined,
      line: "INFO extension-version: version data unavailable",
    },
  ])(
    "prints nonfatal $status extension version evidence",
    async ({ status, summary, fixHint, line }) => {
      mockDoctor({
        ok: true,
        checks: [
          { id: "extension-version", label: "Chrome extension version", status, summary, fixHint },
        ],
        status: makeStatus({
          profile: "chrome",
          driver: "extension",
          transport: "extension",
          cdpReady: true,
        }),
      });
      await run(["--browser-profile", "chrome", "doctor"]);
      expect(lastRuntimeLog()).toContain(line);
      if (status === "info") {
        expect(lastRuntimeLog()).not.toContain("WARN extension-version");
      }
      expect(process.exitCode).toBe(0);
      expect(gateway.mock.calls[0]?.[2]).toMatchObject({
        path: "/doctor",
        query: { profile: "chrome" },
      });
    },
  );

  it("prints a readable browser doctor report", async () => {
    mockDoctor(
      {
        checks: [],
        status: makeStatus({
          profile: "openclaw",
          driver: "openclaw",
          transport: "cdp",
          graphics: graphics({
            acceleration: "software",
            renderer: "ANGLE (Google, SwiftShader Device)",
            backend: "(gl=angle,angle=swiftshader)",
          }),
        }),
      },
      [{ suggestedTargetId: "t1" }],
    );

    await run(["doctor"]);

    const output = lastRuntimeLog();
    expect(output).toContain("OK gateway: browser control endpoint reachable");
    expect(output).toContain("OK graphics: software");
    expect(output).toContain("OK tabs: 1 visible, use tab reference t1");
    expectHumanOutput(0);
  });

  const query = { profile: "chrome-live" };
  const passive = ["/doctor", query];
  const deep = ["/doctor", { ...query, deep: "true" }];
  const profiles = ["/profiles", undefined];
  const tabs = ["/tabs", query];
  const snapshot = ["/snapshot", { ...query, format: "aria", limit: "25" }];
  const timedOut = () => Promise.reject(new Error("browser request timed out"));
  const unfinished = {
    name: "browser",
    detail: expect.stringMatching(/^Not attached; The live check did not finish\. Answer/),
  };
  const doctorReport = (
    state: "cold" | "helper" | "attached",
    live?: { status: string; summary?: string; fixHint?: string },
    profile = "chrome-live",
  ) => {
    const status = makeStatus({
      profile,
      running: state !== "cold",
      pageReady: state === "attached",
    }) as BrowserStatus;
    const report = buildBrowserDoctorReport({ status, live: Boolean(live) });
    return live
      ? { ...report, checks: [...report.checks, { id: "live-snapshot", ...live }] }
      : report;
  };

  it.each([false, true])(
    "keeps automatic node selection in doctor hints (deep=%s)",
    async (live) => {
      const before = doctorReport("cold", undefined, "user");
      const failed = doctorReport(
        "attached",
        {
          status: "fail",
          summary: "tab not found",
          fixHint:
            "List the open tabs with openclaw browser --browser-profile user tabs, select one with openclaw browser --browser-profile user focus <tab>, then retry with openclaw browser --browser-profile user doctor --deep.",
        },
        "user",
      );
      gateway.mockImplementation(async (_method, _opts, req) =>
        req.path === "/profiles" ? { profiles: [] } : req.query?.deep ? failed : before,
      );

      await run(live ? ["doctor", "--deep"] : ["doctor"]);

      const output = lastRuntimeLog();
      expect(output).toContain("OK profile: user (chrome-mcp)");
      expect(output).toContain("openclaw browser doctor --deep");
      expect(output).not.toContain("--browser-profile");
      if (live) {
        expect(output).toContain(
          "openclaw browser tabs, select one with openclaw browser focus <tab>",
        );
      }
      expectHumanOutput(1);
    },
  );

  it.each(["cold", "helper"] as const)(
    "reports a %s existing session as not attached without contacting it",
    async (state) => {
      mockDoctor(doctorReport(state));

      await run(["--browser-profile", "chrome-live", "doctor"]);

      expect(lastRuntimeLog()).toContain(
        "FAIL browser: Not attached; This check does not contact the browser. Run openclaw browser --browser-profile chrome-live doctor --deep to test the connection.",
      );
      expect(gateway.mock.calls.map((call) => [call[2].path, call[2].query])).toEqual([
        passive,
        profiles,
      ]);
      expectHumanOutput(1);
    },
  );

  it.each([
    {
      chrome: "open",
      before: doctorReport("cold"),
      live: () => doctorReport("attached", { status: "pass" }),
      running: true,
      requests: [passive, deep],
      failures: [],
    },
    {
      chrome: "closed",
      before: doctorReport("cold"),
      live: () =>
        doctorReport("helper", {
          status: "fail",
          summary: "Could not connect to Chrome",
          fixHint: "Run openclaw browser start.",
        }),
      running: true,
      requests: [passive, deep],
      failures: [
        { name: "browser", detail: expect.stringContaining("chrome://inspect") },
        { name: "live-snapshot", detail: "Could not connect to Chrome" },
      ],
    },
    {
      chrome: "open on a page that browser policy blocks",
      before: doctorReport("cold"),
      live: () =>
        doctorReport("attached", {
          status: "fail",
          summary: "browser navigation blocked by policy",
          fixHint: "Switch the browser to an allowed page.",
        }),
      running: true,
      requests: [passive, deep],
      failures: [
        {
          name: "live-snapshot",
          detail: "browser navigation blocked by policy; Switch the browser to an allowed page.",
        },
      ],
    },
    {
      chrome: "open with its last tab gone",
      before: doctorReport("cold"),
      live: () =>
        doctorReport("attached", {
          status: "fail",
          summary: "tab not found",
          fixHint: "Select an open tab.",
        }),
      running: true,
      requests: [passive, deep],
      failures: [{ name: "live-snapshot", detail: "tab not found; Select an open tab." }],
    },
    {
      chrome: "open behind a Gateway that reports no live check",
      before: doctorReport("cold"),
      live: () => doctorReport("attached"),
      running: true,
      requests: [passive, deep],
      failures: [{ name: "live-snapshot" }],
    },
    {
      chrome: "not answering",
      before: doctorReport("cold"),
      live: timedOut,
      running: false,
      requests: [passive, deep],
      failures: [unfinished, { name: "live-snapshot", detail: "Error: browser request timed out" }],
    },
    {
      chrome: "not answering a second time",
      before: doctorReport("helper"),
      live: timedOut,
      running: true,
      requests: [passive, deep],
      failures: [unfinished, { name: "live-snapshot", detail: "Error: browser request timed out" }],
    },
    {
      chrome: "already attached, as before",
      before: doctorReport("attached"),
      live: timedOut,
      running: true,
      requests: [passive, profiles, tabs, snapshot],
      failures: [],
    },
  ])(
    "deep doctor attaches an existing session at most once with Chrome $chrome",
    async ({ before, live, running, requests, failures }) => {
      gateway.mockImplementation(async (_method, _opts, req) =>
        req.path === "/doctor"
          ? req.query?.deep
            ? live()
            : before
          : { profiles: [], tabs: [], ok: true, format: "aria", nodes: [{}] },
      );

      await run(["--browser-profile", "chrome-live", "--json", "doctor", "--deep"]);

      const result = JSON.parse(capture.runtimeLogs[0] ?? "");
      const ok = failures.length === 0;
      expect(gateway.mock.calls.map((call) => [call[2].path, call[2].query])).toEqual(requests);
      expect(result).toMatchObject({ ok, status: { running } });
      expect(result.checks.filter((check: { ok: boolean }) => !check.ok)).toMatchObject(failures);
      expect(result.checks.at(-1).name).toBe("live-snapshot");
      expect(process.exitCode).toBe(ok ? 0 : 1);
    },
  );

  it("prints one complete JSON browser doctor failure before setting exit status", async () => {
    mockDoctor(
      {
        checks: [],
        status: {
          enabled: false,
          profile: "openclaw",
          transport: "cdp",
          running: false,
        },
      },
      [],
      [],
    );

    await run(["--json", "doctor"]);

    expect(capture.runtimeLogs).toHaveLength(1);
    expect(JSON.parse(capture.runtimeLogs[0] ?? "")).toMatchObject({
      ok: false,
      checks: expect.arrayContaining([
        expect.objectContaining({ name: "gateway", ok: true }),
        expect.objectContaining({ name: "plugin", ok: false }),
        expect.objectContaining({ name: "browser", ok: false }),
      ]),
    });
    expect(capture.runtimeErrors).toEqual([]);
    expect(runtime.writeJson).toHaveBeenCalledTimes(1);
    expect(runtime.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("prints a readable browser doctor failure when gateway auth SecretRefs are unavailable", async () => {
    const error = Object.assign(new Error("gateway.auth.password unavailable"), {
      code: "GATEWAY_SECRET_REF_UNAVAILABLE",
      name: "GatewaySecretRefUnavailableError",
    });
    gateway.mockRejectedValueOnce(error);

    await run(["doctor"]);

    const output = lastRuntimeLog();
    expect(output).toContain(
      "FAIL gateway: Gateway auth SecretRef is unavailable in this command path",
    );
    expect(output).toContain("OPENCLAW_GATEWAY_TOKEN");
    expect(output).not.toContain("GatewaySecretRefUnavailableError");
    expectHumanOutput(1);
  });

  it.each([false, true])("reports profile deletion with deleted=%s", async (deleted) => {
    const result = { ok: true, profile: "proof-retained", deleted };
    gateway.mockResolvedValueOnce(result);

    await run(["delete-profile", "--name", result.profile]);

    expect(gateway).toHaveBeenCalledWith(
      "browser.request",
      expect.anything(),
      expect.objectContaining({ method: "DELETE", path: "/profiles/proof-retained" }),
      expect.objectContaining({ scopes: ["operator.admin"] }),
    );
    expect(lastRuntimeLog()).toBe(
      deleted
        ? '🦞 Deleted profile "proof-retained" (user data removed)'
        : '🦞 Deleted profile "proof-retained" (user data removal not confirmed)',
    );
    expect(capture.runtimeErrors).toEqual([]);
    expectHumanOutput(0);
  });

  it.each(["/doctor", "/profiles"])(
    "does not report an interrupted doctor read at %s as unhealthy",
    async (path) => {
      const scope = new AsyncWorkScope();
      const report = { status: makeStatus(), checks: [] };
      mockDoctor(report);
      if (path === "/profiles") {
        gateway.mockResolvedValueOnce(report);
      }
      gateway.mockImplementationOnce(async () => {
        process.exitCode = 130;
        scope.beginClose(new DOMException("CLI stopping (SIGINT)", "AbortError"));
        return path === "/doctor" ? report : { profiles: [] };
      });

      await scope.run(() => run(["--json", "doctor"]));

      expect(capture.runtimeLogs).toEqual([]);
      expect(capture.runtimeErrors).toEqual([]);
      expect(process.exitCode).toBe(130);
    },
  );

  it.each(["start", "stop"])(
    "keeps the accepted %s status output after interruption",
    async (action) => {
      const scope = new AsyncWorkScope();
      mockResponse("/", makeStatus({ running: action === "start" }));
      gateway.mockImplementationOnce(async () => {
        process.exitCode = 130;
        scope.beginClose(new DOMException("CLI stopping (SIGINT)", "AbortError"));
        return {
          ok: true,
          profile: "chrome-live",
          ...(action === "stop" ? { stopped: true } : {}),
        };
      });

      await scope.run(() => run(["--json", action]));

      expect(capture.runtimeLogs).toHaveLength(1);
      expect(JSON.parse(capture.runtimeLogs[0] ?? "")).toMatchObject({
        profile: "chrome-live",
        running: action === "start",
      });
      expect(capture.runtimeErrors).toEqual([]);
      expect(process.exitCode).toBe(130);
    },
  );
});
