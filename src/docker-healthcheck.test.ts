import fs, { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeHttpServer, listenLoopback } from "../test/helpers/gateway-integration-fixtures.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../test/helpers/tls-fixture.js";
import type { OpenClawConfig } from "./config/types.openclaw.js";
import { readActiveGatewayLockIdentity, readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { withTestDir } from "./test-helpers/temp-dir.js";

vi.mock("./infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: vi.fn(),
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

  it("finds this container's live TLS Gateway when only its command selects the profile", async () => {
    fetch.mockRejectedValue(new Error("TLS required"));
    await withTestDir({ prefix: "docker-healthcheck-profile-" }, async (home) => {
      const stateDir = path.join(home, ".openclaw-work");
      const otherContainerStateDir = path.join(home, ".openclaw-other");
      await mkdir(otherContainerStateDir);
      await mkdir(path.join(stateDir, "gateway", "tls"), { recursive: true });
      await writeFile(path.join(stateDir, "gateway", "tls", "gateway-cert.pem"), TEST_TLS_CERT_PEM);
      vi.stubEnv("OPENCLAW_HOME", home);
      for (const key of ["OPENCLAW_PROFILE", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
        vi.stubEnv(key, undefined);
      }
      const server = createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM }, (_req, res) =>
        res.end(),
      );
      try {
        const port = Number(new URL(await listenLoopback(server)).port);
        const gateways = new Map([
          [otherContainerStateDir, { pid: 101, port: 19003, createdAt: "" }],
          [stateDir, { pid: 102, port, createdAt: "" }],
        ]);
        vi.mocked(readActiveGatewayLockIdentity).mockImplementation(async (options) =>
          gateways.get(options?.env?.OPENCLAW_STATE_DIR ?? ""),
        );
        vi.spyOn(fs, "readlink").mockImplementation(async (target) =>
          target === "/proc/101/ns/mnt" ? "mnt:[2]" : "mnt:[1]",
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
