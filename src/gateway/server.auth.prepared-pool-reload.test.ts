import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { NodeWorkerBundleInstaller } from "../node-host/node-worker-bundle-installer.js";
import { buildBundleFixture } from "../node-host/node-worker-bundle-installer.test-support.js";
import type { NodeWorkerBundleInstallInput } from "../worker/node-bundle-install-protocol.js";
import type { NodeWorkerSupervisorTransport } from "./node-registry-private.js";
import * as connectionState from "./server-connection-state.js";
import * as httpTransport from "./server-runtime-state.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  openWs,
  withGatewayServer,
} from "./server.auth.test-helpers.js";
import * as humanPresence from "./server/client-human-presence.js";
import { createArtifactTransferHttpCallback } from "./worker-environments/artifact-transfer-http.js";
import { createGatewayNodeWorkerBundleInstaller } from "./worker-environments/node-worker-bundle-installer.js";
import { createNodeWorkerBundleTransferService } from "./worker-environments/node-worker-bundle-transfer-service.js";
import { createNodeWorkerBundleTestNode } from "./worker-environments/node-worker-bundle.test-support.js";
import type { PreparedPoolPresenceDemand } from "./worker-environments/prepared-pool-presence.types.js";
import {
  PRESENCE_REPOSITORY,
  usePreparedPoolFixture,
} from "./worker-environments/prepared-pool.test-support.js";

installGatewayTestHooks({ scope: "suite" });
const f = usePreparedPoolFixture();

it("finishes a presence-admitted reserve bundle transfer across a Control UI reload", async () => {
  const { archive, input } = await buildBundleFixture(f.root, {
    workerSource: `/*${randomBytes(128 * 1024).toString("hex")}*/\nexport {};\n`,
  });
  const tarballPath = path.join(f.root, "bundle.tgz");
  await fs.writeFile(tarballPath, archive);
  const transfer = createNodeWorkerBundleTransferService();
  const held = f.gate();
  const resumed = f.gate();
  const openFile = transfer.openFile.bind(transfer);
  vi.spyOn(transfer, "openFile").mockImplementation(async (authorization) => {
    const file = await openFile(authorization);
    if (file) {
      const createReadStream = file.handle.createReadStream.bind(file.handle);
      vi.spyOn(file.handle, "createReadStream").mockImplementation((options) => {
        const stream = createReadStream(options);
        let chunks = 0;
        stream.on("data", () => {
          const gate = ++chunks === 1 ? held : chunks === 2 ? resumed : undefined;
          if (gate) {
            stream.pause();
            gate.entered.resolve();
            void gate.release.promise.then(() => stream.resume());
          }
        });
        return stream;
      });
    }
    return file;
  });
  const callback = createArtifactTransferHttpCallback(transfer);
  const createHttp = httpTransport.createGatewayHttpTransport;
  using http = vi.spyOn(httpTransport, "createGatewayHttpTransport");
  http.mockImplementation((options) =>
    createHttp({ ...options, handleNodeWorkerBundleTransferRequest: callback }),
  );
  using connections = vi.spyOn(connectionState, "createGatewayConnectionState");
  const startPresence = humanPresence.startWorkerHumanPresence;
  using startupPresence = vi.spyOn(humanPresence, "startWorkerHumanPresence");
  startupPresence.mockResolvedValue(undefined);
  const interrupted = vi.fn();
  const warn = vi.fn();
  const sidecars: Array<{ stop: () => void }> = [];
  let demand: PreparedPoolPresenceDemand | undefined;
  let preparation: Promise<void> = Promise.resolve();
  let absent = () => {};
  try {
    await withGatewayServer(async ({ port }) => {
      const clients = connections.mock.results.at(-1)!.value.clients;
      const node = createNodeWorkerBundleTestNode();
      const installer = new NodeWorkerBundleInstaller({ root: path.join(f.root, "node-host") });
      const transport: NodeWorkerSupervisorTransport = {
        hasCurrentRunner: () => true,
        isCurrent: () => true,
        listCurrentNodes: async () => [node],
        getCurrentNode: async () => node,
        invoke: async ({ params, signal }) => ({
          ok: true,
          payload: await installer.ensure({
            input: params as NodeWorkerBundleInstallInput,
            gatewayUrl: `ws://127.0.0.1:${port}`,
            signal,
          }),
        }),
      };
      const install = createGatewayNodeWorkerBundleInstaller({
        gatewayNamespace: "reload-reserve",
        transfer,
        getTransport: () => transport,
        log: { info: () => {}, warn: interrupted },
      });
      const pool = f.pool({
        warn,
        prepareIntent: async () => ({
          providerId: f.provider.id,
          profileSnapshot: f.profile(undefined, undefined, undefined, PRESENCE_REPOSITORY),
        }),
        resolveHumanPresenceDemand: () => ({
          profileId: "development",
          executionMode: "worker-turn",
          repository: { agentId: "main", url: PRESENCE_REPOSITORY.source.url, ref: "main" },
        }),
        presenceDemandStore: {
          read: async () => demand,
          write: async (value, assertCurrent) => {
            assertCurrent();
            demand = value ?? undefined;
            return demand;
          },
        },
        reconcile: async (record, signal, assertCurrent) => {
          assertCurrent();
          if (record.state !== "requested") {
            return;
          }
          await install({
            reason: "provision",
            environmentId: record.environmentId,
            deviceId: node.nodeId,
            prewarm: false,
            artifact: {
              install: "bundle",
              ...input.build,
              tarballPath,
              tarballBytes: archive.length,
              tarballSha256: input.archive.sha256,
            },
            signal,
            assertCurrent,
          });
          await f.ready(record);
        },
      });
      await startPresence({
        clients,
        service: {
          setHumanPresence: (present) => {
            if (!present) {
              absent();
            }
            preparation = pool.setHumanPresence(present);
            f.operations.add(preparation);
            return preparation;
          },
        },
        log: { warn },
        registerSidecar: (sidecar) => sidecars.push(sidecar),
      });
      const origin = `http://127.0.0.1:${port}`;
      const deviceIdentityPath = path.join(f.root, "browser", "client", "credentials.sqlite");
      const connect = async () => {
        const ws = await openWs(port, { origin });
        expect(
          await connectReq(ws, {
            client: CONTROL_UI_CLIENT,
            browserOrigin: origin,
            deviceIdentityPath,
            prePairDevice: true,
          }),
        ).toMatchObject({ ok: true });
        return ws;
      };
      const browser = await connect();
      try {
        await awaitGateBeforeSettlement(held.entered.promise, preparation, "No bundle transfer");
        const departed = new Promise<void>((resolve) => {
          absent = resolve;
        });
        const closed = once(browser, "close");
        browser.close(1001, "page reload");
        await Promise.all([closed, departed]);
        const reserve = f.reserves()[0]!;
        held.release.resolve();
        await awaitGateBeforeSettlement(
          resumed.entered.promise,
          preparation,
          "No resumed transfer",
        );
        const reconnected = await connect();
        resumed.release.resolve();
        await preparation;
        reconnected.close();
        expect(interrupted).not.toHaveBeenCalled();
        expect(f.store.get(reserve.environmentId)?.state).toBe("ready");
        expect(f.reserves()).toHaveLength(1);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        held.release.resolve();
        resumed.release.resolve();
        browser.close();
      }
    });
  } finally {
    held.release.resolve();
    resumed.release.resolve();
    sidecars.forEach((sidecar) => sidecar.stop());
    await Promise.allSettled(f.operations);
    transfer.closeAll();
  }
});
