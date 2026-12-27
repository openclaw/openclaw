import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closePluginGateway,
  configurePluginGateway,
  installInstanceBindingConfigIo,
  observePostReadyStartupMaintenance,
  reloadPlugin,
  startPluginGateway,
  writeJson,
  type PluginSocket,
} from "./server-plugins.lifecycle.test-support.js";
import { connectWebchatClient, installGatewayTestHooks, rpcReq } from "./test-helpers.server.js";

vi.doUnmock("../plugins/loader.js");
installGatewayTestHooks({ scope: "suite" });
installInstanceBindingConfigIo();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it(
  "reports SQLite worker code freshness after a canonical file URL reload",
  { timeout: 120_000 },
  async () => {
    const root = tempDirs.make("openclaw-sqlite-reload-");
    const bundled = path.join(root, "bundled");
    await fs.mkdir(bundled);
    const ids = ["worker-keeper", "worker-probe"];
    for (const id of ids) {
      const dir = path.join(root, id);
      await fs.mkdir(dir);
      await writeJson(path.join(dir, "package.json"), {
        name: id,
        type: "module",
        openclaw: { extensions: ["./index.js"] },
      });
      await writeJson(path.join(dir, "openclaw.plugin.json"), {
        id,
        activation: { onStartup: true },
        configSchema: { type: "object" },
      });
      await fs.writeFile(
        path.join(dir, "index.js"),
        `
import { openSqliteWorkerStore } from "openclaw/plugin-sdk/sqlite-runtime";
import { pathToFileURL } from "node:url";
export default { id: ${JSON.stringify(id)}, register(api) {
  const stores = [];
  api.registerService({ id: ${JSON.stringify(id)}, start() {}, async stop() {
    await Promise.all(stores.splice(0).map(store => store.close()));
  }});
  api.registerGatewayMethod(${JSON.stringify(id + ".probe")}, async ({ respond }) => {
    if (!stores.length) {
      for (let i = 0; i < ${id === "worker-keeper" ? 2 : 1}; i++) {
        stores.push(await openSqliteWorkerStore({
          moduleUrl: pathToFileURL(api.pluginConfig.workerPath),
          databasePath: ${JSON.stringify(path.join(root, id))} + i + ".sqlite",
          input: undefined,
        }));
      }
    }
    respond(true, await Promise.all(stores.map(store => store.execute({ type: "probe", input: undefined }))));
  }, { scope: "operator.read" });
}};
`,
      );
    }
    const worker = (version: string) => `
import { DatabaseSync } from "node:sqlite";
import { threadId } from "node:worker_threads";
export function createSqliteWorkerBackend(_input, { databasePath }) {
  const db = new DatabaseSync(databasePath);
  return {
    execute() { return { version: ${JSON.stringify(version)}, threadId, pid: process.pid, value: db.prepare("SELECT 1 AS value").get().value }; },
    close() { db.close(); },
  };
}
`;
    const workerFile = path.join(root, "worker-probe", "store.worker.mjs");
    await fs.writeFile(path.join(root, "worker-keeper", "store.worker.mjs"), worker("keeper"));
    await fs.writeFile(workerFile, worker("old"));
    await writeJson(configurePluginGateway(bundled), {
      plugins: {
        allow: ids,
        load: { paths: ids.map((id) => path.join(root, id)) },
        entries: Object.fromEntries(
          ids.map((id) => [
            id,
            { enabled: true, config: { workerPath: path.join(root, id, "store.worker.mjs") } },
          ]),
        ),
        slots: { memory: "none" },
      },
    });
    const maintenance = await observePostReadyStartupMaintenance();
    const { server, port } = await startPluginGateway({});
    let socket: PluginSocket | undefined;
    try {
      await server.startupSettled;
      await maintenance.settled;
      const connected = await connectWebchatClient({ port, scopes: ["operator.admin"] });
      socket = connected;
      const probe = async (id: string) => {
        const result = await rpcReq(connected, id + ".probe", {});
        expect(result.ok, result.error?.message).toBe(true);
        return result.payload;
      };
      const keeper = await probe("worker-keeper");
      const before = await probe("worker-probe");
      expect(before).toEqual([expect.objectContaining({ version: "old", value: 1 })]);
      await fs.writeFile(workerFile, worker("new"));
      const reload = await reloadPlugin(connected, "worker-probe");
      expect(reload.ok, reload.error?.message).toBe(true);
      const after = await probe("worker-probe");
      expect(await probe("worker-keeper")).toEqual(keeper);
      if (!reload.payload?.restartRequired) {
        expect(after).toEqual([expect.objectContaining({ version: "new", value: 1 })]);
      }
    } finally {
      await closePluginGateway(server, socket);
    }
  },
);
