import { expect, it } from "vitest";
import { startProcess, terminateProcess } from "./processes.js";
import type { ManagedProcess, OpenClawExecServer } from "./types.js";

// Termination must not wait behind an exec that is still queued in the sandbox backend.
it("terminates a process whose backend exec spec is still queued", async () => {
  const processes = new Map<string, ManagedProcess>();
  const execServer = {
    backend: {
      runShellCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
      // Like the container lifecycle queue: an exec waiting for admission rejects when its caller aborts.
      buildExecSpec: (params: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          params.signal?.addEventListener("abort", () => reject(new Error("admission aborted")));
        }),
    },
    sandbox: { containerWorkdir: "/sandbox" },
  } as unknown as OpenClawExecServer;
  const start = startProcess(execServer, processes, () => undefined, {
    processId: "queued",
    argv: ["true"],
    cwd: "file:///sandbox",
  }).catch((error: unknown) => error);
  const terminated = terminateProcess(processes, { processId: "queued" });
  const outcome = await Promise.race([
    terminated,
    new Promise((resolve) => {
      setTimeout(() => resolve("still waiting"), 2_000);
    }),
  ]);
  expect(outcome).toEqual({ running: true });
  await start;
}, 10_000);
