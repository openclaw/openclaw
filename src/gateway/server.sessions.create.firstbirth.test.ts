import fs from "node:fs/promises";
import path from "node:path";
import type { WorkerOptions } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test, vi } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { withWorkerPreload } from "../../test/helpers/runtime-preload.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import * as sessionReaders from "../config/sessions/session-transcript-worker-resources.js";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { hasSqliteDatabaseSchemaAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { openOpenClawAgentSqliteWorkerStoreV2 } from "../state/openclaw-agent-worker-store.js";
import { agentWorkerStoreFixtureEntrypoint } from "../state/openclaw-agent-worker-store.runtime.test-support.js";
import type { AgentWorkerFixtureOperations } from "../state/openclaw-agent-worker-store.test-support.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import { onceMessage, type rpcReq, testState } from "./test-helpers.js";

function createSchemaInstallationGate() {
  const control = new Int32Array(new SharedArrayBuffer(8));
  const target = new SharedArrayBuffer(4100);
  let entered = createDeferred();
  const preload = `
    import { DatabaseSync } from "node:sqlite";
    import { parentPort, workerData } from "node:worker_threads";
    const control = new Int32Array(workerData.schemaControl);
    const target = workerData.schemaTarget;
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      const result = exec.call(this, sql);
      if (/^PRAGMA user_version\\s*=\\s*\\d+;?$/i.test(sql.trim()) &&
          this.location() === Buffer.from(target).toString("utf8", 4, 4 + Atomics.load(new Int32Array(target, 0, 1), 0)) &&
          Atomics.compareExchange(control, 0, 0, 1) === 0) {
        parentPort.postMessage({ type: "test-schema-installation" });
        Atomics.wait(control, 1, 0);
      }
      return result;
    };
  `;
  return {
    get entered() {
      return entered.promise;
    },
    arm(pathname: string) {
      const bytes = Buffer.from(pathname);
      if (bytes.length > target.byteLength - 4) {
        throw new Error("Schema gate path exceeds the fixture buffer");
      }
      new Uint8Array(target, 4).set(bytes);
      Atomics.store(new Int32Array(target, 0, 1), 0, bytes.length);
      Atomics.store(control, 0, 0);
      Atomics.store(control, 1, 0);
      entered = createDeferred();
    },
    release() {
      Atomics.store(control, 1, 1);
      Atomics.notify(control, 1);
    },
    options(options?: WorkerOptions) {
      return withWorkerPreload(options, preload, {
        schemaControl: control.buffer,
        schemaTarget: target,
      });
    },
    message(message: unknown) {
      if (!isRecord(message) || message.type !== "test-schema-installation") {
        return false;
      }
      entered.resolve();
      return true;
    },
  };
}

const worker = vi.hoisted(() => ({
  gate: undefined as ReturnType<typeof createSchemaInstallationGate> | undefined,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      private readonly gate: typeof worker.gate;

      constructor(filename: string | URL, options?: WorkerOptions) {
        const gate = worker.gate;
        super(filename, gate?.options(options) ?? options);
        this.gate = gate;
      }

      override emit(event: string | symbol, ...args: unknown[]): boolean {
        return event === "message" && this.gate?.message(args[0])
          ? true
          : super.emit(event, ...args);
      }
    },
  };
});

worker.gate = createSchemaInstallationGate();
const { openClient } = setupSessionCreateTestHarness();
type CreateSessionReply = Awaited<ReturnType<typeof rpcReq<{ key: string; sessionId: string }>>>;

test.for(["new database", "interrupted empty database"])(
  "sessions.create joins canonical schema birth for %s",
  async (scenario, { signal }) => {
    const beforeSettlement = <T>(
      gate: PromiseLike<T>,
      work: PromiseLike<unknown>,
      message: string,
    ) => withinTest(awaitGateBeforeSettlement(gate, work, message), signal);
    const agentId = scenario === "new database" ? "firstbirth-new" : "firstbirth-interrupted";
    const stateDir = resolveStateDir();
    const storeAt = (id: string) => path.join(stateDir, "agents", id, "sessions", "sessions.json");
    const storePath = storeAt(agentId);
    const databaseAt = (root: string) =>
      path.join(root, "agents", agentId, "agent", "openclaw-agent.sqlite");
    const configuredDatabasePath = databaseAt(stateDir);
    const databasePath = databaseAt(await fs.realpath(stateDir));
    const { ws } = await openClient();
    testState.sessionStorePath = storeAt("{agentId}");
    testState.agentsConfig = { ownership: "explicit", entries: { main: {}, [agentId]: {} } };
    setRuntimeConfigSnapshot(loadGatewayTestConfig());
    if (scenario === "interrupted empty database") {
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      await fs.writeFile(databasePath, "");
    }

    const gate = worker.gate!;
    gate.arm(databasePath);
    const nativeWorker = await openOpenClawAgentSqliteWorkerStoreV2<AgentWorkerFixtureOperations>(
      { agentId, path: databasePath },
      { version: 2, assertCurrent() {} },
      { moduleUrl: resolveRuntimeWorkerUrl(agentWorkerStoreFixtureEntrypoint), input: undefined },
    );
    const opening =
      scenario === "new database"
        ? nativeWorker.prepare()
        : nativeWorker
            .execute({ type: "inspect", input: "wal_autocheckpoint" }, () => {})
            .then(() => {});
    const discovery = createDeferred<{
      candidates: Parameters<typeof sessionReaders.withSessionHistoryWorkerReadCandidates>[0];
      dispatched: number;
    }>();
    let observeDiscovery = false;
    const run = vi.spyOn(sessionReaders.sessionStoreLane.pool, "run");
    const original = sessionReaders.withSessionHistoryWorkerReadCandidates;
    const readCandidates = vi
      .spyOn(sessionReaders, "withSessionHistoryWorkerReadCandidates")
      .mockImplementation((candidates, operation, lane, requestSignal) => {
        const observe =
          observeDiscovery &&
          lane === sessionReaders.sessionStoreLane &&
          candidates.some((candidate) => candidate.physicalPath === databasePath);
        return original(
          candidates,
          (scope) =>
            operation({
              ...scope,
              readTargetInventory(request) {
                const before = run.mock.calls.length;
                const result = scope.readTargetInventory(request);
                if (observe) {
                  discovery.resolve({ candidates, dispatched: run.mock.calls.length - before });
                }
                return result;
              },
            }),
          lane,
          requestSignal,
        );
      });
    let creating: Promise<CreateSessionReply> | undefined;
    try {
      await beforeSettlement(
        gate.entered,
        opening,
        "Agent schema creation did not reach its installation gate",
      );
      const key = `agent:${agentId}:dashboard:first-birth`;
      observeDiscovery = true;
      const request = {
        type: "req",
        id: "first-birth",
        method: "sessions.create",
        params: { agentId, key },
      };
      creating = onceMessage<CreateSessionReply>(
        ws,
        (response) => response.type === "res" && response.id === request.id,
      );
      ws.send(JSON.stringify(request));
      const observed = await beforeSettlement(
        discovery.promise,
        creating,
        "sessions.create settled without discovering its physical store",
      );
      gate.release();
      await withinTest(opening, signal);
      expect(hasSqliteDatabaseSchemaAdmissionForPath(databasePath)).toBe(true);
      const result = await withinTest(creating, signal);
      expect(observed.candidates).toEqual([
        {
          path: configuredDatabasePath,
          physicalPath: databasePath,
          identity: undefined,
          scope: undefined,
        },
      ]);
      expect(result).toMatchObject({ ok: true, payload: { key, sessionId: expect.any(String) } });
      expect(observed.dispatched, "Discovery must wait for the canonical agent schema").toBe(0);
      expect(result.payload?.sessionId).toBeTruthy();
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId,
        storePath,
        sessionKey: key,
        projection: "full",
      });
      expect(entry?.sessionId).toBe(result.payload?.sessionId);
    } finally {
      gate.release();
      await Promise.allSettled([opening, creating]);
      await nativeWorker.close();
      readCandidates.mockRestore();
      run.mockRestore();
      await closeGatewayTestWebSocket(ws);
    }
  },
);
