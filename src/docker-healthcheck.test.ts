import fs, { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeHttpServer, listenLoopback } from "../test/helpers/gateway-integration-fixtures.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../test/helpers/tls-fixture.js";
import type { OpenClawConfig } from "./config/types.openclaw.js";
import { readGatewayLockProcessNamespace } from "./infra/gateway-lock-payload.js";
import { readGatewayLockProcessStartTime } from "./infra/gateway-lock-process.js";
import { resolveGatewayLockPaths, readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { withTestDir } from "./test-helpers/temp-dir.js";

vi.mock("./infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./infra/gateway-lock.js")>()),
  readActiveGatewayLockPort: vi.fn(),
}));

describe("Docker healthcheck", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const loadConfigAsync = vi.fn(async (): Promise<OpenClawConfig> => ({
    gateway: { port: 19002 },
  }));
  const createConfigIO = vi.fn(() => ({ loadConfigAsync }));
  const configModuleLoaded = vi.fn();
  let probeDockerGatewayHealth: typeof import("./docker-healthcheck.js").probeDockerGatewayHealth;

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("./config/config.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./config/config.js")>();
      configModuleLoaded();
      return { ...actual, createConfigIO };
    });
    ({ probeDockerGatewayHealth } = await import("./docker-healthcheck.js"));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("NODE_OPTIONS", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(undefined);
    fetch.mockResolvedValue(new Response());
  });

  afterEach(() => {
    vi.doUnmock("./config/config.js");
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("probes the active Gateway lock port used by --port", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19001");
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(19000);

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19000/healthz");
    expect(configModuleLoaded).not.toHaveBeenCalled();
  });

  it.each([
    { name: "environment", port: "19001", expected: 19001 },
    { name: "config", port: undefined, expected: 19002 },
  ])("probes the canonical $name port when no active lock exists", async ({ port, expected }) => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", port);

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(`http://127.0.0.1:${expected}/healthz`);
    if (port === undefined) {
      expect(configModuleLoaded).toHaveBeenCalledOnce();
      expect(createConfigIO).toHaveBeenCalledWith({
        pluginValidation: "skip",
        shellEnvFallback: "defer",
      });
    } else {
      expect(configModuleLoaded).not.toHaveBeenCalled();
    }
  });

  it("probes the configured port when the active lock cannot be read", async () => {
    vi.mocked(readActiveGatewayLockPort).mockRejectedValue(new Error("lock unavailable"));

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19002/healthz");
  });

  it("recognizes a live TLS Gateway using only its public certificate", async () => {
    vi.unstubAllGlobals();
    await withTestDir({ prefix: "docker-healthcheck-tls-" }, async (dir) => {
      const certPath = path.join(dir, "gateway.pem");
      await writeFile(certPath, TEST_TLS_CERT_PEM);
      const server = createServer(
        { cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM },
        (req, res) => {
          res.writeHead(req.url === "/healthz" ? 200 : 404).end();
        },
      );
      try {
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", new URL(await listenLoopback(server)).port);
        loadConfigAsync.mockResolvedValueOnce({ gateway: { tls: { enabled: true, certPath } } });
        await expect(probeDockerGatewayHealth()).resolves.toBe(true);
      } finally {
        await closeHttpServer(server);
      }
    });
  });

  function mockLaunch(args: string[], sameContainer = true) {
    const argv = ["tini", "-s", "--", "node", "/app/docker-entrypoint.mjs", ...args, ""];
    vi.spyOn(fs, "readFile").mockResolvedValueOnce(Buffer.from(argv.join("\0")));
    vi.spyOn(fs, "readlink").mockImplementation(async (target) =>
      !sameContainer && target === "/proc/1/ns/mnt" ? "mnt:[2]" : "mnt:[1]",
    );
  }

  function selectHome(home: string, profile?: string) {
    vi.stubEnv("OPENCLAW_HOME", home);
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
  }

  it("keeps checking the stopped configured Gateway while a sibling is live", async () => {
    await withTestDir({ prefix: "docker-healthcheck-sibling-" }, async (home) => {
      selectHome(home, "work");
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19555");
      const stateDir = path.join(home, ".openclaw-rescue");
      const rescueEnv = {
        ...process.env,
        OPENCLAW_PROFILE: "rescue",
        OPENCLAW_STATE_DIR: stateDir,
      };
      const { stateLockPath, configPath } = resolveGatewayLockPaths(rescueEnv);
      await mkdir(path.dirname(stateLockPath), { recursive: true });
      await writeFile(
        stateLockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath,
          port: 19444,
          startTime: readGatewayLockProcessStartTime(process.pid, process.platform, 1000),
          processNamespace: readGatewayLockProcessNamespace(),
        }),
      );
      const actual =
        await vi.importActual<typeof import("./infra/gateway-lock.js")>("./infra/gateway-lock.js");
      vi.mocked(readActiveGatewayLockPort).mockImplementation(actual.readActiveGatewayLockPort);
      await expect(readActiveGatewayLockPort({ env: rescueEnv })).resolves.toBe(19444);
      mockLaunch(["sh", "-c", "wait"]);
      fetch.mockImplementation(
        async (url) =>
          new Response(null, { status: url === "http://127.0.0.1:19444/healthz" ? 200 : 503 }),
      );
      await expect(probeDockerGatewayHealth()).resolves.toBe(false);
      expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19555/healthz");
    });
  });

  it.each([
    { source: "env file", flags: ["--env-file=/app/launch.env"], options: undefined },
    { source: "NODE_OPTIONS", flags: [], options: "--require=/app/preload.cjs" },
  ])("prefers the original live lock for a launch with $source", async ({ flags, options }) => {
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("NODE_OPTIONS", options);
    mockLaunch([
      "node",
      ...flags,
      "openclaw.mjs",
      "gateway",
      "--profile",
      "work",
      "--port",
      "19444",
    ]);
    vi.mocked(readActiveGatewayLockPort).mockImplementation(async (opts) =>
      opts?.env?.OPENCLAW_PROFILE === "work" ? 41984 : 19444,
    );
    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19444/healthz");
  });

  it("retains a trailing empty option value in the launch command", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mockLaunch([
      "node",
      "openclaw.mjs",
      "gateway",
      "--profile",
      "work",
      "--allow-unconfigured",
      "--token",
      "",
    ]);
    vi.mocked(readActiveGatewayLockPort).mockImplementation(async (options) =>
      options?.env?.OPENCLAW_PROFILE === "work" ? 41984 : undefined,
    );
    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:41984/healthz");
  });

  it("lets an explicit default command override an inherited profile", async () => {
    await withTestDir({ prefix: "docker-healthcheck-default-" }, async (home) => {
      selectHome(home, "work");
      mockLaunch(["node", "openclaw.mjs", "gateway", "--profile", "default", "--port", "19444"]);
      vi.mocked(readActiveGatewayLockPort).mockImplementation(async (options) =>
        options?.env?.OPENCLAW_STATE_DIR === path.join(home, ".openclaw") ? 19444 : 19555,
      );
      await expect(probeDockerGatewayHealth()).resolves.toBe(true);
      expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19444/healthz");
    });
  });

  it("ignores the init command from another container sharing the PID namespace", async () => {
    mockLaunch(["openclaw", "--profile", "work", "gateway"], false);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19555");
    vi.mocked(readActiveGatewayLockPort).mockImplementation(async (options) =>
      options?.env?.OPENCLAW_PROFILE === "work" ? 41984 : undefined,
    );
    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19555/healthz");
  });

  it("uses the command profile for both the live lock and TLS certificate", async () => {
    fetch.mockRejectedValue(new Error("TLS required"));
    await withTestDir({ prefix: "docker-healthcheck-profile-" }, async (home) => {
      const stateDir = path.join(home, ".openclaw-work");
      await mkdir(path.join(stateDir, "gateway", "tls"), { recursive: true });
      await writeFile(path.join(stateDir, "gateway", "tls", "gateway-cert.pem"), TEST_TLS_CERT_PEM);
      selectHome(home);
      const server = createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM }, (_req, res) =>
        res.end(),
      );
      try {
        const port = Number(new URL(await listenLoopback(server)).port);
        mockLaunch(["openclaw", "--profile", "work", "gateway"]);
        vi.mocked(readActiveGatewayLockPort).mockImplementation(async (options) =>
          options?.env?.OPENCLAW_STATE_DIR === stateDir ? port : undefined,
        );
        loadConfigAsync.mockImplementationOnce(async () => ({
          gateway: { tls: { enabled: process.env.OPENCLAW_PROFILE === "work" } },
        }));
        await expect(probeDockerGatewayHealth()).resolves.toBe(true);
        expect(fetch.mock.calls).toEqual([[`http://127.0.0.1:${port}/healthz`]]);
      } finally {
        await closeHttpServer(server);
      }
    });
  });

  it("reports an unsuccessful or unreachable liveness endpoint as unhealthy", async () => {
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(19000);
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(probeDockerGatewayHealth()).resolves.toBe(false);

    fetch.mockRejectedValueOnce(new Error("connection refused"));
    await expect(probeDockerGatewayHealth()).resolves.toBe(false);
  });
});
