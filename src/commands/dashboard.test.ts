import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonStatus } from "../cli/daemon-cli/status.gather.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import type { GatewayBindMode } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ExitError } from "../runtime.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { expectNoCalls } from "../test-utils/mock-call-assertions.js";
import { dashboardCommand } from "./dashboard.js";
import { baseConfigSnapshot, createTestRuntime } from "./test-runtime-config-helpers.js";

const readConfigFileSnapshot = vi.hoisted(() => vi.fn());
const resolveGatewayPort = vi.hoisted(() => vi.fn());
const detectBrowserOpenSupport = vi.hoisted(() => vi.fn());
const openUrl = vi.hoisted(() => vi.fn());
const openUrlPrivately = vi.hoisted(() => vi.fn());
const resolveControlUiBrowser = vi.hoisted(() => vi.fn());
vi.mock("../infra/control-ui-browser.js", async (original) => ({
  ...(await original<typeof import("../infra/control-ui-browser.js")>()),
  resolveControlUiBrowser,
}));
const formatControlUiSshHint = vi.hoisted(() => vi.fn());
const copyToClipboard = vi.hoisted(() => vi.fn());
const issueDeviceBootstrapToken = vi.hoisted(() => vi.fn());
const resolveSecretRefValues = vi.hoisted(() => vi.fn());
const gatherStatus = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
const installGateway = vi.hoisted(() => vi.fn());
const startGateway = vi.hoisted(() => vi.fn());
const waitForControlUiDocument = vi.hoisted(() => vi.fn());
const inspectPortUsage = vi.hoisted(() => vi.fn());

// mock-isolation: Prove listener ownership with synthetic process/port evidence.
vi.mock("../infra/ports-inspect.js", () => ({ inspectPortUsage }));

// mock-isolation: Dashboard links use synthetic config and ports, not operator state.
vi.mock("../config/config.js", () => ({
  readConfigFileSnapshot,
  resolveGatewayPort,
}));

vi.mock("./onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-helpers.js")>()),
  detectBrowserOpenSupport,
  openUrl,
  formatControlUiSshHint,
}));

vi.mock("../infra/browser-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/browser-handoff.js")>()),
  openUrlPrivately,
}));

// mock-isolation: Observe clipboard handoff without changing the system clipboard.
vi.mock("../infra/clipboard.js", () => ({ copyToClipboard }));

// mock-isolation: Issue synthetic bootstrap tokens without creating real device authority.
vi.mock("../infra/device-bootstrap.js", () => ({ issueDeviceBootstrapToken }));

vi.mock("../cli/daemon-cli/status.gather.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/status.gather.js")>()),
  gatherDaemonStatus: gatherStatus,
}));
vi.mock("../cli/prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/prompt.js")>()),
  promptYesNo: confirm,
}));
vi.mock("../cli/daemon-cli/install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/install.js")>()),
  runDaemonInstall: installGateway,
}));
vi.mock("../cli/daemon-cli/lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/lifecycle.js")>()),
  runDaemonStart: startGateway,
}));

vi.mock("./control-ui-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control-ui-handoff.js")>()),
  waitForControlUiDocument,
}));

// mock-isolation: Resolve synthetic SecretRefs without invoking credential providers.
vi.mock("../secrets/resolve.js", () => ({ resolveSecretRefValues }));

const runtime = createTestRuntime();

function output() {
  return runtime.log.mock.calls.flat().map(String).join("\n");
}

function expectNoLoggedToken(token: string) {
  expect(output()).not.toContain(token);
  expect(output()).not.toContain("#token=");
  expect(output()).not.toContain("browser-bootstrap");
  expect(runtime.error.mock.calls.flat().map(String).join("\n")).not.toMatch(
    /browser-bootstrap|#(?:bootstrapToken|token)=/,
  );
}

const browserUrl =
  "http://127.0.0.1:18789/#bootstrapToken=browser-bootstrap&bootstrapProfile=owner&gatewayUrl=ws%3A%2F%2F127.0.0.1%3A18789";
const stopped = {
  service: {
    label: "synthetic service",
    loaded: false,
    loadState: { status: "not-loaded" },
    loadedText: "loaded",
    notLoadedText: "not loaded",
  },
  port: { port: 18789, status: "free", listeners: [], hints: [] },
  rpc: { ok: false },
  extraServices: [],
} satisfies DaemonStatus;
const notReady = {
  ...stopped,
  service: {
    ...stopped.service,
    command: { programArguments: ["openclaw", "gateway", "run"] },
    runtime: { status: "stopped" },
  },
  rpc: { ok: false, error: "connect ECONNREFUSED 127.0.0.1:18789" },
} satisfies DaemonStatus;
const ready = { ...notReady, rpc: { ok: true } };

type GatewayOptions = {
  controlUi?: { basePath: string };
  tls?: { enabled: boolean };
  bind?: GatewayBindMode;
  customBindHost?: string;
};

function createSnapshot(token: unknown, options?: GatewayOptions) {
  return { ...baseConfigSnapshot, config: { gateway: { auth: { token }, ...options } } };
}

function mockSnapshot(token: unknown = "abc", options?: GatewayOptions) {
  readConfigFileSnapshot.mockResolvedValue(createSnapshot(token, options));
}

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  inspectPortUsage.mockReset();
  openUrlPrivately.mockReset().mockResolvedValue(true);
  resolveControlUiBrowser.mockReset().mockResolvedValue({ canOpen: true });
  runtime.exit.mockReset();
  issueDeviceBootstrapToken
    .mockReset()
    .mockResolvedValue({ token: "browser-bootstrap", expiresAtMs: 123_456 });
  gatherStatus.mockReset().mockResolvedValue(ready);
  startGateway.mockReset();
  waitForControlUiDocument.mockReset().mockResolvedValue({ ready: true });
  copyToClipboard.mockResolvedValue(true);
  detectBrowserOpenSupport.mockResolvedValue({ ok: true });
  resolveSecretRefValues.mockReset();
  resolveGatewayPort.mockReturnValue(18789);
  mockSnapshot();
  delete process.env.OPENCLAW_GATEWAY_TOKEN;
  delete process.env.CUSTOM_GATEWAY_TOKEN;
});

it.each([
  "super-secret-bearer-token",
  { source: "env", provider: "default", id: "MISSING_GATEWAY_TOKEN" },
])("delivers bootstrap without logging shared credentials: %j", async (token) => {
  mockSnapshot(token);
  resolveSecretRefValues.mockRejectedValue(new Error("missing env var"));

  await dashboardCommand(runtime);

  expect(copyToClipboard).toHaveBeenCalledWith(browserUrl);
  expect(openUrlPrivately).toHaveBeenCalledWith(browserUrl);
  expect(openUrl).not.toHaveBeenCalled();

  expectNoLoggedToken(typeof token === "string" ? token : token.id);
  expect(output()).not.toContain("Token auto-auth unavailable");
  expect(output()).not.toContain("missing env var");
  expect(runtime.log).toHaveBeenCalledWith("Dashboard URL: http://127.0.0.1:18789/");
  expect(runtime.log).toHaveBeenCalledWith("One-time browser pairing URL copied to clipboard.");
});

it.each([false, true])(
  "keeps SSH hints credential-free after failed delivery (TLS=%s)",
  async (tls) => {
    const secretToken = "super-secret-bearer-token";
    if (tls) {
      vi.stubEnv("SSH_CONNECTION", "192.0.2.1 12345 192.0.2.2 22");
    }
    mockSnapshot(
      secretToken,
      tls ? { controlUi: { basePath: "/control" }, tls: { enabled: true } } : undefined,
    );
    copyToClipboard.mockResolvedValue(false);
    openUrlPrivately.mockResolvedValue(false);
    detectBrowserOpenSupport.mockResolvedValue(tls ? { ok: true } : { ok: false, reason: "ssh" });
    formatControlUiSshHint.mockReturnValue("ssh hint");

    await dashboardCommand(runtime);

    expect(formatControlUiSshHint).toHaveBeenCalledWith({
      port: 18789,
      basePath: tls ? "/control" : undefined,
      tlsEnabled: tls,
    });
    expect(runtime.log).toHaveBeenCalledWith("ssh hint");
    expectNoLoggedToken(secretToken);
    expect(openUrl).not.toHaveBeenCalled();
    expect(output()).toContain("One-time pairing URL not delivered.");
    expect(output()).toContain("`browserUrl`");
    expect(output()).not.toContain("key `token`");
  },
);

it("keeps SSH tunnel advice when only the Windows opener was available and it failed", async () => {
  detectBrowserOpenSupport.mockImplementation(async (options) => ({
    ok: options?.localFile === true,
  }));
  openUrlPrivately.mockResolvedValue(false);

  await dashboardCommand(runtime);

  expect(openUrlPrivately).toHaveBeenCalledOnce();
  expect(formatControlUiSshHint).toHaveBeenCalledOnce();
});

it.each([
  { copied: true, linuxOpener: false },
  { copied: false, linuxOpener: false },
  { copied: true, linuxOpener: true },
])(
  "keeps manual recovery after an unconfirmed Windows browser launch (%o)",
  async ({ copied, linuxOpener }) => {
    detectBrowserOpenSupport.mockImplementation(async (options) => ({
      ok: linuxOpener || options?.localFile === true,
    }));
    openUrlPrivately.mockResolvedValue("unconfirmed");
    copyToClipboard.mockResolvedValue(copied);

    await dashboardCommand(runtime);

    expect(formatControlUiSshHint).not.toHaveBeenCalled();
    expect(output()).toContain("Opened the one-time browser pairing URL in your browser.");
    expect(output()).toContain("ssh -N -L 18789:127.0.0.1:18789 <user>@<host>");
    expect(output()).toContain(
      copied
        ? "Then open the copied one-time pairing URL."
        : "Then open a fresh one-time pairing URL.",
    );
    expect(output().includes("dashboard --json --browser-only")).toBe(!copied);
    expect(output()).not.toContain("not delivered");
  },
);

it.each([
  { host: "192.0.2.10", copied: true, tunnel: false },
  { host: "192.0.2.10", copied: false, tunnel: false },
  { host: "127.0.0.2", copied: true, tunnel: false },
  { host: "127.0.0.1", copied: true, tunnel: true },
])(
  "offers a tunnel only when the pairing link goes through it (%o)",
  async ({ host, copied, tunnel }) => {
    mockSnapshot("abc", { tls: { enabled: true }, bind: "custom", customBindHost: host });
    detectBrowserOpenSupport.mockImplementation(async (options) => ({
      ok: options?.localFile === true,
    }));
    openUrlPrivately.mockResolvedValue("unconfirmed");
    copyToClipboard.mockResolvedValue(copied);

    await dashboardCommand(runtime);

    expect(output()).toContain(`Dashboard URL: https://${host}:18789/`);
    expect(output().includes("ssh -N -L 18789:127.0.0.1:18789")).toBe(tunnel);
    expect(
      output().includes(
        `open ${copied ? "the copied" : "a fresh"} one-time pairing URL on a device that can reach the Gateway address.`,
      ),
    ).toBe(!tunnel);
    expect(output().includes("dashboard --json --browser-only")).toBe(!copied);
  },
);

it("reports opener failure without claiming the host has no GUI", async () => {
  mockSnapshot("shhhh");
  openUrlPrivately.mockResolvedValue(false);

  await dashboardCommand(runtime);

  expect(formatControlUiSshHint).not.toHaveBeenCalled();
  expect(runtime.log).toHaveBeenCalledWith(
    "Browser launch failed. Open the one-time pairing URL copied to clipboard.",
  );
});

it.each(["", "synthetic-shared-token"])(
  "guides users to the JSON handoff without clipboard: %j",
  async (token) => {
    mockSnapshot(token);
    copyToClipboard.mockResolvedValue(false);

    await dashboardCommand(runtime, { noOpen: true });

    expect(runtime.log).toHaveBeenCalledWith("Browser launch disabled (--no-open).");
    expect(detectBrowserOpenSupport).not.toHaveBeenCalled();
    expect(openUrlPrivately).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith(
      "One-time pairing URL not delivered. Run `openclaw dashboard --json --browser-only` and open its `browserUrl` within ten minutes.",
    );
  },
);

it.each([
  { copied: false, opened: true, noOpen: false },
  { copied: true, opened: false, noOpen: false },
  { copied: true, opened: true, noOpen: false },
  { copied: false, opened: false, noOpen: false },
  { copied: true, opened: false, noOpen: true },
])("reports only delivered pairing targets: %j", async ({ copied, opened, noOpen }) => {
  vi.stubEnv("DISPLAY", ":99");
  vi.stubEnv("SSH_CONNECTION", "");
  vi.stubEnv("SSH_CLIENT", "");
  vi.stubEnv("SSH_TTY", "");
  vi.stubEnv("REMOTE_CONTAINERS", "");
  vi.stubEnv("CODESPACES", "");
  copyToClipboard.mockResolvedValue(copied);
  openUrlPrivately.mockResolvedValue(opened);

  await dashboardCommand(runtime, { noOpen });

  expect(output().includes("One-time browser pairing URL copied to clipboard.")).toBe(copied);
  expect(output().includes("Opened the one-time browser pairing URL in your browser.")).toBe(
    opened,
  );
  expect(output().includes("One-time pairing URL not delivered.")).toBe(!copied && !opened);
  expect(output()).not.toContain("One-time browser pairing included");
  expect(output()).not.toContain("Open the Dashboard URL above manually.");
  expect(output()).not.toContain("Token auto-auth not delivered");
  if (!copied && !opened) {
    expect(output()).toContain("Browser launch failed.");
    expect(output()).toContain("as a credential; do not share it in logs or support requests.");
  }
  if (noOpen) {
    expect(openUrlPrivately).not.toHaveBeenCalled();
  }
  expectNoLoggedToken("abc");
});

it("recovers from clipboard rejection without claiming delivery", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  copyToClipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));

  await dashboardCommand(runtime, { noOpen: true });

  expect(output()).toContain("Copy to clipboard unavailable.");
  expect(output()).toContain("One-time pairing URL not delivered.");
  expect(output()).toContain("`openclaw --profile work dashboard --json --browser-only`");
  expect(output()).not.toContain("pairing included");
  expectNoLoggedToken("abc");
});

it("emits one JSON readiness failure before an exiting runtime unwinds", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  gatherStatus.mockResolvedValueOnce(notReady);
  const exit = new ExitError(1);
  runtime.exit.mockImplementationOnce(() => {
    throw exit;
  });
  await expect(dashboardCommand(runtime, { json: true })).rejects.toBe(exit);
  expect(runtime.log).toHaveBeenCalledTimes(1);
  expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(runtime.error).toHaveBeenCalledTimes(1);
  expect(runtime.error).toHaveBeenCalledWith(
    expect.stringContaining("`openclaw --profile work dashboard --json --browser-only`"),
  );
});

it("does not copy or open when gateway readiness fails", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  gatherStatus.mockResolvedValueOnce(notReady);

  await dashboardCommand(runtime);

  expect(readConfigFileSnapshot).toHaveBeenCalledTimes(1);
  for (const command of ["status --deep", "start", "run"]) {
    expect(output()).toContain(`\`openclaw --profile work gateway ${command}\``);
  }
  expectHandoffFailure(copyToClipboard, openUrl, issueDeviceBootstrapToken);
});

it("fails closed when a browser pairing link cannot be issued", async () => {
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", "demo");
  issueDeviceBootstrapToken.mockRejectedValue(new Error("state store unavailable"));

  await dashboardCommand(runtime);

  expectHandoffFailure(copyToClipboard, openUrl);
  expect(output()).toContain("`openclaw --container demo dashboard`");
  expect(runtime.error).toHaveBeenCalledWith(
    "Could not create a one-time browser pairing link: state store unavailable",
  );
});

function mockBoundSnapshot(
  params: GatewayOptions = { bind: "custom", customBindHost: "10.0.0.5" },
) {
  mockSnapshot("abc123", params);
}

function mockAliasOwnership(loopbackPid = 4242, commandLine = "openclaw-gateway") {
  inspectPortUsage.mockResolvedValue({
    port: 18789,
    status: "busy",
    listeners: [
      { pid: 4242, commandLine: "openclaw-gateway", address: "10.0.0.5:18789" },
      { pid: loopbackPid, commandLine, address: "127.0.0.1:18789" },
    ],
    hints: [],
  });
}

function expectHandoffFailure(...untouched: unknown[]) {
  expectNoCalls(...untouched);
  expect(runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("Dashboard URL:"));
  expect(runtime.exit).toHaveBeenCalledWith(1);
  expect(output()).not.toContain("pairing URL copied");
  expect(output()).not.toContain("Opened the one-time");
}

describe("verified custom-bind handoff", () => {
  beforeEach(() => {
    mockBoundSnapshot();
    detectBrowserOpenSupport.mockResolvedValue({ ok: false });
  });

  it("maps plain-http custom bind to a verified loopback URL", async () => {
    mockAliasOwnership();

    await dashboardCommand(runtime, { noOpen: true });

    expect(gatherStatus.mock.invocationCallOrder[0]).toBeLessThan(
      inspectPortUsage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(copyToClipboard).toHaveBeenCalledWith(browserUrl);
  });

  it.each(["different process", "inspection failure"])(
    "refuses URL delivery on %s",
    async (cause) => {
      if (cause === "different process") {
        mockAliasOwnership(4343);
      } else {
        inspectPortUsage.mockRejectedValue(new Error("inspection unavailable"));
      }
      await dashboardCommand(runtime, cause === "different process" ? { noOpen: true } : {});
      expectHandoffFailure(copyToClipboard, issueDeviceBootstrapToken, openUrlPrivately);
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining("refusing to copy or open an authenticated URL"),
      );
    },
  );

  it.each(["document unavailable", "invalid config"])(
    "rejects %s before credentials",
    async (cause) => {
      const missingDocument = cause === "document unavailable";
      const reason = "Control UI assets are missing from the configured root.";
      if (missingDocument) {
        mockBoundSnapshot({});
        waitForControlUiDocument.mockResolvedValue({ ready: false, reason, status: 503 });
      } else {
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        readConfigFileSnapshot.mockResolvedValue({ ...baseConfigSnapshot, valid: false });
      }
      await dashboardCommand(runtime);
      const untouched = missingDocument ? [copyToClipboard, openUrlPrivately] : [gatherStatus];
      expectHandoffFailure(issueDeviceBootstrapToken, ...untouched);
      expect(runtime.error).toHaveBeenCalledWith(
        missingDocument
          ? reason
          : expect.stringContaining(
              "`openclaw --profile work doctor --fix` or `openclaw --profile work config validate`",
            ),
      );
    },
  );

  it.each([
    ["--profile default", "openclaw --profile default", ".openclaw"],
    ["--profile work", "openclaw --profile work", ".openclaw-work"],
  ])(
    "keeps the selected profile in dashboard recovery commands (%s) so a pasted command acts on the same profile",
    async (profileFlag, cli, stateDirName) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-dashboard-profile-"));
      try {
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_HOME", home);
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        vi.stubEnv("OPENCLAW_STATE_DIR", "");
        vi.stubEnv("OPENCLAW_CONFIG_PATH", "");
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", "");
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
        const initial = parseCliProfileArgs(["node", "openclaw", ...profileFlag.split(" ")]);
        if (!initial.ok || !initial.profile) {
          throw new Error("expected initial profile selector");
        }
        applyCliProfileEnv({ profile: initial.profile });
        readConfigFileSnapshot.mockResolvedValue({ ...baseConfigSnapshot, valid: false });
        await dashboardCommand(runtime);
        const message = runtime.error.mock.calls.flat().map(String).join("\n");
        expect(message).toContain(`Run \`${cli} doctor --fix\` or \`${cli} config validate\`.`);
        const pasted = message.split("Run ")[1]?.split(" or ")[0]?.replace(/`/gu, "") ?? "";
        const parsed = parseCliProfileArgs([
          "node",
          "openclaw",
          ...pasted.replace(/^openclaw\s+/u, "").split(/\s+/),
        ]);
        if (!parsed.ok || !parsed.profile) {
          throw new Error("expected pasted profile selector");
        }
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw-work"));
        vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, ".openclaw-work", "openclaw.json"));
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
        applyCliProfileEnv({ profile: parsed.profile });
        expect(process.env.OPENCLAW_STATE_DIR).toBe(path.join(home, stateDirName));
        expect(process.env.OPENCLAW_CONFIG_PATH).toBe(
          path.join(home, stateDirName, "openclaw.json"),
        );
      } finally {
        vi.unstubAllEnvs();
        await fs.rm(home, { recursive: true, force: true });
      }
    },
  );

  it("re-probes a changed endpoint after recovery before URL delivery", async () => {
    readConfigFileSnapshot
      .mockResolvedValueOnce(
        createSnapshot("abc123", { bind: "custom", customBindHost: "10.0.0.5" }),
      )
      .mockResolvedValueOnce(
        createSnapshot("abc123", { bind: "custom", customBindHost: "10.0.0.6" }),
      );
    gatherStatus
      .mockResolvedValueOnce(notReady)
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({
        ...notReady,
        port: { ...notReady.port, status: "busy" },
        rpc: { ok: false, error: "failed" },
      });

    await dashboardCommand(runtime, { noOpen: true, yes: true });

    expect(gatherStatus.mock.calls.map(([options]) => options.dashboardTarget.probeUrl)).toEqual([
      "ws://10.0.0.5:18789",
      "ws://10.0.0.5:18789",
      "ws://10.0.0.6:18789",
    ]);
    expect(startGateway).toHaveBeenCalledExactlyOnceWith({ json: false });
    expectHandoffFailure(copyToClipboard, issueDeviceBootstrapToken, inspectPortUsage);
  });
});

it("delivers a newly issued pairing to the selected browser on every recovery run", async () => {
  const openOptions = { browserCommand: ["/usr/bin/firefox"] };
  resolveControlUiBrowser.mockResolvedValue({
    canOpen: true,
    openOptions,
    notice: "Opening Firefox for this session.",
  });
  issueDeviceBootstrapToken
    .mockResolvedValueOnce({ token: "fixture-first", expiresAtMs: 1 })
    .mockResolvedValueOnce({ token: "fixture-fresh", expiresAtMs: 2 });
  await dashboardCommand(runtime);
  await dashboardCommand(runtime);
  expect(openUrlPrivately).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("bootstrapToken=fixture-first"),
    openOptions,
  );
  expect(openUrlPrivately).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining("bootstrapToken=fixture-fresh"),
    openOptions,
  );
  expect(output()).not.toContain("fixture-first");
  expect(output()).not.toContain("fixture-fresh");
});

describe("dashboardCommand --json", () => {
  const fakeToken = ["te", "st"].join("");
  const fakePassword = ["te", "st-password"].join("");
  const gatewayPasswordJsonKey = ["gateway", "Password"].join("");
  const jsonRuntime = { ...runtime, writeJson: vi.fn(), writeStdout: vi.fn() };

  const success = {
    ok: true,
    httpUrl: "http://127.0.0.1:18789/",
    wsUrl: "ws://127.0.0.1:18789",
    port: 18789,
    browserUrl,
    browserBootstrapExpiresAtMs: 123_456,
  };

  function mockGateway(gateway: OpenClawConfig["gateway"]) {
    readConfigFileSnapshot.mockResolvedValue({ valid: true, sourceConfig: { gateway } });
  }

  function expectJson(value: unknown) {
    expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(value, 0);
  }

  function expectJsonFields(value: Record<string, unknown>) {
    expectJson(expect.objectContaining(value));
  }

  function expectFailure(reason: string) {
    expectJson({ ok: false, error: { type: "cli_error", message: reason }, reason });
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expectNoCalls(runtime.log, copyToClipboard, openUrlPrivately);
    expect(runtime.error).toHaveBeenCalledWith(
      `${reason}\nRun \`openclaw gateway status --deep\` for details, then retry \`openclaw dashboard --json --browser-only\`.`,
    );
  }

  beforeEach(() => {
    mockGateway({ bind: "custom", customBindHost: "10.0.0.5", auth: { token: fakeToken } });
    gatherStatus.mockResolvedValue({ ...stopped, rpc: { ok: true } });
    mockAliasOwnership();
  });

  it("prints one compact success object without interactive side effects", async () => {
    await dashboardCommand(jsonRuntime, { json: true, noOpen: true });
    expectJson({
      ...success,
      url: ["http://127.0.0.1:18789/", "#", "token", "=test"].join(""),
      tokenIncluded: true,
    });
    expectNoCalls(runtime.log, runtime.error, copyToClipboard, openUrlPrivately);
    expect(issueDeviceBootstrapToken).toHaveBeenCalledWith({
      profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
    });
  });

  it.each([false, true])(
    "keeps the TLS certificate fingerprint (browserOnly=%s)",
    async (browserOnly) => {
      mockGateway({ bind: "loopback", tls: { enabled: true } });
      waitForControlUiDocument.mockResolvedValue({
        ready: true,
        tlsFingerprint: "ab".repeat(32),
      });

      await dashboardCommand(jsonRuntime, { json: true, browserOnly });

      expect(waitForControlUiDocument.mock.calls[0]?.[0]).toMatchObject({
        url: "https://127.0.0.1:18789/",
        tlsConfig: { enabled: true },
        waitForPending: false,
      });
      expectJsonFields({
        ok: true,
        wsUrl: "wss://127.0.0.1:18789",
        tlsFingerprint: "ab".repeat(32),
      });
    },
  );

  it("adds a plaintext password only for password-authenticated Gateways", async () => {
    mockGateway({ bind: "loopback", auth: { mode: "password", password: fakePassword } });

    await dashboardCommand(jsonRuntime, { json: true });

    expectJsonFields({ [gatewayPasswordJsonKey]: fakePassword });
  });

  it.each(["token", "password"] as const)(
    "omits shared credentials from browser-only JSON in %s mode",
    async (mode) => {
      mockGateway({
        bind: "loopback",
        auth: { mode, token: fakeToken, password: fakePassword },
      });
      const options = { json: true, browserOnly: true };

      await dashboardCommand(jsonRuntime, options);

      expectJson({
        ...success,
        url: "http://127.0.0.1:18789/",
        tokenIncluded: false,
      });
      expectNoCalls(
        runtime.log,
        runtime.error,
        copyToClipboard,
        openUrlPrivately,
        confirm,
        installGateway,
        startGateway,
      );
    },
  );

  it("rejects browser-only output without JSON before resolving credentials or delivering a handoff", async () => {
    await dashboardCommand(jsonRuntime, { browserOnly: true });
    expect(runtime.error).toHaveBeenCalledExactlyOnceWith("--browser-only requires --json.");
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expectNoCalls(
      jsonRuntime.writeJson,
      readConfigFileSnapshot,
      issueDeviceBootstrapToken,
      copyToClipboard,
      openUrlPrivately,
    );
  });

  it.each([false, true])(
    "prints a JSON readiness failure (browserOnly=%s)",
    async (browserOnly) => {
      gatherStatus.mockResolvedValue(stopped);

      await dashboardCommand(jsonRuntime, { json: true, browserOnly });

      expectNoCalls(confirm, installGateway, startGateway);
      expectFailure("Gateway is not running.");
      expect(issueDeviceBootstrapToken).not.toHaveBeenCalled();
    },
  );

  it("fails immediately without issuing a token while assets are preparing", async () => {
    const reason = "Control UI assets are still preparing.";
    waitForControlUiDocument.mockResolvedValue({ ready: false, reason, status: 503 });
    await dashboardCommand(jsonRuntime, { json: true });
    expectFailure(reason);
    expect(issueDeviceBootstrapToken).not.toHaveBeenCalled();
  });

  it("fails closed when the browser bootstrap cannot be issued", async () => {
    issueDeviceBootstrapToken.mockRejectedValue(new Error("state store unavailable"));

    await dashboardCommand(jsonRuntime, { json: true });

    expectFailure("state store unavailable");
  });

  it("keeps the shared error envelope when loopback ownership cannot be verified", async () => {
    mockAliasOwnership(4343, "other-process");

    await dashboardCommand(jsonRuntime, { json: true });

    expectFailure("Dashboard loopback listener could not be verified as the configured Gateway.");
    expectNoCalls(waitForControlUiDocument, issueDeviceBootstrapToken);
  });
});
