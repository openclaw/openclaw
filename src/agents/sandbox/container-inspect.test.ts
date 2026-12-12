import { once } from "node:events";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { expect, test } from "vitest";
import { startProxy } from "../../infra/net/proxy/proxy-lifecycle.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { dockerSandboxIsStopped } from "./container-inspect.js";

const CONTAINER_ID = "a".repeat(64);

async function withDockerSocket(
  state: { Running: boolean; Paused: boolean; Pid: number },
  run: (endpoint: string, requests: string[]) => Promise<void>,
) {
  await withTestDir({ prefix: "openclaw-docker-inspect-" }, async (directory) => {
    const socketPath = path.join(directory, "docker.sock");
    const requests: string[] = [];
    const server: Server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Id: CONTAINER_ID, State: state }));
    });
    server.listen(socketPath);
    await once(server, "listening");
    try {
      await run(`unix://${socketPath}`, requests);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
}

test("inspects a Docker Unix socket endpoint while a managed proxy owns the global agent", async () => {
  await withDockerSocket({ Running: false, Paused: false, Pid: 0 }, async (endpoint, requests) => {
    const proxy = await startProxy({ proxyUrl: "http://127.0.0.1:1" });
    expect(proxy).not.toBeNull();
    try {
      // Warm cron trigger evaluations repeat this check; every one must reach the socket.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          dockerSandboxIsStopped(
            DOCKER_SANDBOX_ENGINE,
            CONTAINER_ID,
            new AbortController().signal,
            endpoint,
          ),
        ).resolves.toBe(true);
      }
    } finally {
      await proxy?.stop();
    }
    expect(requests).toEqual([
      `GET /containers/${CONTAINER_ID}/json`,
      `GET /containers/${CONTAINER_ID}/json`,
    ]);
  });
});

test("reports a running sandbox through the Docker Unix socket without a proxy", async () => {
  await withDockerSocket(
    { Running: true, Paused: false, Pid: 4242 },
    async (endpoint, requests) => {
      await expect(
        dockerSandboxIsStopped(
          DOCKER_SANDBOX_ENGINE,
          CONTAINER_ID,
          new AbortController().signal,
          endpoint,
        ),
      ).resolves.toBe(false);
      expect(requests).toEqual([`GET /containers/${CONTAINER_ID}/json`]);
    },
  );
});

test("keeps aborting a Docker Unix socket inspection through its signal", async () => {
  await withDockerSocket({ Running: false, Paused: false, Pid: 0 }, async (endpoint) => {
    const proxy = await startProxy({ proxyUrl: "http://127.0.0.1:1" });
    try {
      const controller = new AbortController();
      controller.abort(new Error("evaluation cancelled"));
      await expect(
        dockerSandboxIsStopped(DOCKER_SANDBOX_ENGINE, CONTAINER_ID, controller.signal, endpoint),
      ).rejects.toThrow();
    } finally {
      await proxy?.stop();
    }
  });
});
