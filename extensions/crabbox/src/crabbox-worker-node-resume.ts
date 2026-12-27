import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { WorkerProvider } from "openclaw/plugin-sdk/plugin-entry";
import { crabboxCommandError, leaseRunArgs, runCrabboxCommand } from "./crabbox-worker-command.js";
import { createCrabboxNodeResumeScript } from "./crabbox-worker-node-process.js";
import { assertCrabboxLeaseId, parseCrabboxProfile } from "./crabbox-worker-profile.js";

export function createCrabboxNodeResumer(options: {
  signal: AbortSignal;
  resolveBinary: (binary?: string, signal?: AbortSignal) => Promise<{ binary: string }>;
}): NonNullable<WorkerProvider["resumeNode"]> {
  return async (request) => {
    const signal = AbortSignal.any([request.signal, options.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      request.assertCurrent();
    };
    assertCurrent();
    const profile = parseCrabboxProfile(request.profile);
    if (request.platform !== "linux" || profile.desktop) {
      return;
    }
    assertCrabboxLeaseId(request.leaseId);
    const { binary } = await options.resolveBinary(profile.binary, signal);
    const budgetMs = resolveTimeoutMs("plugin.crabbox.node-resume", 120_000);
    const deadline = performance.now() + budgetMs;
    for (const phase of ["inspect", "launch"] as const) {
      assertCurrent();
      const timeoutMs = Math.ceil(deadline - performance.now());
      if (timeoutMs <= 0) {
        throw new Error(`Crabbox node resume exceeded its ${budgetMs}ms deadline`);
      }
      const result = await runCrabboxCommand({
        action: "node resume",
        binary,
        args: [
          ...leaseRunArgs({ binary, provider: profile.provider, id: request.leaseId }),
          "--no-hydrate",
        ],
        input: createCrabboxNodeResumeScript(request, phase),
        signal,
        timeoutMs,
        killGraceMs: resolveTimeoutMs("plugin.crabbox.node-resume-kill-grace", 20_000),
      });
      assertCurrent();
      if (result.termination !== "exit" || result.code !== 0) {
        throw crabboxCommandError("node resume", result);
      }
    }
  };
}
