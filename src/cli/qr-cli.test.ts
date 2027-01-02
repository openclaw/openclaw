import { writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { encodePairingSetupCode } from "../pairing/setup-code.js";
import {
  FULL_ACCESS_PAIRING_SETUP_BOOTSTRAP_PROFILE,
  PAIRING_SETUP_BOOTSTRAP_PROFILE,
  VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { PROXY_FIXTURE_CERTIFICATE } from "../test-helpers/proxy-tls-fixture.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { expectNoCalls } from "../test-utils/mock-call-assertions.js";
import { createCliRuntimeCapture, mockRuntimeModule } from "./test-runtime-capture.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  callGateway: vi.fn(async ({ params }: { params: { publicUrl: string } }): Promise<unknown> => ({
    setupCode: encodePairingSetupCode({
      url: params.publicUrl,
      bootstrapToken: "issued-by-target",
    }),
    auth: "token",
    urlSource: "request.publicUrl",
    access: "full",
  })),
  runCommandWithTimeout: vi.fn(),
  resolveCommandSecretRefsViaGateway: vi.fn(async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [] as string[],
  })),
  renderTerminal: vi.fn(async () => "ASCII-QR"),
  issueDevicePairSetupBootstrapToken: vi.fn(async () => ({
    token: "bootstrap-123",
    expiresAtMs: 123,
    setupId: "setup-123",
  })),
}));
const { defaultRuntime: runtime, resetRuntimeCapture } = createCliRuntimeCapture();
const runtimeLog = runtime.log;
const runtimeError = runtime.error;
const runtimeExit = runtime.exit;

vi.doMock("../runtime.js", async () => {
  return mockRuntimeModule(
    () => vi.importActual<typeof import("../runtime.js")>("../runtime.js"),
    runtime,
  );
});
// mock-isolation: QR setup resolves fixture config and secrets without host credentials.
vi.mock("../config/config.js", async () => {
  const { createTestConfigReadMocks } = await import("../commands/test-runtime-config-helpers.js");
  return {
    ...createTestConfigReadMocks(mocks, "loadConfig"),
  };
});
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: mocks.callGateway,
}));
vi.mock("../process/exec.js", () => ({ runCommandWithTimeout: mocks.runCommandWithTimeout }));
vi.mock("../media/qr-terminal.ts", () => ({
  renderQrTerminal: mocks.renderTerminal,
}));
vi.mock("./command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: mocks.resolveCommandSecretRefsViaGateway,
}));
vi.mock("../infra/device-bootstrap.js", () => ({
  issueDevicePairSetupBootstrapToken: mocks.issueDevicePairSetupBootstrapToken,
}));
const loadConfig = mocks.loadConfig;
const runCommandWithTimeout = mocks.runCommandWithTimeout;
const resolveCommandSecretRefsViaGateway = mocks.resolveCommandSecretRefsViaGateway;
const issueDevicePairSetupBootstrapToken = mocks.issueDevicePairSetupBootstrapToken;

const { registerQrCli } = await import("./qr-cli.js");

function createTokenGatewayConfig(customBindHost = "127.0.0.1") {
  return {
    gateway: {
      bind: "custom",
      customBindHost,
      auth: { mode: "token", token: "tok" },
    },
  };
}

function createRemoteQrConfig() {
  return {
    gateway: {
      publicOrigin: "https://gateway.example.test",
      remote: { url: "wss://remote.example.com:444", token: "remote-tok" },
      auth: { mode: "token", token: "local-tok" },
    },
    plugins: {
      entries: {
        "device-pair": {
          config: {
            publicUrl: "wss://wrong.example.com:443",
          },
        },
      },
    },
  };
}

function createTailscaleRemoteRefConfig() {
  return {
    gateway: {
      publicOrigin: "https://gateway.example.test",
      tailscale: { mode: "serve" },
      remote: {
        token: { source: "env", provider: "default", id: "REMOTE_GATEWAY_TOKEN" },
      },
      auth: {},
    },
  };
}

function createDefaultSecretProvider() {
  return {
    providers: {
      default: { source: "env" as const },
    },
  };
}

function createLocalGatewayConfigWithAuth(auth: Record<string, unknown>) {
  return {
    secrets: createDefaultSecretProvider(),
    gateway: {
      bind: "custom",
      customBindHost: "127.0.0.1",
      auth,
    },
  };
}

function createLocalGatewayPasswordRefAuth(secretId: string) {
  return {
    mode: "password",
    password: { source: "env", provider: "default", id: secretId },
  };
}

function createLocalGatewayEnvPasswordRefAuth(secretId: string) {
  return {
    password: { source: "env", provider: "default", id: secretId },
  };
}

describe("registerQrCli", () => {
  function createProgram() {
    const program = new Command();
    registerQrCli(program);
    return program;
  }

  async function runQr(args: string[]) {
    const program = createProgram();
    await program.parseAsync(["qr", ...args], { from: "user" });
  }

  async function expectQrExit(args: string[]) {
    await expect(runQr(args)).rejects.toThrow("exit");
  }

  function readRuntimeCallText(call: unknown[] | undefined): string {
    const value = call?.[0];
    if (typeof value === "string") {
      return value;
    }
    return value === undefined ? "" : JSON.stringify(value);
  }

  function parseLastLoggedQrJson() {
    const calls = runtimeLog.mock.calls;
    const raw = calls[calls.length - 1]?.[0];
    return JSON.parse(typeof raw === "string" ? raw : "{}") as {
      setupCode?: string;
      gatewayUrl?: string;
      auth?: string;
      urlSource?: string;
      access?: "full" | "limited";
      accessDowngraded?: boolean;
    };
  }

  function expectLoggedSetupCode(url: string) {
    const expected = encodePairingSetupCode({
      url,
      bootstrapToken: "bootstrap-123",
      expiresAtMs: 123,
    });
    expect(runtime.log).toHaveBeenCalledWith(expected);
  }

  function expectLoggedLocalSetupCode() {
    expectLoggedSetupCode("ws://127.0.0.1:18789");
  }

  function expectLimitedTransportWarning() {
    const output = runtimeError.mock.calls.map((call) => readRuntimeCallText(call)).join("\n");
    expect(output).toContain("setup code was limited for safety");
    expect(output).toContain("Use wss:// or Tailscale Serve");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetRuntimeCapture();
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "");
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "");
    runtimeExit.mockImplementation(() => {
      throw new Error("exit");
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("advertises the running Gateway port in a bind-derived pairing URL", async () => {
    const { gateway } = createTokenGatewayConfig("192.168.1.10");
    loadConfig.mockReturnValue({ gateway: { ...gateway, port: 18789 } });
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "");
    const gatewayLock = await import("../infra/gateway-lock.js");
    using _ = vi.spyOn(gatewayLock, "readActiveGatewayLockPort").mockResolvedValue(19001);

    await runQr(["--json"]);

    expect(parseLastLoggedQrJson().gatewayUrl).toBe("ws://192.168.1.10:19001");
  });

  it("does not issue a setup code pinned to a certificate the listener does not serve", async () => {
    await withTestDir({ prefix: "openclaw-qr-tls-" }, async (dir) => {
      const server = createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM }, (_, res) =>
        res.end(),
      );
      const port = Number(new URL(await listenLoopback(server)).port);
      try {
        const certPath = path.join(dir, "cert.pem");
        await writeFile(certPath, PROXY_FIXTURE_CERTIFICATE);
        const { gateway } = createTokenGatewayConfig();
        loadConfig.mockReturnValue({
          gateway: { ...gateway, port, tls: { enabled: true, certPath } },
        });
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(port));
        const gatewayLock = await import("../infra/gateway-lock.js");
        using _ = vi.spyOn(gatewayLock, "readActiveGatewayLockPort").mockResolvedValue(port);
        await expect(runQr(["--setup-code-only"])).rejects.toThrow(/certificate/i);
        expectNoCalls(issueDevicePairSetupBootstrapToken, runtimeLog);
      } finally {
        await closeHttpServer(server);
      }
    });
  });

  it.each([
    { profile: "", container: "", command: "openclaw" },
    { profile: "work", container: "", command: "openclaw --profile work" },
    { profile: "work", container: "demo", command: "openclaw --container demo" },
  ])("prints approval hints for $command", async ({ profile, container, command }) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", container);
    loadConfig.mockReturnValue(createTokenGatewayConfig());

    await runQr(["--no-ascii"]);

    expect(runtime.writeStdout).toHaveBeenCalledWith(
      expect.stringContaining(
        `  ${command} devices list\n  ${command} devices approve <requestId>`,
      ),
    );
  });

  it.each([
    { args: [], profile: FULL_ACCESS_PAIRING_SETUP_BOOTSTRAP_PROFILE, access: "full" },
    {
      args: ["--voice-node"],
      profile: VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      access: "limited",
    },
  ])(
    "issues trusted-proxy QR output with the existing $args grant",
    async ({ args, profile, access }) => {
      loadConfig.mockReturnValue(createLocalGatewayConfigWithAuth({ mode: "trusted-proxy" }));

      await runQr(["--json", "--url", "wss://gateway.example.test", ...args]);

      expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          auth: "trusted-proxy",
          gatewayUrl: "wss://gateway.example.test",
          access,
        }),
      );
      expect(issueDevicePairSetupBootstrapToken).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ profile }),
      );
      expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
    },
  );

  it("uses the bounded bootstrap profile with --limited", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig());

    await runQr(["--setup-code-only", "--limited"]);

    expect(issueDevicePairSetupBootstrapToken).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: {
          roles: ["node", "operator"],
          scopes: [
            "operator.approvals",
            "operator.questions",
            "operator.read",
            "operator.talk.secrets",
            "operator.write",
          ],
        },
      }),
    );
  });

  const conflictingQrOptions = [
    {
      name: "access profiles",
      args: ["--limited", "--voice-node"],
      message: "Use either --limited or --voice-node, not both.",
    },
    {
      name: "authentication overrides",
      args: ["--token", "test-token", "--password", "test-password"],
      message: "Use either --token or --password, not both.",
    },
  ];

  it.each(conflictingQrOptions)("rejects conflicting $name in human mode", async (testCase) => {
    await expect(runQr(["--setup-code-only", ...testCase.args])).rejects.toThrow(testCase.message);

    expectNoCalls(runtimeError, runtimeExit, loadConfig);
  });

  it("fails fast for insecure remote mobile pairing setup urls", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig("gateway.example"));

    await expect(runQr(["--setup-code-only"])).rejects.toThrow(
      /secure gateway URL.*gateway\.tailscale\.mode=serve/u,
    );
    expect(issueDevicePairSetupBootstrapToken).not.toHaveBeenCalled();
  });

  it("allows private LAN IP cleartext setup urls", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig("192.168.1.8"));

    await runQr(["--setup-code-only"]);

    expectLoggedSetupCode("ws://192.168.1.8:18789");
    expect(issueDevicePairSetupBootstrapToken).toHaveBeenCalledWith(
      expect.objectContaining({ profile: PAIRING_SETUP_BOOTSTRAP_PROFILE }),
    );
    expectLimitedTransportWarning();
  });

  it("skips local password SecretRef resolution when --token override is provided", async () => {
    loadConfig.mockReturnValue(
      createLocalGatewayConfigWithAuth(
        createLocalGatewayPasswordRefAuth("MISSING_LOCAL_GATEWAY_PASSWORD"),
      ),
    );

    await runQr(["--setup-code-only", "--token", "override-token"]);

    expectLoggedLocalSetupCode();
  });

  it("resolves local gateway auth password SecretRefs before setup code generation", async () => {
    vi.stubEnv("QR_LOCAL_GATEWAY_PASSWORD", "local-password-secret");
    loadConfig.mockReturnValue(
      createLocalGatewayConfigWithAuth(
        createLocalGatewayPasswordRefAuth("QR_LOCAL_GATEWAY_PASSWORD"),
      ),
    );

    await runQr(["--setup-code-only"]);

    expectLoggedLocalSetupCode();
    expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  });

  it("does not let OPENCLAW_GATEWAY_PASSWORD mask a local password SecretRef", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "password-from-env");
    loadConfig.mockReturnValue(
      createLocalGatewayConfigWithAuth(
        createLocalGatewayPasswordRefAuth("MISSING_LOCAL_GATEWAY_PASSWORD"),
      ),
    );

    await expectQrExit(["--setup-code-only"]);
    const output = runtimeError.mock.calls.map((call) => readRuntimeCallText(call)).join("\n");
    expect(output).toContain("MISSING_LOCAL_GATEWAY_PASSWORD");
    expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  });

  it("does not resolve local password SecretRef when auth mode is token", async () => {
    loadConfig.mockReturnValue(
      createLocalGatewayConfigWithAuth({
        mode: "token",
        token: "token-123",
        ...createLocalGatewayEnvPasswordRefAuth("MISSING_LOCAL_GATEWAY_PASSWORD"),
      }),
    );

    await runQr(["--setup-code-only"]);

    expectLoggedLocalSetupCode();
    expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  });

  it("fails when token and password SecretRefs are both configured with inferred mode", async () => {
    vi.stubEnv("QR_INFERRED_GATEWAY_TOKEN", "inferred-token");
    loadConfig.mockReturnValue({
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
      gateway: {
        bind: "custom",
        customBindHost: "gateway.local",
        auth: {
          token: { source: "env", provider: "default", id: "QR_INFERRED_GATEWAY_TOKEN" },
          password: { source: "env", provider: "default", id: "MISSING_LOCAL_GATEWAY_PASSWORD" },
        },
      },
    });

    await expectQrExit(["--setup-code-only"]);
    const output = runtimeError.mock.calls.map((call) => readRuntimeCallText(call)).join("\n");
    expect(output).toContain("gateway.auth.mode is unset");
    expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  });

  it("rejects invalid gateway.remote.url before printing remote setup codes", async () => {
    loadConfig.mockReturnValue({
      gateway: {
        bind: "custom",
        customBindHost: "127.0.0.1",
        remote: { url: "http://localhost:notaport", token: "remote-tok" },
        auth: { mode: "token", token: "local-tok" },
      },
    });

    await expect(runQr(["--setup-code-only", "--remote"])).rejects.toThrow(
      "Configured gateway.remote.url is invalid.",
    );
    expect(issueDevicePairSetupBootstrapToken).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
  });

  it("does not issue a local code when the configured Gateway refuses the request", async () => {
    loadConfig.mockReturnValue(createRemoteQrConfig());
    mocks.callGateway.mockRejectedValueOnce(new Error("not authorized"));

    await expectQrExit(["--remote", "--json", "--public-url", "wss://phone.example.test"]);

    expect(mocks.callGateway.mock.lastCall?.[0]).toMatchObject({
      config: { gateway: { mode: "remote", remote: { url: "wss://remote.example.com:444" } } },
      params: { publicUrl: "wss://phone.example.test" },
    });
    expect(issueDevicePairSetupBootstrapToken).not.toHaveBeenCalled();
    expect(runtime.writeJson).not.toHaveBeenCalled();
  });

  const validRemoteSetupReply = () => ({
    setupCode: encodePairingSetupCode({
      url: "wss://phone.example.test",
      bootstrapToken: "issued-by-target",
    }),
    auth: "token",
    urlSource: "request.publicUrl",
    access: "full",
  });

  const malformedRemoteSetupReplies: Array<[string, unknown]> = [
    ["undefined reply", undefined],
    ["null reply", null],
    ["empty object", {}],
    ["array reply", []],
    ["numeric setupCode", { ...validRemoteSetupReply(), setupCode: 123 }],
    ["blank setupCode", { ...validRemoteSetupReply(), setupCode: " " }],
    ["missing auth", { ...validRemoteSetupReply(), auth: undefined }],
    ["unknown auth", { ...validRemoteSetupReply(), auth: "none" }],
    ["missing urlSource", { ...validRemoteSetupReply(), urlSource: undefined }],
    ["blank urlSource", { ...validRemoteSetupReply(), urlSource: " " }],
    ["unknown access", { ...validRemoteSetupReply(), access: "admin" }],
    ["non-boolean accessDowngraded", { ...validRemoteSetupReply(), accessDowngraded: "yes" }],
  ];

  it.each(malformedRemoteSetupReplies)(
    "rejects a remote setup code reply with %s before rendering",
    async (_name, reply) => {
      loadConfig.mockReturnValue(createRemoteQrConfig());
      mocks.callGateway.mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
      const message =
        "The remote Gateway returned an invalid setup code response. Check that it is running a matching version, then try again.";

      await expect(runQr(["--remote", "--url", "wss://phone.example.test"])).rejects.toMatchObject({
        message,
        humanOutput: message,
        machineOutput: message,
      });
      await expect(
        runQr(["--remote", "--json", "--url", "wss://phone.example.test"]),
      ).rejects.toMatchObject({ message, humanOutput: message, machineOutput: message });
      expect(mocks.callGateway.mock.lastCall?.[0]).toMatchObject({
        method: "device.pair.setupCode",
        params: { publicUrl: "wss://phone.example.test" },
      });
      expect(runtime.writeJson).not.toHaveBeenCalled();
      expect(runtime.writeStdout).not.toHaveBeenCalled();
      expect(runtime.log).not.toHaveBeenCalled();
    },
  );

  it("reports an unreadable remote setup code payload as an expected CLI error", async () => {
    loadConfig.mockReturnValue(createRemoteQrConfig());
    mocks.callGateway.mockResolvedValueOnce({
      ...validRemoteSetupReply(),
      setupCode: "not-a-setup-code",
    });
    const message = "Invalid pairing setup code or URL.";

    await expect(
      runQr(["--remote", "--json", "--url", "wss://phone.example.test"]),
    ).rejects.toMatchObject({ message, humanOutput: message, machineOutput: message });
    expect(runtime.writeJson).not.toHaveBeenCalled();
  });

  it("accepts a valid remote setup code reply", async () => {
    loadConfig.mockReturnValue(createRemoteQrConfig());

    await runQr(["--remote", "--json", "--url", "wss://phone.example.test"]);

    expect(runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayUrl: "wss://phone.example.test",
        auth: "token",
        urlSource: "request.publicUrl",
        access: "full",
      }),
    );
  });

  it("logs remote secret diagnostics in non-json output mode", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig());
    resolveCommandSecretRefsViaGateway.mockResolvedValueOnce({
      resolvedConfig: createTokenGatewayConfig(),
      diagnostics: ["gateway.remote.token inactive"] as string[],
    });

    await runQr(["--remote", "--url", "wss://phone.example.test"]);

    expect(
      runtimeLog.mock.calls.some((call) =>
        readRuntimeCallText(call).includes("gateway.remote.token inactive"),
      ),
    ).toBe(true);
  });

  it("routes remote secret diagnostics to stderr for json output", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig());
    resolveCommandSecretRefsViaGateway.mockResolvedValueOnce({
      resolvedConfig: createTokenGatewayConfig(),
      diagnostics: ["gateway.remote.password inactive"] as string[],
    });
    await runQr(["--json", "--remote", "--url", "wss://phone.example.test"]);

    const payload = parseLastLoggedQrJson();
    expect(payload.gatewayUrl).toBe("wss://phone.example.test");
    expect(
      runtimeError.mock.calls.some((call) =>
        readRuntimeCallText(call).includes("gateway.remote.password inactive"),
      ),
    ).toBe(true);
  });

  it("uses the configured issuer's credential and SSH port independently of the advertised URL", async () => {
    vi.stubEnv("QR_ISSUER_TOKEN", "issuer-token");
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://other.example.test");
    const url = "wss://127.0.0.1:443";
    const pin = "ab".repeat(32);
    loadConfig.mockReturnValue({
      gateway: {
        remote: {
          url,
          sshTarget: "host.test",
          tlsFingerprint: pin,
          token: { source: "env", provider: "default", id: "QR_ISSUER_TOKEN" },
        },
      },
    });
    await runQr(["--remote", "--json"]);
    expect(resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
    expect(mocks.callGateway.mock.lastCall?.[0]).toMatchObject({
      token: "issuer-token",
      ignoreEnvUrlOverride: true,
      config: { gateway: { remote: { url } } },
    });
    expect(parseLastLoggedQrJson().setupCode).toBe(
      encodePairingSetupCode({
        url: "wss://127.0.0.1",
        bootstrapToken: "issued-by-target",
        tlsFingerprint: pin,
      }),
    );
  });

  it("rejects a present but empty remote TLS pin before connecting", async () => {
    const cfg = createRemoteQrConfig();
    loadConfig.mockReturnValue({
      gateway: { ...cfg.gateway, remote: { ...cfg.gateway.remote, tlsFingerprint: "" } },
    });
    await expectQrExit(["--remote", "--json"]);
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expect(runtime.writeJson).not.toHaveBeenCalled();
  });

  it("errors when --remote is set but no remote URL is configured", async () => {
    loadConfig.mockReturnValue(createTokenGatewayConfig("gateway.local"));

    await expect(runQr(["--remote"])).rejects.toThrow("qr --remote requires");
    expectNoCalls(issueDevicePairSetupBootstrapToken, resolveCommandSecretRefsViaGateway);
  });

  it("preserves --remote Tailscale Serve with publicOrigin and no remote URL", async () => {
    loadConfig.mockReturnValue(createTailscaleRemoteRefConfig());
    resolveCommandSecretRefsViaGateway.mockResolvedValueOnce({
      resolvedConfig: {
        gateway: {
          publicOrigin: "https://gateway.example.test",
          tailscale: { mode: "serve" },
          remote: {
            token: "tailscale-remote-token",
          },
          auth: {},
        },
      },
      diagnostics: [],
    });
    runCommandWithTimeout.mockResolvedValue({
      code: 0,
      stdout: '{"Self":{"DNSName":"ts-host.tailnet.ts.net."}}',
      stderr: "",
    });

    await runQr(["--json", "--remote"]);

    const payload = parseLastLoggedQrJson();
    expect(payload.gatewayUrl).toBe("wss://ts-host.tailnet.ts.net");
    expect(payload.auth).toBe("token");
    expect(payload.urlSource).toBe("gateway.tailscale.mode=serve");
  });
});
