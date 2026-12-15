import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { observeOutboundHttpBodies } from "../infra/net/outbound-http-body-metrics.js";
import { fetchWithRuntimeDispatcher } from "../infra/net/runtime-fetch.js";
import { withModelTransportContext } from "../llm/model-transport-context.js";
import { ensureDebugProxyCa, generateLocalProxyLeaf } from "../proxy-capture/ca.js";
import {
  closeProviderTransportDispatcherPool,
  fetchWithProviderHttpGuard,
} from "./provider-transport-dispatcher-pool.js";

const collect = globalThis.gc;
assert.ok(collect);
const directory = await mkdtemp(path.join(tmpdir(), "openclaw-provider-tls-"));
const stopObserving = observeOutboundHttpBodies();
try {
  const ca = await ensureDebugProxyCa(directory);
  const cert = await generateLocalProxyLeaf({ certDir: directory, ca, hostname: "127.0.0.1" });
  setDefaultCACertificates([...getCACertificates(), await readFile(ca.certPath, "utf8")]);
  const server = createServer({ ...cert, keepAliveTimeout: 60_000 }, (request, response) => {
    if (request.url === "/upload") {
      request.pipe(response);
      return;
    }
    request.resume();
    response.end("fixture response");
  });
  let connections = 0;
  server.on("secureConnection", () => connections++);
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address() as AddressInfo;
    const url = `https://127.0.0.1:${address.port}`;
    const storage = new AsyncLocalStorage<object>();

    async function request(reused: boolean, turn?: object) {
      const result = await fetchWithProviderHttpGuard({
        url,
        policy: { allowPrivateNetwork: true },
        capture: false,
        ...(turn
          ? {
              fetchImpl: (input, init) => {
                assert.equal(storage.getStore(), turn);
                return fetchWithRuntimeDispatcher(input, init);
              },
            }
          : {}),
      });
      try {
        assert.equal(await result.response.text(), "fixture response");
        assert.equal(result.dispatcherReused, reused);
      } finally {
        await result.release();
      }
    }

    async function openConnection() {
      const turn = {};
      await storage.run(turn, async () => {
        await withModelTransportContext(
          { requestId: "fixture", onRateLimitWait: () => () => assert.ok(turn) },
          () => request(false, turn),
        );
        assert.equal(storage.getStore(), turn);
      });
      return new WeakRef(turn);
    }

    const turn = await openConnection();
    await setImmediate();
    await request(true);
    assert.equal(connections, 1, "the second request must reuse the TLS connection");
    for (let attempt = 0; attempt < 16; attempt++) {
      await setImmediate();
      collect();
      if (turn.deref() === undefined) {
        break;
      }
    }
    assert.equal(turn.deref(), undefined, "the open connection retained its first request context");
    await request(true);
    assert.equal(connections, 1, "the original connection must survive collection");

    const upload = {};
    await storage.run(upload, async () => {
      const init = {
        method: "POST",
        duplex: "half",
        body: new ReadableStream<Uint8Array>({
          type: "bytes",
          pull(controller) {
            assert.equal(storage.getStore(), upload, "stream upload lost its request context");
            controller.enqueue(new TextEncoder().encode("fixture upload"));
            controller.close();
          },
        }),
      };
      const result = await fetchWithProviderHttpGuard({
        url: `${url}/upload`,
        policy: { allowPrivateNetwork: true },
        capture: false,
        init,
      });
      try {
        assert.equal(await result.response.text(), "fixture upload");
        assert.equal(result.dispatcherReused, undefined);
      } finally {
        await result.release();
      }
    });
  } finally {
    await closeProviderTransportDispatcherPool();
    server.close();
    server.closeAllConnections();
  }
} finally {
  stopObserving();
  await rm(directory, { recursive: true, force: true });
}
