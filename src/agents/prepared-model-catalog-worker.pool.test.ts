import fs from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  captureRetainedNativeWorkerSource,
  closeDefaultRetainedNativeWorkerSource,
} from "../infra/worker-native-lifecycle.js";
import * as spawnBroker from "../process/spawn-broker/host.js";
import { SpawnBrokerError } from "../process/spawn-broker/protocol.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { CatalogWorkerTaskPool } from "./prepared-model-catalog-worker.pool.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDefaultRetainedNativeWorkerSource();
});

it.for([
  { mode: "close", message: /synthetic close/ },
  { mode: "deadline", message: /deadline|timed out/i },
  { mode: "factory", message: /synthetic catalog capture refusal/ },
  { mode: "socket", message: /synthetic catalog socket refusal/ },
])(
  "joins catalog root preparation after %s without invoking the cancelled input",
  async ({ mode, message }, { signal }) => {
    await withOpenClawTestState({ label: "catalog-root-preparation" }, async (state) => {
      const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
      const create = source.captureIndependentResource.bind(source);
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      vi.spyOn(source, "captureIndependentResource").mockImplementation(async (...args) => {
        entered.resolve();
        if (mode === "socket") {
          vi.spyOn(Socket.prototype, "connect").mockImplementationOnce(() => {
            throw new Error("synthetic catalog socket refusal");
          });
          return create(...args);
        }
        if (mode === "factory") {
          return create(
            new URL(
              `data:text/javascript,${encodeURIComponent(
                'export function createNativeWorkerResource() { throw new Error("synthetic catalog capture refusal"); }',
              )}`,
            ),
          );
        }
        await resume.promise;
        return create(...args);
      });
      const closed = vi.fn();
      const pool = new CatalogWorkerTaskPool(state.env, () => {}, undefined, closed);
      const input = vi.fn((): never => {
        throw new Error("Cancelled catalog input executed");
      });
      const settled = expect(
        pool.run(input, { timeoutMs: mode === "deadline" ? 50 : 30_000 }),
      ).rejects.toThrow(message);
      try {
        await withinTest(entered.promise, signal);
        if (mode === "close") {
          void pool.close(new Error("synthetic close during preparation")).catch(() => {});
        }
        await withinTest(settled, signal);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(pool.isClosed).toBe(true);
      } finally {
        resume.resolve();
        await pool.close();
      }
      expect(input).not.toHaveBeenCalled();
      if (mode === "close" || mode === "deadline") {
        expect(await fs.readdir(path.join(state.stateDir, "tmp", "plugin-captures"))).toEqual([]);
      }
      expect(await source.retireIdleBroker()).toBe(true);
    });
  },
);

it("retires a failed catalog broker before another request without retrying transport failures", async () => {
  await withOpenClawTestState({ label: "catalog-broker-endpoint" }, async (state) => {
    const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
    const failure = (syscall: string, code: string) =>
      new SpawnBrokerError("Spawn broker failed before readiness", {
        cause: Object.assign(new Error(syscall), { syscall, code }),
      });
    const missing = failure("mkdir", "ENOENT");
    const denied = failure("listen", "EPERM");
    const disconnected = failure("connect", "EPERM");
    const acquire = vi
      .spyOn(source, "captureIndependentResource")
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(disconnected);
    const retire = vi.spyOn(source, "retireIdleBroker");
    const closed = vi.fn();
    const pool = new CatalogWorkerTaskPool(state.env, () => {}, undefined, closed);
    const input = vi.fn((): never => {
      throw new Error("Catalog input executed before capture preparation");
    });
    try {
      for (const [index, error] of [missing, denied].entries()) {
        await expect(pool.run(input, { timeoutMs: 30_000 })).rejects.toBe(error);
        expect(pool.isClosed).toBe(false);
        expect(acquire).toHaveBeenCalledTimes(index + 1);
        expect(retire).toHaveBeenCalledTimes(index + 1);
      }
      await expect(pool.run(input, { timeoutMs: 30_000 })).rejects.toBe(disconnected);
      expect(closed).toHaveBeenCalledExactlyOnceWith(disconnected);
      expect(retire).toHaveBeenCalledTimes(2);
      expect(input).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  });
});

it.skipIf(process.platform === "win32")(
  "replaces a failed catalog broker after reporting a shutdown error",
  async () => {
    await withOpenClawTestState({ label: "catalog-broker-shutdown" }, async (state) => {
      const missing = path.join(tempDirs.make("oc-br-", "/tmp"), "missing");
      const shutdown = new Error("broker shutdown diagnostic");
      const create = spawnBroker.createAttachmentBrokerHost;
      const factory = vi
        .spyOn(spawnBroker, "createAttachmentBrokerHost")
        .mockImplementationOnce((url) => {
          const host = create(url);
          const close = host.close.bind(host);
          vi.spyOn(host, "close").mockImplementationOnce(async () => {
            await close();
            throw shutdown;
          });
          return host;
        });
      const pool = new CatalogWorkerTaskPool(state.env, () => {});
      const run = () =>
        withEnvAsync({ TMPDIR: missing }, () =>
          pool.run(
            () => {
              throw new Error("Unexpected catalog input");
            },
            { timeoutMs: 30_000 },
          ),
        );
      const refusal = {
        code: "ERR_SPAWN_BROKER_UNAVAILABLE",
        cause: { syscall: "mkdir", code: "ENOENT" },
      };
      try {
        await expect(run()).rejects.toMatchObject({ errors: [refusal, shutdown] });
        await expect(run()).rejects.toMatchObject(refusal);
        expect(factory).toHaveBeenCalledTimes(2);
        expect(factory.mock.results[1]?.value).not.toBe(factory.mock.results[0]?.value);
        expect(pool.isClosed).toBe(false);
      } finally {
        await pool.close();
      }
    });
  },
);
