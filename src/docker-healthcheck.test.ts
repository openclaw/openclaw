import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../test/helpers/tls-fixture.js";
import { readActiveGatewayLockPort } from "./infra/gateway-lock.js";

vi.mock("./infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./infra/gateway-lock.js")>()),
  readActiveGatewayLockPort: vi.fn(),
}));

describe("Docker healthcheck", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const loadConfigAsync = vi.fn(async () => ({ gateway: { port: 19002 } }));
  const createConfigIO = vi.fn(() => ({ loadConfigAsync }));
  const configModuleLoaded = vi.fn();
  let probeDockerGatewayHealth: typeof import("./docker-healthcheck.js").probeDockerGatewayHealth;

  beforeEach(async () => {
    // Docker launches a fresh probe each time. Observe module loading from a cold entry.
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

  it("reports an unsuccessful or unreachable liveness endpoint as unhealthy", async () => {
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(19000);
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(probeDockerGatewayHealth()).resolves.toBe(false);

    fetch.mockRejectedValueOnce(new Error("connection refused"));
    await expect(probeDockerGatewayHealth()).resolves.toBe(false);
  });
});

describe("Docker healthcheck against a real loopback Gateway listener", () => {
  let server: HttpServer | HttpsServer | undefined;
  let probeDockerGatewayHealth: typeof import("./docker-healthcheck.js").probeDockerGatewayHealth;

  /** Start a real `/healthz` listener and return its ephemeral loopback port. */
  async function startHealthzListener(next: HttpServer | HttpsServer, status: number) {
    server = next;
    next.on("request", (_req, res) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: status === 200, status: "live" }));
    });
    await new Promise<void>((resolve) => {
      next.listen(0, "127.0.0.1", () => resolve());
    });
    return (next.address() as AddressInfo).port;
  }

  /** The shared fixture certificate is self-signed and carries no 127.0.0.1 identity. */
  function startTlsHealthzListener(status: number) {
    return startHealthzListener(
      createHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM }),
      status,
    );
  }

  beforeEach(async () => {
    vi.resetModules();
    ({ probeDockerGatewayHealth } = await import("./docker-healthcheck.js"));
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    const closing = server;
    server = undefined;
    if (!closing) {
      return;
    }
    closing.closeAllConnections();
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
    });
  });

  it("reports a native-TLS Gateway as healthy although plain HTTP cannot reach it", async () => {
    const port = await startTlsHealthzListener(200);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(port));

    // The transport mismatch from the issue: a TLS listener drops a plain HTTP request.
    await expect(globalThis.fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
  });

  it("keeps reporting a plaintext Gateway as healthy", async () => {
    const port = await startHealthzListener(createHttpServer(), 200);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(port));

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
  });

  it("reports a native-TLS Gateway that answers unsuccessfully as unhealthy", async () => {
    const port = await startTlsHealthzListener(503);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(port));

    await expect(probeDockerGatewayHealth()).resolves.toBe(false);
  });
});
