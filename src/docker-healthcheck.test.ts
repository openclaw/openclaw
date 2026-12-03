import { writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeHttpServer, listenLoopback } from "../test/helpers/gateway-integration-fixtures.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../test/helpers/tls-fixture.js";
import { createConfigIO } from "./config/config.js";
import type { OpenClawConfig } from "./config/types.openclaw.js";
import { probeDockerGatewayHealth } from "./docker-healthcheck.js";
import { readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { withTestDir } from "./test-helpers/temp-dir.js";

vi.mock("./config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config/config.js")>();
  return {
    ...actual,
    createConfigIO: vi.fn((...args: Parameters<typeof actual.createConfigIO>) => ({
      ...actual.createConfigIO(...args),
      loadConfigAsync: async () => ({ gateway: { port: 19002 } }),
    })),
  };
});

vi.mock("./infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./infra/gateway-lock.js")>()),
  readActiveGatewayLockPort: vi.fn(),
}));

describe("Docker healthcheck", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(undefined);
    fetch.mockResolvedValue(new Response());
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("probes the active Gateway lock port used by --port", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19001");
    vi.mocked(readActiveGatewayLockPort).mockResolvedValue(19000);

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19000/healthz");
    expect(createConfigIO).not.toHaveBeenCalled();
  });

  it.each([
    { name: "environment", port: "19001", expected: 19001 },
    { name: "config", port: undefined, expected: 19002 },
  ])("probes the canonical $name port when no active lock exists", async ({ port, expected }) => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", port);

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(`http://127.0.0.1:${expected}/healthz`);
    if (port === undefined) {
      expect(createConfigIO).toHaveBeenCalledWith({
        pluginValidation: "skip",
        shellEnvFallback: "defer",
      });
    }
  });

  it("still probes the env port when config resolution throws", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "19001");
    const defaultImpl = vi.mocked(createConfigIO).getMockImplementation()!;
    await vi.mocked(createConfigIO).withImplementation(
      (...args) => ({
        ...defaultImpl(...args),
        loadConfigAsync: async () => {
          throw new Error("invalid config");
        },
      }),
      async () => {
        await expect(probeDockerGatewayHealth()).resolves.toBe(true);
        expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19001/healthz");
      },
    );
  });

  it("probes the configured port when the active lock cannot be read", async () => {
    vi.mocked(readActiveGatewayLockPort).mockRejectedValue(new Error("lock unavailable"));

    await expect(probeDockerGatewayHealth()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:19002/healthz");
  });

  it("recognizes a live TLS Gateway using only its public certificate", async () => {
    vi.unstubAllGlobals();
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    vi.stubEnv("no_proxy", "127.0.0.1");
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
        const createDefaultIO = vi.mocked(createConfigIO).getMockImplementation()!;
        await vi.mocked(createConfigIO).withImplementation(
          (...args) => ({
            ...createDefaultIO(...args),
            loadConfigAsync: async (): Promise<OpenClawConfig> => ({
              gateway: { tls: { enabled: true, certPath } },
            }),
          }),
          async () => {
            await expect(probeDockerGatewayHealth()).resolves.toBe(true);
          },
        );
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
