import { afterEach, expect, it, vi } from "vitest";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { defaultRuntime } from "../../runtime.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { waitForSignalExitBarriers } from "../signal-exit-barrier.js";
import {
  admitMutableUpdateSignalRun,
  withMutableUpdateSignals,
  withMutableUpdateTerminalSettlement,
} from "./update-command-mutable-signals.js";

const profiles = [undefined, "default", "work"];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(profiles)("keeps interrupted-update recovery on admitted profile %s", async (profile) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const previousExit = process.exitCode;
  const before = new Set(process.listeners("SIGINT"));
  const ready = Promise.withResolvers<() => void>();
  const finished = Promise.withResolvers<void>();
  const run = {
    runId: "00000000-0000-4000-8000-000000000001",
    env: { OPENCLAW_PROFILE: profile },
    activationTimeoutMs: 10,
  };
  const record: UpdateRunRecord = {
    runId: run.runId,
    createdAtMs: 0,
    updatedAtMs: 0,
    trigger: "cli",
    phase: "activating",
    status: "running",
    reason: null,
    origin: {},
    target: {},
    before: {},
    after: {},
    steps: [],
    verification: {},
    repair: [],
    confirmedAtMs: null,
    finishedAtMs: null,
    downtimeMs: null,
  };
  admitMutableUpdateSignalRun(run, record);
  await withEnvAsync(
    { OPENCLAW_PROFILE: "other", OPENCLAW_CONTAINER_HINT: undefined },
    async () => {
      const work = withMutableUpdateTerminalSettlement(async (retain) => {
        retain(run);
        await withMutableUpdateSignals({ run }, async () => {
          const signal = process.listeners("SIGINT").find((listener) => !before.has(listener));
          if (!signal) {
            throw new Error("Missing update signal handler");
          }
          ready.resolve(() => signal("SIGINT"));
          await finished.promise;
        });
      });
      try {
        (await ready.promise)();
        await vi.advanceTimersByTimeAsync(20);
        const prefix = profile ? `openclaw --profile ${profile}` : "openclaw";
        expect(error.mock.calls.map(([message]) => message)).toEqual([
          `Update interrupted by SIGINT during activating. Recovering the Gateway before exit. Check ${prefix} update status; use openclaw update repair if recovery remains pending.`,
          `Update interruption cleanup exceeded its recovery budget. Run ${prefix} update status, then openclaw update repair to inspect retained recovery.`,
        ]);
      } finally {
        finished.resolve();
        await work;
        await waitForSignalExitBarriers();
        await Promise.resolve();
        await Promise.resolve();
        process.exitCode = previousExit;
      }
    },
  );
  expect(process.listeners("SIGINT")).toEqual([...before]);
});
