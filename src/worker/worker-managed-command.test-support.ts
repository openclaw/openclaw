import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { expect, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { waitForExecScope } from "../agents/bash-process-registry.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { WorkerLaunchDescriptor } from "./launch-descriptor.js";
import { runWorkerCommand } from "./worker-command.runtime.js";
import type {
  WorkerProcessOperation,
  WorkerProcessObservationResult,
} from "./worker-process-observation.js";
import {
  buildWorkerProcessTurn,
  parseWorkerProcessMessage,
  type WorkerProcessResult,
} from "./worker-process-protocol.js";

export function createManagedWorkerCommandForTest(sessionId: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const results: WorkerProcessResult[] = [];
  const processReplies = new Map<
    string,
    ReturnType<typeof createDeferred<WorkerProcessObservationResult>>
  >();
  const idleReady = createDeferred<string>();
  output.on("data", (chunk: Buffer) => {
    const message = parseWorkerProcessMessage(JSON.parse(chunk.toString("utf8")));
    if (message?.type === "result") {
      results.push(message);
    } else if (message?.type === "process-result") {
      processReplies.get(message.requestId)?.resolve(message);
    } else if (message?.type === "idle-ready") {
      idleReady.resolve(message.turnId);
    }
  });
  const command = runWorkerCommand({ managed: true, input, output });
  const settled = vi.fn();
  void command.then(settled, settled);
  const scopeKey = `worker:${sessionId}`;
  const supervisor = getProcessSupervisor();
  return {
    results,
    idleReady,
    command,
    settled,
    scopeKey,
    send(
      this: void,
      launch: WorkerLaunchDescriptor,
      idleRetention = false,
      peer: "current" | "legacy" = "current",
    ) {
      input.write(
        `${JSON.stringify(
          buildWorkerProcessTurn(launch, idleRetention, false, false, peer === "current"),
        )}\n`,
      );
      return launch.assignment.turnId;
    },
    cancel(this: void, turnId: string) {
      input.write(`${JSON.stringify({ type: "cancel", turnId })}\n`);
    },
    observe(this: void, launch: WorkerLaunchDescriptor, operation: WorkerProcessOperation) {
      const requestId = randomUUID();
      const reply = createDeferred<WorkerProcessObservationResult>();
      processReplies.set(requestId, reply);
      input.write(
        JSON.stringify({
          type: "process",
          requestId,
          environmentId: launch.admission.environmentId,
          sessionId: launch.admission.sessionId,
          ownerEpoch: launch.admission.ownerEpoch,
          operation,
        }) + "\n",
      );
      return reply.promise;
    },
    waitResults(this: void, count: number) {
      return vi.waitFor(() => expect(results).toHaveLength(count), {
        interval: 1,
        timeout: 30_000,
      });
    },
    async close(this: void) {
      input.end();
      try {
        await command;
      } finally {
        supervisor.cancelScope(scopeKey, "manual-cancel");
        await waitForExecScope(scopeKey);
      }
    },
  };
}
