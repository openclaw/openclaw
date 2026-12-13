import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import {
  admissionWorker,
  workerOptions,
} from "./sqlite-database-admission.retention-worker.test-support.js";
import { createSqliteDatabaseAdmissionRelay } from "./sqlite-worker-operation-admission.js";

it("keeps archived transcript scratch descriptors in the worker that opens them", async () => {
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  const script = admissionWorker(`
    const { withTranscriptArchiveSelection } = await import(workerData.selection);
    await exchange(async () => {
      const selected = await withTranscriptArchiveSelection(async (selection) => {
        selection.append({ type: "message", id: "entry", parentId: null }, 1, true);
        return selection.select() && selection.has(1);
      });
      parentPort.postMessage(selected);
    });
    workerData.port.close();
  `);
  const worker = new Worker(script, {
    ...workerOptions("", relay.port, {
      selection: new URL(
        "../config/sessions/session-accessor.sqlite-archive-selection.ts",
        import.meta.url,
      ).href,
    }),
    stderr: true,
  });
  let stderr = "";
  worker.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  try {
    const [message, exit] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
    expect(message).toEqual([true]);
    expect(exit).toEqual([0]);
    expect(stderr).not.toMatch(/File descriptor \d+ closed but not opened in unmanaged mode/u);
  } finally {
    await worker.terminate();
    await relay.finish();
  }
});
