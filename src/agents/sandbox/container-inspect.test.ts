import { once } from "node:events";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { dockerSandboxIsStopped } from "./container-inspect.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32")(
  "inspects a stopped Docker sandbox over its Unix socket with a managed proxy agent installed",
  async () => {
    const socket = path.join(tempDirs.make("docker-inspect-"), "docker.sock");
    await using daemon = http.createServer((request, response) => {
      if (request.method !== "GET" || request.url !== "/containers/sandbox-id/json") {
        response.writeHead(404).end();
        return;
      }
      response.end(JSON.stringify({ State: { Running: false, Paused: false, Pid: 0 } }));
    });
    await once(daemon.listen(socket), "listening");

    // Like Proxyline, this agent cannot be constructed without options.
    class ManagedProxyAgent extends http.Agent {
      constructor({ defaultProtocol }: { defaultProtocol: string }) {
        super({ protocol: defaultProtocol });
      }
    }
    const originalAgent = http.globalAgent;
    const proxyAgent = new ManagedProxyAgent({ defaultProtocol: "http:" });
    http.globalAgent = proxyAgent;
    try {
      await expect(
        dockerSandboxIsStopped(
          DOCKER_SANDBOX_ENGINE,
          "sandbox-id",
          new AbortController().signal,
          `unix://${socket}`,
        ),
      ).resolves.toBe(true);
    } finally {
      http.globalAgent = originalAgent;
      proxyAgent.destroy();
    }
  },
);
