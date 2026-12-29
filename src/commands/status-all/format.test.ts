import { describe, expect, it, vi } from "vitest";
import { baseStatusOverviewSurface, getStatusOverviewRowValue } from "../status.test-support.ts";
import { createMacosAppInstallOwner } from "../test-runtime-config-helpers.js";
import {
  buildStatusOverviewSurfaceRows,
  buildStatusUpdateSurface,
  redactStatusSecrets,
} from "./format.js";

vi.mock("../../infra/container-environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/container-environment.js")>()),
  isContainerEnvironment: () => true,
}));

function row(item: string, overrides: Parameters<typeof getStatusOverviewRowValue>[1]) {
  return expect(getStatusOverviewRowValue(item, overrides));
}

const offlineGateway = {
  gatewayMode: "local" as const,
  gatewayReachable: false,
  gatewayProbe: null,
  gatewaySelf: null,
};

describe("status-all format", () => {
  it("masks complete credential values before terminal cleanup", () => {
    for (const [input, expected] of [
      ["token=synthetic-secret next", "token=*** next"],
      ['password="synthetic horse battery" next', "password=*** next"],
      ['{"token": "synthetic-secret", "safe": true}', '{"token": ***, "safe": true}'],
      ["password=synthetic,secret next", "password=*** next"],
      ["token=Bearer ~synthetic+secret/== next", "token=*** next"],
      ["Authorization: Bearer ~synthetic+secret/== next", "Authorization: Bearer *** next"],
      ['secret="synthetic\nsecret" next', "secret=*** next"],
      ["token=synthetic\u001b[31msecret next", "token=*** next"],
      ["ordinary status message", "ordinary status message"],
    ] as const) {
      expect(redactStatusSecrets(input)).toBe(expected);
    }
  });

  it("formats gateway self summary consistently", () => {
    row("Gateway self", {
      gatewaySelf: { host: "gateway-host", ip: "100.64.0.1", version: "1.2.3", platform: "linux" },
    }).toBe("gateway-host (100.64.0.1) app 1.2.3 linux");
    row("Gateway self", { gatewaySelf: null }).toBe(undefined);
  });

  it.each([
    { connectLatencyMs: null, expected: "reachable (latency unknown)" },
    { connectLatencyMs: 0, expected: "reachable 0ms" },
  ])("distinguishes $expected on a reachable gateway", ({ connectLatencyMs, expected }) => {
    row("Gateway", { gatewayReachable: true, gatewayProbe: { connectLatencyMs } }).toContain(
      expected,
    );
  });

  it("builds local and fallback remote gateway summaries", () => {
    row("Gateway", {
      gatewayMode: "local",
      gatewayConnection: { url: "ws://127.0.0.1:18789" },
      gatewayProbe: { connectLatencyMs: 12 },
      gatewaySelf: { host: "gateway-host" },
    }).toBe("local · ws://127.0.0.1:18789 · reachable 12ms · auth token · gateway-host");
    row("Gateway", {
      ...offlineGateway,
      gatewayMode: "remote",
      remoteUrlMissing: true,
      gatewayConnection: {
        url: "ws://127.0.0.1:18789",
        urlSource: "missing gateway.remote.url (fallback local)",
      },
      gatewayProbeAuth: { token: "tok" },
    }).toBe(
      "remote (remote.url missing) · fallback ws://127.0.0.1:18789 (missing gateway.remote.url (fallback local)) · misconfigured (remote.url missing)",
    );
  });

  it("distinguishes a shared Gateway from the model in an isolated setup", () => {
    const differentGatewayFolders = { cli: "my-setup", gateway: "shared-setup" };
    row("Folders", { differentGatewayFolders }).toContain("shared-setup");
    row("Folders", {}).toBeUndefined();
    row("Gateway check", {}).toBeUndefined();
  });

  it("formats dashboard values consistently", () => {
    row("Dashboard", {
      advertisedControlUiLinks: { httpUrl: "https://openclaw.local", wsUrl: "" },
    }).toBe("https://openclaw.local");
    row("Dashboard", { advertisedControlUiLinks: { httpUrl: "", wsUrl: "" } }).toBe("disabled");
  });

  it("builds shared update surface values", () => {
    expect(
      buildStatusUpdateSurface({
        updateConfigChannel: "stable",
        update: {
          ...baseStatusOverviewSurface.update,
          registry: { latestVersion: "9999.0.0" },
        },
      }),
    ).toMatchObject({
      updateLine: "git main · ↔ origin/main · behind 2 · npm update 9999.0.0",
      updateAvailable: true,
    });
  });

  it("shows the app owner and its update hint without offering a package update", () => {
    expect(
      buildStatusUpdateSurface({
        update: {
          root: "/Applications/OpenClaw.app/Contents/Resources/openclaw",
          installKind: "host",
          packageManager: "unknown",
          installOwner: createMacosAppInstallOwner(),
        },
      }),
    ).toMatchObject({
      updateLine: "Managed by OpenClaw.app. Update OpenClaw.app to update this Gateway.",
      updateAvailable: false,
      gitLabel: null,
    });
  });

  it.each([
    [
      { bind: "loopback", controlUi: { enabled: true, basePath: "/ui" } },
      "http://127.0.0.1:18789/ui/",
    ],
    [{ bind: "loopback", tls: { enabled: true } }, "https://127.0.0.1:18789/"],
    [{ controlUi: { enabled: false } }, "disabled"],
  ] as const)("resolves dashboard %j to %s", (gateway, expected) => {
    row("Dashboard", { cfg: { gateway } }).toBe(expected);
  });

  it("formats available addresses and missing MagicDNS with the backend state", () => {
    row("Tailscale exposure", {}).toBe("serve · box.tail.ts.net · https://box.tail.ts.net");
    row("Tailscale exposure", {
      tailscaleMode: "funnel",
      tailscaleDns: null,
      tailscaleHttpsUrl: null,
      includeBackendStateWhenOn: true,
    }).toBe("funnel · unknown · magicdns unknown");
  });

  it("formats absent and failed service runtimes", () => {
    row("Gateway service", {
      gatewayService: { label: "LaunchAgent", installed: false, loadedText: "not loaded" },
    }).toBe("LaunchAgent not installed");
    row("Gateway service", {
      gatewayService: {
        label: "systemd",
        installed: true,
        loadedText: "not loaded",
        runtime: { status: "failed", pid: 42 },
      },
    }).toBe("systemd not loaded · failed (pid 42)");
  });

  const inspectionFailure = " (inspection failed: permission denied)";
  it.each`
    service                                                                                                              | expected
    ${{ installed: false }}                                                                                              | ${"LaunchAgent unknown" + inspectionFailure}
    ${{ installed: null }}                                                                                               | ${"LaunchAgent unknown" + inspectionFailure}
    ${{ managedByOpenClaw: true, runtimeShort: "running (pid 42)" }}                                                     | ${"LaunchAgent installed · unknown" + inspectionFailure + " · running (pid 42)"}
    ${{ managedByOpenClaw: false, loadedText: "running (externally managed)", runtime: { status: "running", pid: 42 } }} | ${"LaunchAgent running (externally managed)" + inspectionFailure + " · running (pid 42)"}
  `("keeps inspection errors visible: $expected", ({ service, expected }) => {
    row("Gateway service", {
      gatewayService: {
        label: "LaunchAgent",
        installed: true,
        loadedText: "unknown",
        ...service,
        loadState: { status: "unknown", detail: "permission denied" },
      },
    }).toBe(expected);
  });

  it("redacts credential-bearing Gateway URLs from text status", () => {
    const summary = getStatusOverviewRowValue("Gateway", {
      ...offlineGateway,
      gatewayMode: "remote",
      gatewayConnection: {
        url: "wss://user:password@gateway.example/ws?token=secret&key=api-key&X-Amz-Signature=signed",
        urlSource: "cli --url",
      },
      gatewayProbe: { error: "unreachable" },
      gatewaySelf: baseStatusOverviewSurface.gatewaySelf,
    });
    expect(summary).toContain("gateway.example/ws");
    expect(JSON.stringify({ summary })).not.toMatch(/password|secret|api-key|signed/);
  });

  it("reports startup phase without an unreachable error in text", () => {
    const params = {
      ...offlineGateway,
      gatewayProbe: { startupPhase: "plugins", error: null },
    };
    expect(getStatusOverviewRowValue("Gateway", params)).toContain(
      "still starting (phase plugins)",
    );
    expect(getStatusOverviewRowValue("Gateway", params)).not.toContain("unreachable");
  });

  const refusedLocalGateway = {
    ...offlineGateway,
    cfg: { gateway: { mode: "local" as const, bind: "loopback" as const } },
    gatewayConnection: { url: "ws://127.0.0.1:18789", urlSource: "local loopback" },
    gatewayProbe: {
      error: "connect ECONNREFUSED 127.0.0.1:18789",
      startupCommand: "run" as const,
    },
  };

  it("suggests starting the local gateway when the loopback probe is refused", () => {
    row("Gateway", refusedLocalGateway).toContain("Start it with `openclaw gateway run`.");
    row("Gateway", {
      ...refusedLocalGateway,
      gatewayProbe: { startupCommand: "start" as const },
    }).toContain("Start it with `openclaw gateway start`.");
  });

  it("shows service recovery instead of startup on a refused connection", () => {
    const params = {
      ...refusedLocalGateway,
      gatewayProbe: { startupRecovery: "Run the newer openclaw binary" },
    };
    row("Gateway", params).toContain("Run the newer openclaw binary");
    row("Gateway", params).not.toContain("Start it with");
  });

  it("shows the maintenance refusal once alongside the socket error", () => {
    const refusal = "Service openclaw-gateway.service has RefuseManualStart=yes.";
    const params = {
      ...refusedLocalGateway,
      gatewayProbe: { error: "connect ECONNREFUSED 127.0.0.1:18789", startupRecovery: refusal },
      gatewayService: {
        label: "systemd",
        installed: true,
        loadedText: "enabled",
        runtimeShort: `stopped (state inactive, ${refusal})`,
      },
    };
    row("Gateway", params).toContain("connect ECONNREFUSED");
    row("Gateway", params).not.toContain(refusal);
    row("Gateway service", params).toContain(refusal);
    row("Gateway", {
      ...params,
      gatewayService: { ...params.gatewayService, runtimeShort: "stopped" },
    }).toContain(refusal);
  });

  it("uses the verified service bind even when the caller resolves a LAN bind", () => {
    row("Gateway", {
      ...refusedLocalGateway,
      cfg: { gateway: { mode: "local" as const, bind: "lan" as const } },
      gatewayProbe: { startupCommand: "start" as const },
    }).toContain("Start it with `openclaw gateway start`.");
  });

  it("uses the verified service credentials only for the service command", () => {
    const params = {
      ...refusedLocalGateway,
      cfg: { gateway: { ...refusedLocalGateway.cfg.gateway, auth: { mode: "password" as const } } },
    };
    row("Gateway", params).not.toContain("Start it with");
    row("Gateway", { ...params, gatewayProbe: { startupCommand: "start" as const } }).toContain(
      "Start it with `openclaw gateway start`.",
    );
  });

  it("uses the caller version for foreground runs and honors a verified service decision", () => {
    const params = {
      ...refusedLocalGateway,
      cfg: { ...refusedLocalGateway.cfg, meta: { lastTouchedVersion: "2099.1.1" } },
    };
    row("Gateway", params).toContain("Run the newer openclaw binary");
    row("Gateway", params).not.toContain("Start it with");
    row("Gateway", { ...params, gatewayProbe: { startupCommand: "start" as const } }).toContain(
      "Start it with `openclaw gateway start`.",
    );
  });

  it.each([
    {
      name: "invalid local config",
      overrides: { configDiagnostics: { path: "config.json", issues: [] } },
    },
    {
      name: "default container bind",
      overrides: { cfg: { gateway: { mode: "local" as const } } },
    },
    {
      name: "remote target",
      overrides: {
        gatewayConnection: {
          url: "wss://remote.example:18789",
          urlSource: "config gateway.remote.url",
        },
      },
    },
    {
      name: "close without socket code",
      overrides: { gatewayProbe: { error: "close 1006 abnormal closure" } },
    },
    {
      name: "gateway still starting",
      overrides: {
        gatewayProbe: { startupPhase: "plugins", error: null, startupCommand: "run" as const },
      },
    },
    {
      name: "only loopback checked for a foreground LAN bind",
      overrides: {
        cfg: { gateway: { mode: "local" as const, bind: "lan" as const } },
        gatewayProbe: { startupCommand: "run" as const },
      },
    },
    { name: "missing remote url", overrides: { remoteUrlMissing: true } },
    { name: "unset gateway mode", overrides: { cfg: { gateway: {} } } },
  ])("does not suggest a local start for $name", ({ overrides }) => {
    row("Gateway", { ...refusedLocalGateway, ...overrides }).not.toContain("Start it with");
  });

  it("prefers node-only gateway values", () => {
    row("Gateway", {
      ...offlineGateway,
      nodeOnlyGateway: { gatewayValue: "node → remote.example:18789 · no local gateway" },
    }).toBe("node → remote.example:18789 · no local gateway");
  });

  it("builds decorated overview rows with ordered prefix, middle and suffix rows", () => {
    expect(
      buildStatusOverviewSurfaceRows({
        ...baseStatusOverviewSurface,
        tailscaleMode: "off",
        tailscaleHttpsUrl: null,
        prefixRows: [{ Item: "OS", Value: "macOS · node 22" }],
        middleRows: [{ Item: "Security", Value: "Run: openclaw security audit --deep" }],
        suffixRows: [{ Item: "Secrets", Value: "none" }],
        agentsValue: "2 total",
        updateValue: "available · custom update",
        gatewayAuthWarningValue: "warn(warn-text)",
        includeDnsNameWhenOff: true,
        decorateOk: (value) => `ok(${value})`,
        decorateTailscaleOff: (value) => `muted(${value})`,
      }),
    ).toEqual([
      { Item: "OS", Value: "macOS · node 22" },
      { Item: "Dashboard", Value: "http://127.0.0.1:18789/" },
      { Item: "Tailscale exposure", Value: "muted(off · box.tail.ts.net)" },
      { Item: "Channel", Value: "stable (config)" },
      { Item: "Git", Value: "main · tag v1.2.3" },
      { Item: "Update", Value: "available · custom update" },
      {
        Item: "Gateway",
        Value:
          "remote · wss://gateway.example.com (config) · ok(reachable 42ms) · auth token · gateway app 1.2.3",
      },
      { Item: "Gateway auth warning", Value: "warn(warn-text)" },
      { Item: "Security", Value: "Run: openclaw security audit --deep" },
      { Item: "Gateway self", Value: "gateway app 1.2.3" },
      { Item: "Gateway service", Value: "LaunchAgent installed · loaded · running" },
      { Item: "Node service", Value: "node loaded · running (pid 42)" },
      { Item: "Agents", Value: "2 total" },
      { Item: "Secrets", Value: "none" },
    ]);
  });
});
