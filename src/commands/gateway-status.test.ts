import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayService } from "../daemon/service-types.js";
import type { GatewayProbeResult } from "../gateway/probe.js";
import type { GatewayBonjourBeacon } from "../infra/bonjour-discovery.js";
import type { SshResolvedConfig } from "../infra/ssh-config.js";
import type { inspectGatewayTlsCertificate as InspectGatewayTlsCertificate } from "../infra/tls/gateway.js";
import { redactSensitiveText } from "../logging/redact.js";
import type { RuntimeEnv } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { gatewayStatusCommand } from "./gateway-status.js";
import {
  createUnreachableGatewayProbe,
  createSecretRefGatewayConfig,
} from "./gateway-status/test-support.js";

const mocks = vi.hoisted(() => {
  const sshStop = vi.fn(async () => {});
  const successfulProbe = (url: string): GatewayProbeResult => {
    const local = url.includes("127.0.0.1");
    const host = local ? "local" : "remote";
    const ip = local ? "127.0.0.1" : "100.64.0.2";
    return {
      ok: true,
      url,
      connectLatencyMs: local ? 12 : 34,
      error: null,
      close: null,
      auth: {
        role: "operator",
        scopes: [local ? "operator.read" : "operator.admin"],
        capability: local ? "read_only" : "admin_capable",
      },
      server: { version: "2026.4.24", connId: host },
      health: { ok: true },
      status: {},
      presence: [
        {
          mode: "gateway",
          reason: "self",
          host,
          ip,
          text: `Gateway: ${host} (${ip}) · app test · mode gateway · reason self`,
          ts: Date.now(),
        },
      ],
      configSnapshot: {
        path: local ? "/tmp/cfg.json" : "/tmp/remote.json",
        exists: true,
        valid: true,
        config: { gateway: { mode: local ? "local" : "remote" } },
        issues: [],
        legacyIssues: [],
      },
    };
  };
  return {
    successfulProbe,
    configDiagnostics: vi.fn<() => { path: string; issues: never[] } | null>(() => null),
    readBestEffortConfig: vi.fn<typeof import("../config/config.js").readBestEffortConfig>(
      async () => ({
        gateway: {
          mode: "remote",
          remote: { url: "wss://remote.example:18789", token: "rtok" },
          auth: { token: "ltok" },
        },
      }),
    ),
    resolveGatewayPort: vi.fn((_cfg?: unknown) => 18789),
    discoverGatewayBeacons: vi.fn(async (_opts?: unknown): Promise<GatewayBonjourBeacon[]> => []),
    pickPrimaryTailnetIPv4: vi.fn(() => "100.64.0.10"),
    sshStop,
    resolveSshConfig: vi.fn(async (_opts?: unknown): Promise<SshResolvedConfig | null> => null),
    startSshPortForward: vi.fn(async (_opts?: unknown) => ({
      localPort: 18789,
      pid: 123,
      closed: new Promise<void>(() => {}),
      isActive: () => true,
      stop: sshStop,
    })),
    inspectGatewayTlsCertificate: vi.fn(
      async (): ReturnType<typeof InspectGatewayTlsCertificate> => ({
        ok: true,
        value: { cert: "public-certificate", fingerprintSha256: "sha256:local-fingerprint" },
      }),
    ),
    probeGateway: vi.fn<typeof import("../gateway/probe.js").probeGateway>(async ({ url }) =>
      successfulProbe(url),
    ),
  };
});

const {
  readBestEffortConfig,
  discoverGatewayBeacons,
  pickPrimaryTailnetIPv4,
  sshStop,
  resolveSshConfig,
  startSshPortForward,
  inspectGatewayTlsCertificate,
  probeGateway,
} = mocks;
const defaultConfigReader = expectDefined(
  readBestEffortConfig.getMockImplementation(),
  "default config reader",
);

const { readServiceCommand, readServiceRuntime } = vi.hoisted(() => ({
  readServiceCommand: vi.fn<GatewayService["readCommand"]>(),
  readServiceRuntime: vi.fn<GatewayService["readRuntime"]>(),
}));
vi.mock("../config/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/paths.js")>()),
  isDefaultInstallIdentity: () => true,
}));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({
    readCommand: readServiceCommand,
    readRuntime: readServiceRuntime,
  }),
}));
const { readOwner, readLock } = vi.hoisted(() => ({ readOwner: vi.fn(), readLock: vi.fn() }));
vi.mock("../infra/gateway-lock.js", () => ({ readActiveGatewayLockIdentity: readLock }));
vi.mock("../infra/gateway-owner-lease.js", () => ({
  readGatewayOwnerLease: readOwner,
  readGatewayOwnerLeaseAsync: readOwner,
}));
vi.mock("../config/config.js", () => ({
  readBestEffortConfigSnapshot: async () => ({
    config: await mocks.readBestEffortConfig(),
    configDiagnostics: mocks.configDiagnostics(),
  }),
  resolveGatewayPort: mocks.resolveGatewayPort,
}));

vi.mock("../infra/bonjour-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/bonjour-discovery.js")>()),
  discoverGatewayBeacons: mocks.discoverGatewayBeacons,
}));

vi.mock("../infra/tailnet.js", () => ({
  pickPrimaryTailnetIPv4: mocks.pickPrimaryTailnetIPv4,
}));

vi.mock("../infra/ssh-tunnel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/ssh-tunnel.js")>()),
  startSshPortForward: mocks.startSshPortForward,
}));

vi.mock("../infra/ssh-config.js", () => ({
  resolveSshConfig: mocks.resolveSshConfig,
}));

vi.mock("../infra/tls/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/tls/gateway.js")>()),
  inspectGatewayTlsCertificate: mocks.inspectGatewayTlsCertificate,
}));

vi.mock("../gateway/probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/probe.js")>()),
  probeGateway: mocks.probeGateway,
}));

function createRuntimeCapture() {
  const runtimeLogs: string[] = [];
  const runtimeErrors: string[] = [];
  const runtime: RuntimeEnv = {
    log: (msg) => runtimeLogs.push(String(msg)),
    error: (msg) => runtimeErrors.push(String(msg)),
    exit: (code: number) => {
      throw new Error(`__exit__:${code}`);
    },
  };
  return { runtime, runtimeLogs, runtimeErrors };
}

type ProbeGatewayCall = Parameters<typeof import("../gateway/probe.js").probeGateway>[0];

function readProbeCalls(): ProbeGatewayCall[] {
  return probeGateway.mock.calls.map(([call]) => call);
}

function requireProbeCall(url: string): ProbeGatewayCall {
  return expectDefined(
    readProbeCalls().find((candidate) => candidate.url === url),
    `Expected gateway probe call for ${url}`,
  );
}

function requireSshForwardCall(index = 0): Record<string, unknown> {
  const [call] = startSshPortForward.mock.calls[index] ?? [];
  if (!call || typeof call !== "object") {
    throw new Error(`Expected SSH forward call ${index}`);
  }
  return call as Record<string, unknown>;
}

function makeRemoteGatewayConfig(url: string, token = "rtok", localToken = "ltok"): OpenClawConfig {
  return {
    gateway: {
      mode: "remote",
      remote: { url, token },
      auth: { token: localToken },
    },
  };
}

function mockLocalTokenEnvRefConfig(envTokenId = "MISSING_GATEWAY_TOKEN") {
  readBestEffortConfig.mockResolvedValueOnce({
    secrets: {
      providers: {
        default: { source: "env" },
      },
    },
    gateway: {
      mode: "local",
      auth: {
        mode: "token",
        token: { source: "env", provider: "default", id: envTokenId },
      },
    },
  } as never);
}

const localGatewayConfig = (token = "ltok", tls = false): OpenClawConfig => ({
  gateway: {
    mode: "local",
    bind: "loopback",
    auth: { mode: "token", token },
    ...(tls ? { tls: { enabled: true } } : {}),
  },
});

const gatewaySelf = {
  text: "Gateway fixture",
  host: "gateway-host",
  ip: "192.0.2.10",
  version: "2026.5.22",
  platform: "linux",
};
const gatewayProcessSelf = { ...gatewaySelf, instanceId: "gateway-instance-1" };

describe("gateway-status command", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let capture: ReturnType<typeof createRuntimeCapture>;
  const run = (opts: Parameters<typeof gatewayStatusCommand>[0] = {}) =>
    gatewayStatusCommand({ timeout: "1000", json: true, ...opts }, capture.runtime);
  const output = (): unknown => JSON.parse(capture.runtimeLogs.join("\n"));
  beforeEach(() => {
    capture = createRuntimeCapture();
    vi.clearAllMocks();
    readServiceCommand.mockReset().mockResolvedValue(null);
    readServiceRuntime.mockReset().mockResolvedValue({ status: "stopped", missingUnit: true });
    readBestEffortConfig.mockReset().mockImplementation(defaultConfigReader);
    probeGateway.mockReset().mockImplementation(async ({ url }) => mocks.successfulProbe(url));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([1000, 2 ** 31 + 5000])("keeps probes active for the %s ms budget", async (timeoutMs) => {
    vi.useFakeTimers();
    readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
    discoverGatewayBeacons.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<GatewayBonjourBeacon[]>();
      setTimeout(() => resolve([]), 1000);
      return promise;
    });
    probeGateway.mockImplementation(async (opts) => {
      if (opts.url.includes("127.0.0.1")) {
        return mocks.successfulProbe(opts.url);
      }
      const { promise, resolve } = Promise.withResolvers<GatewayProbeResult>();
      opts.signal?.addEventListener("abort", () =>
        resolve(createUnreachableGatewayProbe(opts.url, "aborted")),
      );
      return await promise;
    });
    const command = run({
      url: "wss://slow.example:18789",
      token: "explicit-token",
      timeout: String(timeoutMs),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(readProbeCalls().map((call) => call.url)).toEqual([
      "wss://slow.example:18789",
      "ws://127.0.0.1:18789",
    ]);
    await vi.advanceTimersByTimeAsync(timeoutMs - 501);
    expect(requireProbeCall("wss://slow.example:18789").signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await command;
    expect(output()).toMatchObject({
      ok: true,
      durationMs: timeoutMs,
      primaryTargetId: "localLoopback",
      targets: [
        { id: "explicit", connect: { ok: false, error: "timeout" } },
        { id: "localLoopback", connect: { ok: true } },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prints human output by default", async () => {
    await gatewayStatusCommand({ timeout: "1000" }, capture.runtime);

    expect(capture.runtimeErrors).toHaveLength(0);
    expect(capture.runtimeLogs.join("\n")).toContain("Gateway Status");
  });

  it.each([
    [
      "same process via SSH",
      true,
      gatewayProcessSelf,
      { ...gatewayProcessSelf, host: "GATEWAY-HOST" },
      false,
    ],
    ["same process on different ports", false, gatewayProcessSelf, gatewayProcessSelf, false],
    ["same host without process identity", false, gatewaySelf, gatewaySelf, true],
    [
      "distinct processes",
      true,
      gatewayProcessSelf,
      { ...gatewayProcessSelf, host: "other-host", instanceId: "other-instance" },
      true,
    ],
    ["unknown identity", true, null, null, true],
  ] as const)(
    "detects multiple gateways: %s",
    async (_name, useSsh, localSelf, remoteSelf, warn) => {
      const ssh = useSsh ? "user@gateway-host" : null;
      const primaryTargetId = useSsh ? "sshTunnel" : "explicit";
      readBestEffortConfig.mockResolvedValueOnce(
        ssh ? makeRemoteGatewayConfig("ws://gateway-host:18789") : localGatewayConfig(),
      );
      probeGateway.mockImplementation(async ({ url }) => {
        const self = url.includes("127.0.0.1") ? localSelf : remoteSelf;
        return {
          ...mocks.successfulProbe(url),
          presence: self ? [{ ...self, ts: 0, mode: "gateway", reason: "self" }] : null,
        };
      });

      await run(ssh ? { ssh } : { url: "ws://gateway-host:28789", token: "explicit-token" });

      expect(output()).toMatchObject({
        ok: true,
        primaryTargetId,
        warnings: warn
          ? [
              {
                code: "multiple_gateways",
                message:
                  "Unconventional setup: multiple reachable gateway identities detected. Usually one gateway per network is recommended unless you intentionally run isolated profiles, like a rescue bot (see docs: /gateway#multiple-gateways-same-host).",
                targetIds: [primaryTargetId, useSsh ? "configRemote" : "localLoopback"],
              },
            ]
          : [],
      });
    },
  );

  it.each([undefined, "token", "password"] as const)(
    "requires explicit URL credentials and honors %s without ambient credentials",
    async (credential) => {
      readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig("configured-local-token"));
      await withEnvAsync(
        {
          OPENCLAW_GATEWAY_TOKEN: "ambient-token",
          OPENCLAW_GATEWAY_PASSWORD: "ambient-password",
        },
        async () => {
          const url = "wss://attacker.example:18789";
          if (!credential) {
            await expect(run({ url })).rejects.toMatchObject({
              name: "GatewayExplicitAuthRequiredError",
              message: expect.stringContaining(
                "gateway url override requires explicit credentials",
              ),
            });
            for (const effect of [
              readBestEffortConfig,
              discoverGatewayBeacons,
              startSshPortForward,
              probeGateway,
            ]) {
              expect(effect).not.toHaveBeenCalled();
            }
            return;
          }
          const value = "explicit-remote-credential";
          await run({ url, [credential]: value });
          expect(requireProbeCall(url).auth).toEqual({
            token: undefined,
            password: undefined,
            [credential]: value,
          });
        },
      );
    },
  );

  it("preserves the explicit URL credential hint through redaction", async () => {
    const error = await run({ url: "wss://example.test:18789" }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(redactSensitiveText(String(error), { mode: "tools" })).toContain(
      "Fix: with --url, also pass --token or --password.",
    );
  });

  it("keeps status output working when tailnet discovery throws", async () => {
    pickPrimaryTailnetIPv4.mockImplementationOnce(() => {
      throw new Error("uv_interface_addresses failed");
    });

    await run();

    expect(capture.runtimeErrors).toHaveLength(0);
    expect(output()).toMatchObject({
      network: { tailnetIPv4: null, localTailnetUrl: null },
    });
  });

  it.each([
    [
      "openclaw --profile rescue gateway status --deep --require-rpc --port 18997",
      "rescue",
      undefined,
      "18997",
    ],
    [
      "openclaw --profile default gateway status --deep --require-rpc --port 18997",
      "default",
      undefined,
      "18997",
    ],
    ["openclaw --profile dev gateway status --deep --require-rpc", "dev", undefined, undefined],
    ["openclaw --container demo gateway status --deep --require-rpc", undefined, "demo", undefined],
  ])("suggests `%s` when no gateway answers", async (command, profile, container, port) => {
    await withEnvAsync(
      { OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: container },
      async () => {
        readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
        probeGateway.mockImplementation(async ({ url }) =>
          createUnreachableGatewayProbe(url, "connection refused"),
        );
        await expect(run({ port })).rejects.toThrow("__exit__:1");
      },
    );
    expect(output()).toMatchObject({
      warnings: [
        { code: "no_gateway_reachable", message: expect.stringContaining(`Run \`${command}\``) },
      ],
    });
  });

  it("reports unreachable gateways and unresolved SecretRef diagnostics when probing fails", async () => {
    await withEnvAsync(
      {
        MISSING_GATEWAY_TOKEN: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_CONTAINER_HINT: undefined,
      },
      async () => {
        mockLocalTokenEnvRefConfig();
        probeGateway.mockImplementation(async (opts: { url: string }) => {
          const { url } = opts;
          return createUnreachableGatewayProbe(url, "connection refused");
        });
        await expect(run()).rejects.toThrow("__exit__:1");
      },
    );

    expect(capture.runtimeErrors).toHaveLength(0);
    expect(output()).toMatchObject({ ok: false, primaryTargetId: null });
    expect(output()).toMatchObject({
      warnings: expect.arrayContaining([
        {
          code: "auth_secretref_unresolved",
          message:
            "gateway.auth.token SecretRef is unresolved (env:default:MISSING_GATEWAY_TOKEN).",
          targetIds: ["localLoopback"],
        },
        {
          code: "no_gateway_reachable",
          message:
            "No gateway answered any check and Bonjour discovery returned no local gateways. Run `openclaw gateway status --deep --require-rpc` to inspect service state, config paths, listener owners, and logs; include `ss -ltnp` or `lsof -nP -iTCP:<port> -sTCP:LISTEN` for the configured port when filing a report.",
          targetIds: ["localLoopback"],
        },
      ]),
    });
  });

  it.each([
    ...(
      [
        ["missing password", { auth: { mode: "password" } }],
        ["blank token", { auth: { mode: "token", token: " " } }],
        ["ambiguous auth mode", { auth: { token: "local-token", password: "local-password" } }],
        ["funnel without password auth", { tailscale: { mode: "funnel" } }],
        [
          "unresolved token",
          {
            auth: {
              mode: "token",
              token: { source: "env", provider: "default", id: "MISSING_GATEWAY_TOKEN" },
            },
          },
        ],
        [
          "unresolved password without an explicit mode",
          {
            auth: {
              password: { source: "env", provider: "default", id: "MISSING_GATEWAY_PASSWORD" },
            },
          },
        ],
      ] as const
    ).map(([name, gateway]) => ({
      name,
      config: { gateway: { ...localGatewayConfig().gateway, ...gateway } },
      opts: {},
      expected: null,
    })),
    {
      name: "automatic token generation",
      config: {
        gateway: {
          mode: "local" as const,
          bind: "loopback" as const,
          auth: { mode: "token" as const },
        },
      },
      opts: {},
      expected: "gateway run",
    },
    {
      name: "Fly with Tailscale Serve",
      config: {
        gateway: {
          mode: "local" as const,
          tailscale: { mode: "serve" as const },
          auth: { mode: "token" as const, token: "fixture-token" },
        },
      },
      opts: {},
      expected: "gateway run",
    },
    {
      name: "newer config",
      config: { ...localGatewayConfig(), meta: { lastTouchedVersion: "2099.1.1" } },
      opts: {},
      expected: null,
    },
    { name: "live owner", config: localGatewayConfig(), opts: {}, expected: null },
    { name: "unverified lock", config: localGatewayConfig(), opts: {}, expected: null },
    { name: "active lock", config: localGatewayConfig(), opts: {}, expected: null },
    { name: "invalid config", config: localGatewayConfig(), opts: {}, expected: null },
    { name: "local", config: localGatewayConfig(), opts: {}, expected: "gateway run" },
    {
      name: "local port",
      config: localGatewayConfig(),
      opts: { port: "19080" },
      expected: "gateway run --port 19080",
    },
    {
      name: "explicit URL",
      config: localGatewayConfig(),
      opts: { url: "ws://gateway-host:28789", token: "explicit-token" },
      expected: null,
    },
    {
      name: "remote mode",
      config: makeRemoteGatewayConfig("wss://remote.example:18789"),
      opts: { port: "19080" },
      expected: null,
    },
    { name: "unset mode", config: {}, opts: { port: "19080" }, expected: null },
  ])("scopes startup guidance after refusal: $name", async ({ name, config, opts, expected }) => {
    if (name === "live owner") {
      readOwner.mockReturnValueOnce({ state: "live", mode: "foreground" });
    }
    if (name === "unverified lock") {
      readLock.mockImplementationOnce(async ({ requireInspection }) => {
        if (requireInspection) {
          throw new Error("Gateway lock owner identity could not be verified");
        }
      });
    }
    if (name === "active lock") {
      readLock.mockResolvedValueOnce({ pid: 123, port: 19483 });
    }
    if (name === "invalid config") {
      mocks.configDiagnostics.mockReturnValueOnce({ path: "config.json", issues: [] });
    }
    readBestEffortConfig.mockResolvedValueOnce(config);
    probeGateway.mockImplementation(async ({ url }) => ({
      ...createUnreachableGatewayProbe(url, "connection refused"),
      connectSocketCode: "ECONNREFUSED",
    }));
    await withEnvAsync(
      {
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        MISSING_GATEWAY_TOKEN: undefined,
        MISSING_GATEWAY_PASSWORD: undefined,
        FLY_MACHINE_ID: name === "Fly with Tailscale Serve" ? "instance" : undefined,
        FLY_APP_NAME: name === "Fly with Tailscale Serve" ? "app" : undefined,
        OPENCLAW_GATEWAY_URL: "port" in opts ? "ws://remote.example:18789" : undefined,
      },
      async () => {
        await expect(run({ ...opts, json: false })).rejects.toThrow("__exit__:1");
      },
    );
    const text = capture.runtimeLogs.join("\n");
    if (name === "newer config") {
      expect(text).toContain("Run the newer openclaw binary");
      expect(text).not.toContain("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS");
    }
    if (expected) {
      expect(text).toContain(expected + "`.");
    } else {
      expect(text).not.toContain("Start it with");
    }
  });

  it.each([
    ["default", undefined, "--profile default"],
    ["rescue", undefined, "--profile rescue"],
    [undefined, "demo", "--container demo"],
  ] as const)(
    "preserves selected profile %s or container %s and port on startup",
    async (profile, container, selected) => {
      await withEnvAsync(
        { OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: container },
        async () => {
          readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
          probeGateway.mockImplementation(async ({ url }) => ({
            ...createUnreachableGatewayProbe(url, "connection refused"),
            connectSocketCode: "ECONNREFUSED",
          }));
          await expect(run({ json: false, port: "18997" })).rejects.toThrow("__exit__:1");
          expect(capture.runtimeLogs.join("\n")).toContain(
            "Start it with `openclaw " + selected + " gateway run --port 18997`.",
          );
        },
      );
    },
  );

  async function runRefusedLocalProbe(
    cfg: OpenClawConfig,
    options: Parameters<typeof run>[0] = {},
  ) {
    readBestEffortConfig.mockResolvedValueOnce(cfg);
    probeGateway.mockImplementation(async ({ url }) => ({
      ...createUnreachableGatewayProbe(url, "connect ECONNREFUSED"),
      connectSocketCode: "ECONNREFUSED",
    }));
    await expect(run({ json: false, timeout: "15000", ...options })).rejects.toThrow("__exit__:1");
    return capture.runtimeLogs.join("\n");
  }

  it("does not inspect service startup or change the probe JSON on refusal", async () => {
    const text = await runRefusedLocalProbe(localGatewayConfig(), { json: true });
    expect(readOwner).not.toHaveBeenCalled();
    expect(readServiceRuntime).not.toHaveBeenCalled();
    expect(text).not.toContain("startupAdvice");
    expect(JSON.parse(text)).toMatchObject({ ok: false });
  });

  it.runIf(process.platform === "linux").each([
    { port: "18789", different: "none", blocked: true },
    { port: "18900", different: "port", blocked: false },
    { port: "18789", different: "state", blocked: false },
    { port: "18789", different: "config", blocked: false },
  ])("honors maintenance only on the selected service %j", async ({ port, different, blocked }) => {
    const state = tempDirs.make("gateway-probe-state-");
    const env = {
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
    };
    readServiceCommand.mockResolvedValue({
      programArguments: ["gateway", "--port", port],
      environment: {
        OPENCLAW_STATE_DIR: different === "state" ? tempDirs.make("different-state-") : state,
        OPENCLAW_CONFIG_PATH:
          different === "config" ? path.join(state, "other.json") : env.OPENCLAW_CONFIG_PATH,
      },
    });
    readServiceRuntime.mockResolvedValue({
      status: "stopped",
      systemd: {
        startRefusal: { reason: "refuse-manual-start", message: "RefuseManualStart=yes" },
      },
    });
    const text = await withEnvAsync(env, () => runRefusedLocalProbe(localGatewayConfig()));
    expect(text).toContain("ECONNREFUSED");
    expect(text.includes("RefuseManualStart=yes")).toBe(blocked);
    expect(text.includes("Start it with `openclaw gateway run`.")).toBe(!blocked);
  });

  it.each([
    { autoGenerate: false, existing: "none", start: false },
    { autoGenerate: true, existing: "none", start: true },
    { autoGenerate: true, existing: "key", start: false },
    { autoGenerate: true, existing: "both", start: false },
  ])(
    "keeps certificate diagnostics and only suggests a viable TLS launch %j",
    async ({ autoGenerate, existing, start }) => {
      const dir = tempDirs.make("gateway-probe-tls-");
      const certPath = path.join(dir, "test.pem");
      const keyPath = path.join(dir, "test-key.pem");
      if (existing !== "none") {
        await fs.writeFile(keyPath, "placeholder");
      }
      if (existing === "both") {
        await fs.writeFile(certPath, "invalid certificate");
      }
      const before = await fs.readdir(dir);
      inspectGatewayTlsCertificate.mockResolvedValueOnce({
        ok: false,
        error: "gateway tls: failed to load cert",
      });
      const text = await runRefusedLocalProbe({
        gateway: {
          ...localGatewayConfig().gateway,
          tls: { enabled: true, autoGenerate, certPath, keyPath },
        },
      });
      expect(text).toContain("failed to load cert");
      expect(text.includes("Start it with `openclaw gateway run`.")).toBe(start);
      expect(inspectGatewayTlsCertificate).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(dir)).toEqual(before);
    },
  );

  it("cancels lease inspection if the remaining probe budget expires", async () => {
    vi.useFakeTimers();
    const lease = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<AbortSignal>();
    readOwner.mockImplementationOnce(({ signal }) => {
      started.resolve(signal);
      return lease.promise;
    });
    readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
    probeGateway.mockImplementationOnce(async ({ url }) => {
      vi.advanceTimersByTime(70);
      return {
        ...createUnreachableGatewayProbe(url, "connection refused"),
        connectSocketCode: "ECONNREFUSED",
      };
    });
    const done = expect(run({ json: false, timeout: "100" })).rejects.toThrow("__exit__:1");
    try {
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(30);
      expect(signal?.aborted).toBe(true);
      await done;
      expect(readLock).not.toHaveBeenCalled();
      expect(capture.runtimeLogs.join("\n")).not.toContain("Start it with");
      expect(capture.runtimeLogs.join("\n")).toContain("connection refused");
    } finally {
      lease.resolve(undefined);
      await done;
    }
  });

  it.each([70, 100])(
    "gives lock inspection only the remaining probe time after %d ms",
    async (elapsed) => {
      vi.useFakeTimers();
      readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
      probeGateway.mockImplementation(async ({ url }) => {
        vi.advanceTimersByTime(elapsed);
        return {
          ...createUnreachableGatewayProbe(url, "connection refused"),
          connectSocketCode: "ECONNREFUSED",
        };
      });
      readLock.mockImplementation(async () => {
        vi.advanceTimersByTime(31);
      });
      try {
        await expect(run({ json: false, timeout: "100" })).rejects.toThrow("__exit__:1");
        if (elapsed === 100) {
          expect(readLock).not.toHaveBeenCalled();
        } else {
          expect(readLock).toHaveBeenCalledWith(
            expect.objectContaining({
              timeoutMs: 30,
              signal: expect.any(AbortSignal),
            }),
          );
          expect(readLock.mock.calls[0]?.[0].signal.aborted).toBe(true);
        }
        expect(capture.runtimeLogs.join("\n")).not.toContain("Start it with");
      } finally {
        readLock.mockReset();
      }
    },
  );

  it("does not replace an unresolved local token SecretRef with OPENCLAW_GATEWAY_TOKEN", async () => {
    await withEnvAsync(
      {
        OPENCLAW_GATEWAY_TOKEN: "env-token",
        MISSING_GATEWAY_TOKEN: undefined,
      },
      async () => {
        mockLocalTokenEnvRefConfig();

        await run();
      },
    );

    expect(capture.runtimeErrors).toHaveLength(0);
    const localProbeCall = requireProbeCall("ws://127.0.0.1:18789");
    expect(localProbeCall.auth?.token).toBeUndefined();
  });

  it("emits stable SecretRef auth configuration booleans in --json output", async () => {
    probeGateway.mockImplementation(async (opts: { url: string }) => ({
      ...mocks.successfulProbe(opts.url),
      server: undefined,
      connectLatencyMs: 20,
      auth: {
        role: "operator",
        scopes: ["operator.read"],
        capability: "read_only",
      },
      presence: mocks.successfulProbe("wss://remote.example:18789").presence,
      configSnapshot: {
        path: "/tmp/secretref-config.json",
        exists: true,
        valid: true,
        config: {
          ...createSecretRefGatewayConfig({ gatewayMode: "remote" }),
          discovery: {
            wideArea: { domain: "openclaw.internal" },
          },
        },
        issues: [],
        legacyIssues: [],
      },
    }));

    await run();

    expect(capture.runtimeErrors).toHaveLength(0);
    const parsed = output() as {
      targets?: Array<Record<string, unknown>>;
    };
    const configRemoteTarget = parsed.targets?.find((target) => target.kind === "configRemote");
    expect(configRemoteTarget?.config).toEqual({
      discovery: { wideAreaEnabled: true },
      exists: true,
      gateway: {
        authMode: "token",
        authPasswordConfigured: true,
        authTokenConfigured: true,
        bind: null,
        controlUiBasePath: null,
        controlUiEnabled: null,
        mode: "remote",
        port: null,
        remotePasswordConfigured: true,
        remoteTokenConfigured: true,
        remoteUrl: "wss://remote.example:18789",
        tailscaleMode: null,
      },
      issues: [],
      legacyIssues: [],
      path: "/tmp/secretref-config.json",
      valid: true,
    });
  });

  it("supports SSH tunnel targets", async () => {
    await run({ ssh: "me@studio" });

    const tunnelCall = readProbeCalls().find((call) => call.sshTunnel);
    expect(tunnelCall?.auth?.token).toBe("rtok");
    const tunnelSignal = requireSshForwardCall().signal;
    expect(tunnelSignal).toBeInstanceOf(AbortSignal);
    expect(tunnelCall?.signal).toBe(tunnelSignal);
    expect(sshStop).toHaveBeenCalledTimes(1);

    expect(output()).toMatchObject({
      targets: expect.arrayContaining([
        expect.objectContaining({
          kind: "sshTunnel",
          tunnel: {
            kind: "ssh",
            target: "me@studio",
            localPort: 18789,
            remotePort: 18789,
            pid: 123,
          },
        }),
      ]),
    });
  });

  it.each(["configured", "discovered"])(
    "probes a %s SSH tunnel before optional local ownership checks on the same port",
    async (source) => {
      vi.useFakeTimers();
      const local = localGatewayConfig();
      const auto = source === "discovered";
      readBestEffortConfig.mockResolvedValueOnce({
        gateway: {
          ...local.gateway,
          ...(auto ? {} : { remote: { sshTarget: "operator@studio" } }),
        },
      });
      if (auto) {
        discoverGatewayBeacons.mockResolvedValueOnce([
          { host: "studio", port: 18789, instanceName: "Gateway" },
        ]);
      }
      readOwner.mockImplementation(() => {
        vi.advanceTimersByTime(100);
      });
      probeGateway.mockImplementation(async ({ url, sshTunnel }) =>
        sshTunnel
          ? mocks.successfulProbe(url)
          : {
              ...createUnreachableGatewayProbe(url, "connection refused"),
              connectSocketCode: "ECONNREFUSED",
            },
      );
      try {
        await run({ json: false, timeout: "100", sshAuto: auto });
        expect(startSshPortForward).toHaveBeenCalledOnce();
        expect(readProbeCalls().some((call) => call.sshTunnel)).toBe(true);
        expect(sshStop).toHaveBeenCalledOnce();
        expect(readOwner).not.toHaveBeenCalled();
        const text = capture.runtimeLogs.join("\n");
        expect(text).toContain("Reachable: yes");
        expect(text).toContain("Remote over SSH");
        expect(text).not.toContain("Start it with");
      } finally {
        readOwner.mockReset();
      }
    },
  );

  it("finishes same-port loopback checks before binding the SSH tunnel", async () => {
    readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
    const directStarted = Promise.withResolvers<void>();
    const finishDirect = Promise.withResolvers<void>();
    const completed: string[] = [];
    probeGateway.mockImplementation(async ({ url, sshTunnel }) => {
      if (!sshTunnel) {
        directStarted.resolve();
        await finishDirect.promise;
        completed.push(url);
      }
      return mocks.successfulProbe(url);
    });
    const command = run({
      ssh: "me@studio",
      url: "ws://localhost:18789",
      token: "explicit-token",
    });
    await directStarted.promise;
    await vi.dynamicImportSettled();
    const startedBeforeChecksFinished = startSshPortForward.mock.calls.length;
    finishDirect.resolve();
    await command;

    expect(startedBeforeChecksFinished).toBe(0);
    expect(completed).toEqual(["ws://localhost:18789", "ws://127.0.0.1:18789"]);
    expect(startSshPortForward).toHaveBeenCalledOnce();
    expect(sshStop).toHaveBeenCalledOnce();
  });

  it("uses local TLS target strategy and fingerprint for local loopback probes", async () => {
    readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig("ltok", true) as never);

    await run({ timeout: "15000", json: true });

    const localProbeCall = requireProbeCall("wss://127.0.0.1:18789");
    expect(localProbeCall.originScopedDeviceAuth).toBeUndefined();
    expect(localProbeCall.tlsFingerprint).toBe("sha256:local-fingerprint");
    expect(localProbeCall.timeoutMs).toBeGreaterThan(0);
    expect(localProbeCall.timeoutMs).toBeLessThanOrEqual(15_000);
    expect(output()).toMatchObject({ network: { localLoopbackUrl: "wss://127.0.0.1:18789" } });
  });

  it("warns when local TLS is enabled but the certificate fingerprint cannot be loaded", async () => {
    inspectGatewayTlsCertificate.mockResolvedValueOnce({
      ok: false,
      error: "gateway tls: failed to load cert (missing certificate)",
    });
    readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig("ltok", true) as never);

    await run({ timeout: "15000", json: true });

    const localProbeCall = requireProbeCall("wss://127.0.0.1:18789");
    expect(localProbeCall.tlsFingerprint).toBeUndefined();

    expect(output()).toMatchObject({
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: "local_tls_runtime_unavailable",
          targetIds: ["localLoopback"],
          message: expect.stringContaining("gateway tls: failed to load cert"),
        }),
      ]),
    });
  });

  it("lets --port select the local probe despite gateway env and configured remote targets", async () => {
    readBestEffortConfig.mockResolvedValueOnce({
      gateway: {
        mode: "remote",
        port: 18789,
        remote: { url: "wss://remote.example:18789", token: "rtok" },
        auth: { mode: "token", token: "ltok" },
      },
    } as never);

    await withEnvAsync(
      {
        OPENCLAW_GATEWAY_PORT: "19001",
        OPENCLAW_GATEWAY_URL: "wss://env-gateway.example/ws",
      },
      async () => {
        await run({ timeout: "15000", json: true, port: "19080" });
      },
    );

    expect(capture.runtimeErrors).toHaveLength(0);
    expect(readProbeCalls().map((call) => call.url)).toEqual(["ws://127.0.0.1:19080"]);
    expect(output()).toMatchObject({
      network: { localLoopbackUrl: "ws://127.0.0.1:19080" },
      primaryTargetId: "localLoopback",
      targets: [
        expect.objectContaining({
          id: "localLoopback",
          kind: "localLoopback",
          url: "ws://127.0.0.1:19080",
        }),
      ],
    });
  });

  it.each([false, true])(
    "requires a resolved discovery host for ssh-auto (resolved=%s)",
    async (resolved) => {
      await withEnvAsync({ USER: "steipete" }, async () => {
        readBestEffortConfig.mockResolvedValueOnce(makeRemoteGatewayConfig("", "", "ltok"));
        discoverGatewayBeacons.mockResolvedValueOnce([
          { instanceName: "bad", tailnetDns: "-V" },
          resolved
            ? { host: "goodhost", sshPort: 2222, port: 18789, instanceName: "Gateway" }
            : { instanceName: "txt-only", tailnetDns: "goodhost" },
        ]);

        await run({ sshAuto: true });

        expect(startSshPortForward).toHaveBeenCalledTimes(resolved ? 1 : 0);
        if (resolved) {
          expect(requireSshForwardCall().target).toBe("steipete@goodhost:2222");
        }
      });
    },
  );

  it.each([
    { host: "2001:db8::10", ssh: undefined, port: 2222, sshIdentity: undefined },
    { host: "studio.example", ssh: "alias:22", port: 22, sshIdentity: undefined },
    { host: "studio.example", ssh: undefined, port: 22, sshIdentity: "/tmp/explicit_id" },
  ])("resolves SSH port and identity", async ({ host, ssh, port, sshIdentity }) => {
    await withEnvAsync({ USER: "steipete" }, async () => {
      readBestEffortConfig.mockResolvedValueOnce(
        makeRemoteGatewayConfig(`ws://${host.includes(":") ? `[${host}]` : host}:18789`),
      );
      resolveSshConfig.mockResolvedValueOnce({
        user: "steipete",
        host,
        port,
        identityFiles: ["/tmp/id_ed25519"],
      });
      await run({ ssh, sshIdentity });
      expect(requireSshForwardCall()).toMatchObject({
        target: `steipete@${host.includes(":") ? `[${host}]` : host}:${port}`,
        identity: sshIdentity ?? "/tmp/id_ed25519",
      });
    });
  });

  it("falls back to host-only when USER is missing and ssh config is unavailable", async () => {
    await withEnvAsync({ USER: "" }, async () => {
      readBestEffortConfig.mockResolvedValueOnce(
        makeRemoteGatewayConfig("wss://studio.example:18789"),
      );
      resolveSshConfig.mockResolvedValueOnce(null);

      await run();

      const call = requireSshForwardCall();
      expect(call.target).toBe("studio.example");
    });
  });

  it("derives summary capability from reachable probes only in json output", async () => {
    probeGateway.mockImplementation(async ({ url }) => ({
      ...mocks.successfulProbe(url),
      ...(url.includes("127.0.0.1") ? {} : { ok: false, connectLatencyMs: null, error: "timeout" }),
    }));

    await run({ timeout: "5000", json: true });

    expect(output()).toMatchObject({ ok: true, capability: "read_only" });
  });

  it("derives summary capability from reachable probes only in text output", async () => {
    probeGateway.mockImplementation(async ({ url }) => ({
      ...mocks.successfulProbe(url),
      ok: false,
      ...(url.includes("127.0.0.1")
        ? { gatewayReached: true, error: "missing scope: operator.read" }
        : { connectLatencyMs: null, error: "timeout" }),
    }));

    await run({ timeout: "5000", json: false });

    expect(capture.runtimeLogs.map(stripAnsi)).toContain("Capability: read-only");
  });

  it.each([
    [
      "missing scope: operator.read",
      "operator.write",
      "write_capable",
      "probe_scope_limited",
      true,
    ],
    ["timeout", "operator.read", "read_only", "probe_detail_failed", false],
  ] as const)(
    "reports %s after connection as reachable but degraded",
    async (error, scope, capability, code, scopeLimited) => {
      readBestEffortConfig.mockResolvedValueOnce(localGatewayConfig());
      probeGateway.mockImplementation(async ({ url }) => ({
        ...createUnreachableGatewayProbe(url, error),
        gatewayReached: true,
        connectLatencyMs: 40,
        auth: { role: "operator", scopes: [scope], capability },
        server: { version: "2026.4.24", buildId: "build-test", connId: "conn-test" },
      }));
      await run();
      expect(capture.runtimeErrors).toHaveLength(0);
      expect(output()).toMatchObject({
        ok: true,
        degraded: true,
        capability,
        timeoutMs: 1000,
        primaryTargetId: "localLoopback",
        warnings: [
          {
            code,
            targetIds: ["localLoopback"],
            message: scopeLimited
              ? "Read-check diagnostics are limited by gateway scopes (missing operator.read). Connection succeeded, but read-only status calls are incomplete. Hint: pair device identity or use credentials with operator.read."
              : "Gateway accepted the WebSocket connection, but follow-up read diagnostics failed: timeout",
          },
        ],
        targets: [
          {
            id: "localLoopback",
            connect: { ok: true, rpcOk: false, scopeLimited, latencyMs: 40, error, close: null },
            auth: { role: "operator", scopes: [scope], capability },
            server: { version: "2026.4.24", buildId: "build-test", connId: "conn-test" },
            self: null,
            config: null,
            health: null,
            summary: null,
            presence: null,
          },
        ],
      });
    },
  );
});
