import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import * as postgres from "./postgres-sync/pool.js";
import { createWorkerTaskHost } from "./worker-task-host.js";
import type { WorkerTaskContext } from "./worker-task-transport.js";

it("names the failed usage operation without reading caller-controlled labels or getters", () => {
  const describe = createWorkerTaskHost().describeTask!;
  const url = new URL("file:///workers/session-transcript.worker.js");
  const input = (kind: string) => ({ kind: "usage-cost", operation: { kind } });
  expect(describe(url, input("overview"))).toBe("sessionTranscript.usage-cost.overview");
  expect(describe(url, input("refresh"))).toBe("sessionTranscript.usage-cost.refresh");
  expect(describe(url, input("private-session-id"))).toBe("sessionTranscript.usage-cost");
  const getter = () => {
    throw new Error("diagnostics invoked an input getter");
  };
  expect(describe(url, Object.defineProperty(input("refresh"), "operation", { get: getter }))).toBe(
    "sessionTranscript.usage-cost",
  );
  const operation = Object.defineProperty({}, "kind", { get: getter });
  expect(describe(url, { kind: "usage-cost", operation })).toBe("sessionTranscript.usage-cost");
  expect(describe(new URL("file:///workers/custom.worker.js"), input("overview"))).toBe(
    "extension.usage-cost",
  );
});

it.each(["warm", "admission", "postgres"] as const)(
  "delivers %s context ports in order without copying warm transfer lists",
  async (kind) => {
    const transport = new MessageChannel();
    const channels = Array.from(
      { length: kind === "warm" ? 0 : kind === "postgres" ? 5 : 1 },
      () => new MessageChannel(),
    );
    const context: WorkerTaskContext = {
      deletedAgentDatabaseFences: [],
      databaseAdmissionPort: channels[0]?.port1,
      postgresPool:
        kind === "postgres"
          ? {
              allocation: new SharedArrayBuffer(4),
              services: channels.slice(1).map(({ port1 }) => ({
                port: port1,
                signal: new SharedArrayBuffer(8),
              })),
            }
          : undefined,
    };
    const prepare = vi.spyOn(postgres, "postgresPoolTransferList");
    let received: WorkerTaskContext | undefined;
    try {
      const transfers = createWorkerTaskHost().taskContextTransferList!(context);
      if (kind === "warm") {
        expect(transfers === prepare.mock.results[0]?.value).toBe(true);
      }
      expect(transfers).toEqual(channels.map(({ port1 }) => port1));
      expect(context.postgresPool?.services.length ?? 0).toBe(kind === "postgres" ? 4 : 0);
      const delivery = once(transport.port2, "message");
      transport.port1.postMessage(context, [...transfers]);
      [received] = await delivery;
      const ports = [
        received?.databaseAdmissionPort,
        ...(received?.postgresPool?.services.map(({ port }) => port) ?? []),
      ].filter((port) => port !== undefined);
      await Promise.all(
        ports.map(async (port, index) => {
          const reply = once(channels[index]!.port2, "message");
          port.postMessage(index);
          expect(await reply).toEqual([index]);
        }),
      );
    } finally {
      prepare.mockRestore();
      received?.databaseAdmissionPort?.close();
      received?.postgresPool?.services.forEach(({ port }) => port.close());
      transport.port1.close();
      transport.port2.close();
      channels.forEach(({ port1, port2 }) => {
        port1.close();
        port2.close();
      });
    }
  },
);
