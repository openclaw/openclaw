import { execFile } from "node:child_process";
import { once } from "node:events";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import { fetchWithProviderHttpGuard } from "../plugin-sdk/provider-http.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { hasProviderTransportDispatcherPool } from "./provider-runtime-lifecycle.js";
import { closeProviderTransportDispatcherPool } from "./provider-transport-dispatcher-pool.js";

afterEach(async () => {
  await closeProviderTransportDispatcherPool();
  vi.unstubAllEnvs();
});

it.skipIf(!resolveSystemBin("openssl"))(
  "releases a settled request while its TLS connection remains reusable",
  async () => {
    const nodeLoader = process.versions.bun ? [] : ["--import", "./scripts/tsx.mjs"];
    await promisify(execFile)(
      process.execPath,
      [
        "--expose-gc",
        ...nodeLoader,
        fileURLToPath(
          new URL("./provider-transport-dispatcher-pool.test-support.ts", import.meta.url),
        ),
      ],
      { timeout: 15_000 },
    );
  },
  20_000,
);

it("keeps request credentials separate and closes reused sockets at host shutdown", async () => {
  vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "0");
  vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "0");
  const sockets = new Set<Socket>();
  const closed: Promise<unknown>[] = [];
  await withServer(
    (request, response) => {
      if (!sockets.has(request.socket)) {
        sockets.add(request.socket);
        closed.push(once(request.socket, "close"));
      }
      request.resume();
      response.end(request.headers.authorization ?? "");
    },
    async (baseUrl) => {
      const request = async (credential: string) => {
        const result = await fetchWithProviderHttpGuard({
          url: baseUrl,
          policy: { allowPrivateNetwork: true },
          init: { headers: { Authorization: `Bearer ${credential}` } },
        });
        try {
          expect(await result.response.text()).toBe(`Bearer ${credential}`);
          return result.dispatcherReused;
        } finally {
          await result.release();
        }
      };

      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(await request(`synthetic-key-${attempt}`)).toBe(attempt > 0);
      }
      expect(sockets.size).toBeLessThan(5);

      const closing = closeProviderTransportDispatcherPool();
      const duringClosing = request("synthetic-key-during-shutdown");
      const [, reusedDuringClosing] = await Promise.all([closing, duringClosing]);
      expect(reusedDuringClosing).toBeUndefined();
      expect(hasProviderTransportDispatcherPool()).toBe(false);
      await Promise.all(closed);
      const previousConnections = sockets.size;
      expect(await request("synthetic-key-after-restart")).toBe(false);
      expect(sockets.size).toBe(previousConnections + 1);
    },
  );
});

it("closes unfinished provider streams and lets the client exit while an independent request completes", async () => {
  const providerSockets = new Map<Socket, Promise<void>>();
  const events: string[] = [];
  await withServer(
    (request, response) => {
      events.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (request.url === "/provider") {
        providerSockets.set(
          request.socket,
          new Promise<void>((resolve) => {
            request.socket.once("close", () => {
              events.push("provider socket closed");
              resolve();
            });
          }),
        );
        response.write("data: provider\n\n");
      } else {
        response.once("finish", () => events.push("independent response finished"));
        response.write("data: waiting\n\n");
        void Promise.all(providerSockets.values()).then(() => response.end("data: survived\n\n"));
      }
    },
    async (baseUrl) => {
      const providerUrl = new URL("./provider-transport-dispatcher-pool.ts", import.meta.url).href;
      const guardUrl = new URL("../infra/net/fetch-guard.ts", import.meta.url).href;
      const args = createNodeEvalArgs(
        `
          import assert from "node:assert/strict";
          import { fetchWithProviderHttpGuard, closeProviderTransportDispatcherPool } from ${JSON.stringify(providerUrl)};
          import { fetchWithSsrFGuard } from ${JSON.stringify(guardUrl)};
          const options = { policy: { allowPrivateNetwork: true } };
          const baseUrl = process.argv[1];
          const readers = await Promise.all(Array.from({ length: 2 }, async () => {
            const provider = await fetchWithProviderHttpGuard({ ...options, url: baseUrl + "/provider" });
            const reader = provider.response.body.getReader();
            assert.equal((await reader.read()).done, false);
            return reader;
          }));
          const sibling = await fetchWithSsrFGuard({ ...options, url: baseUrl + "/independent" });
          await closeProviderTransportDispatcherPool();
          assert.equal(await sibling.response.text(), "data: waiting\\n\\ndata: survived\\n\\n");
          await Promise.all(readers.map((reader) => assert.rejects(reader.read())));
          await sibling.release();
          console.log("provider sockets closed; sibling completed");
        `,
        { imports: ["tsx/esm"] },
      );
      const { stdout } = await promisify(execFile)(resolveTestNodeExecPath(), [...args, baseUrl], {
        env: { ...process.env, OPENCLAW_DEBUG_PROXY_ENABLED: "0", OPENCLAW_PROXY_ACTIVE: "0" },
        timeout: 20_000,
      });
      expect(stdout.trim()).toBe("provider sockets closed; sibling completed");
      expect(events).toEqual([
        "/provider",
        "/provider",
        "/independent",
        "provider socket closed",
        "provider socket closed",
        "independent response finished",
      ]);
      expect(providerSockets.size).toBe(2);
    },
  );
}, 30_000);
