import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveExecLaunchEnv } from "../../agents/bash-tools.exec-host-spawn.js";
import { PROXY_ENV_KEYS } from "../../infra/net/proxy-env.js";
import { generateLocalProxyLeaf } from "../../proxy-capture/ca.js";
import { reserveTestPortListener, type TestPortClaim } from "../../test-utils/port-claims.js";
import {
  startSecretEgressProxyServer,
  type SecretEgressProxyAuditEvent,
  type SecretEgressProxyHandle,
} from "./proxy-server.js";
import { clearSecretEgressProxy, publishSecretEgressProxy } from "./registry.js";

function hasCurl(): boolean {
  try {
    execFileSync("curl", ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

// curl prefers lowercase proxy variables, so it exercises the alias a Python or shell client reads.
// Windows curl builds differ in proxy and CA handling; these cases cover POSIX clients.
describe.skipIf(process.platform === "win32" || !hasCurl())(
  "secret egress proxy lowercase aliases",
  () => {
    const proxies: SecretEgressProxyHandle[] = [];
    const servers: Server[] = [];
    const portClaims: TestPortClaim[] = [];
    const tempDirs: string[] = [];
    let caDir: string;
    let auditEvents: SecretEgressProxyAuditEvent[];
    let originRequests: string[];
    let originPort: number;
    let proxy: SecretEgressProxyHandle;
    let proxyEnv: Record<string, string>;

    async function curlThroughEnvironment(
      env: NodeJS.ProcessEnv,
    ): Promise<{ code: number; stderr: string; stdout: string }> {
      return await new Promise((resolve) => {
        execFile(
          "curl",
          [
            "--silent",
            "--show-error",
            "--cacert",
            proxy.caCertPath,
            "--output",
            path.join(caDir, "curl-body.txt"),
            "--write-out",
            "%{http_code}",
            `https://localhost:${originPort}/curl-env`,
          ],
          {
            cwd: caDir,
            env: { PATH: process.env.PATH, HOME: caDir, ...env },
            timeout: 10_000,
          },
          (error, stdout, stderr) => {
            resolve({
              code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
              stderr,
              stdout,
            });
          },
        );
      });
    }

    beforeEach(async () => {
      // Upstream forwarding honors Gateway proxy variables; keep the runner's own proxy out.
      for (const key of [...PROXY_ENV_KEYS, "NO_PROXY", "no_proxy"]) {
        vi.stubEnv(key, undefined);
      }
      auditEvents = [];
      originRequests = [];
      caDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-egress-alias-test-"));
      tempDirs.push(caDir);
      proxy = await startSecretEgressProxyServer({
        caDir,
        onAudit: (event) => auditEvents.push(event),
      });
      proxies.push(proxy);
      const leaf = await generateLocalProxyLeaf({
        certDir: caDir,
        ca: { certPath: proxy.caCertPath, keyPath: path.join(caDir, "root-ca-key.pem") },
        hostname: "localhost",
      });
      const origin = createHttpsServer(leaf, (request, response) => {
        originRequests.push(request.url ?? "");
        response.writeHead(200, { Connection: "close", "Content-Length": 2 });
        response.end("ok");
      });
      const { claim } = await reserveTestPortListener({
        offsets: [0],
        host: "127.0.0.1",
        createListener: () => origin,
      });
      portClaims.push(claim);
      servers.push(origin);
      originPort = claim.port;
      proxyEnv = proxy.registerProcess().env;
    });

    afterEach(async () => {
      for (const currentProxy of proxies.splice(0)) {
        await currentProxy.stop();
      }
      for (const server of servers.splice(0)) {
        server.closeAllConnections?.();
        await promisify(server.close.bind(server))();
      }
      for (const claim of portClaims.splice(0)) {
        await claim.release();
      }
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      vi.unstubAllEnvs();
    });

    it("publishes every HTTP proxy alias for registered Gateway processes", () => {
      expect(proxyEnv).toMatchObject({
        HTTPS_PROXY: proxyEnv.HTTP_PROXY,
        https_proxy: proxyEnv.HTTP_PROXY,
        http_proxy: proxyEnv.HTTP_PROXY,
        NODE_USE_ENV_PROXY: "1",
      });
    });

    it("routes a real lowercase-only client through the authenticated loopback proxy", async () => {
      const result = await curlThroughEnvironment({
        https_proxy: proxyEnv.https_proxy ?? "",
      });

      expect(result).toEqual({ code: 0, stderr: "", stdout: "200" });
      expect(originRequests.at(-1)).toBe("/curl-env");
      expect(auditEvents).toContainEqual(
        expect.objectContaining({ kind: "forwarded", host: "localhost" }),
      );
    });

    it("lets the exec launch environment replace an inherited lowercase route", async () => {
      publishSecretEgressProxy(proxy);
      try {
        const inherited = "http://127.0.0.1:1";
        const launchEnv = resolveExecLaunchEnv(
          { HTTPS_PROXY: inherited, https_proxy: inherited, NO_PROXY: "example.test" },
          false,
          proxy.registerProcess().env,
        );

        const result = await curlThroughEnvironment(launchEnv ?? {});

        expect(launchEnv?.NO_PROXY).toBe("example.test");
        expect(result).toEqual({ code: 0, stderr: "", stdout: "200" });
        expect(originRequests.at(-1)).toBe("/curl-env");
        expect(auditEvents).toContainEqual(
          expect.objectContaining({ kind: "forwarded", host: "localhost" }),
        );
      } finally {
        clearSecretEgressProxy(proxy);
      }
    });

    it("lets a real client prefer the registered lowercase alias", async () => {
      const result = await curlThroughEnvironment({
        HTTPS_PROXY: "http://127.0.0.1:1",
        https_proxy: proxyEnv.https_proxy ?? "",
      });

      expect(result).toEqual({ code: 0, stderr: "", stdout: "200" });
      expect(auditEvents).toContainEqual(
        expect.objectContaining({ kind: "forwarded", host: "localhost" }),
      );
    });

    it.each(["NO_PROXY", "no_proxy"] as const)(
      "preserves real client bypass through %s",
      async (bypassVariable) => {
        const result = await curlThroughEnvironment({
          https_proxy: proxyEnv.https_proxy ?? "",
          [bypassVariable]: "localhost",
        });

        expect(result).toEqual({ code: 0, stderr: "", stdout: "200" });
        expect(originRequests.at(-1)).toBe("/curl-env");
        expect(auditEvents).toEqual([]);
      },
    );

    it("refuses a real lowercase client after process revocation", async () => {
      const grant = proxy.registerProcess();
      const env = {
        https_proxy: grant.env.https_proxy ?? "",
      };
      grant.revoke();

      const result = await curlThroughEnvironment(env);

      expect(result.code).not.toBe(0);
      expect(result.stdout).not.toBe("200");
      expect(originRequests).toEqual([]);
      expect(auditEvents.at(-1)).toMatchObject({ kind: "refused" });
    });

    it("denies a real lowercase client outside the traffic allowlist", async () => {
      const restrictedProxy = await startSecretEgressProxyServer({
        caDir,
        allowedHosts: ["api.example.com"],
        onAudit: (event) => auditEvents.push(event),
      });
      proxies.push(restrictedProxy);
      const restrictedEnv = restrictedProxy.registerProcess().env;

      const result = await curlThroughEnvironment({
        https_proxy: restrictedEnv.https_proxy ?? "",
      });

      expect(result.code).not.toBe(0);
      expect(result.stdout).not.toBe("200");
      expect(originRequests).toEqual([]);
      expect(auditEvents.at(-1)).toMatchObject({
        kind: "refused",
        host: "localhost",
        reason: "host-not-allowed",
      });
    });
  },
);
