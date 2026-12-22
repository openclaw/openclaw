import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { vi } from "vitest";
import {
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
} from "./run-attempt-test-harness.js";
import * as sharedClientModule from "./shared-client.js";
export function installCleanupTrackingClient() {
  const retireSpy = vi.spyOn(
    sharedClientModule,
    "clearSharedCodexAppServerClientIfCurrentAndUnclaimed",
  );
  retireSpy.mockReturnValue({ found: true, activeLeases: 0, pendingAcquires: 0, closed: true });
  const events: string[] = [];
  const turnStarted = createDeferred<void>();
  const closeAndWait = vi.fn(async () => {
    events.push("closeAndWait");
    return { exited: true, cleanup: "closed" } as const;
  });
  const harness = createStartedThreadHarness(async (method) => {
    events.push(`request:${method}`);
    if (method === "turn/start") {
      turnStarted.resolve();
    }
    return undefined;
  });
  harness.client.closeAndWait = closeAndWait;
  return {
    closeAndWait,
    events,
    retireSpy,
    state: { client: harness.client, notify: harness.notify },
    waitForTurnStart: (run: Promise<unknown>) =>
      Promise.race([
        turnStarted.promise,
        run.then(() => {
          throw new Error("Codex attempt ended before turn/start");
        }),
      ]),
  };
}
export async function startAttempt(
  requestImpl?: Parameters<typeof createStartedThreadHarness>[0],
  options?: Parameters<typeof runCodexAppServerAttempt>[1],
) {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const turnAccepted = createDeferred<void>();
  const params = createTestParams();
  params.onExecutionPhase = ({ phase }) => {
    if (phase === "turn_accepted") {
      turnAccepted.resolve();
    }
  };
  const harness = createStartedThreadHarness(requestImpl);
  const run = runCodexAppServerAttempt(params, options);
  await Promise.race([
    turnAccepted.promise,
    run.then(() => {
      throw new Error("Codex attempt ended before turn acceptance");
    }),
  ]);
  return { harness, run };
}
