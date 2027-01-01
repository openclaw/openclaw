import { randomUUID } from "node:crypto";
import path from "node:path";
import { vi, type TestContext } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import type { ExecApprovalRequestPayload } from "../infra/exec-approvals.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { ExecApprovalManager } from "./exec-approval-manager.js";
import type { ExecApprovalManagerOptions } from "./exec-approval-manager.types.js";
import * as operatorApprovalStore from "./operator-approval-store.js";

export type ApprovalClockWake = ReturnType<typeof createGatewaySchedulerClock>["wakes"][number];

export function createApprovalScheduler() {
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler({
    ...clock.clock,
    now: () => Date.now(),
    arm: (run, delayMs) => {
      clock.setTime(Date.now());
      return clock.clock.arm(run, delayMs);
    },
  });
  return { scheduler, wakes: clock.wakes };
}

type TestApprovalOptions<TPayload> = Omit<
  ExecApprovalManagerOptions<TPayload>,
  "persistence" | "scheduler"
> & {
  scheduler?: GatewayScheduler;
};

export function installTestApprovalClock(): (() => void) | undefined {
  const forceDeny = operatorApprovalStore.forceDenyOperatorApproval;
  if (vi.isMockFunction(forceDeny)) {
    return undefined;
  }
  const spy = vi
    .spyOn(operatorApprovalStore, "forceDenyOperatorApproval")
    .mockImplementation((params) => {
      if (params.nowMs === undefined && (vi.isFakeTimers() || vi.isMockFunction(Date.now))) {
        return forceDeny({ ...params, nowMs: Date.now() });
      }
      return forceDeny(params);
    });
  return () => spy.mockRestore();
}

export function createTestApprovalManager<TPayload = ExecApprovalRequestPayload>(
  test: TestContext,
  options: TestApprovalOptions<TPayload> = {},
): ExecApprovalManager<TPayload> {
  return createTestApprovalFixture(test, options).manager;
}

export async function createPreparedTestApprovalManager<TPayload = ExecApprovalRequestPayload>(
  test: TestContext,
  options: TestApprovalOptions<TPayload> = {},
) {
  const fixture = createTestApprovalFixture(test, options);
  await operatorApprovalStore.listPendingOperatorApprovals({
    databaseOptions: fixture.databaseOptions,
  });
  return fixture;
}

export function createTestApprovalFixture<TPayload = ExecApprovalRequestPayload>(
  test: TestContext,
  options: TestApprovalOptions<TPayload> = {},
) {
  test.signal.throwIfAborted();
  const restoreClock = installTestApprovalClock();
  test.onTestFinished(() => restoreClock?.());
  const fixture = createFixtureLifetime();
  let manager: ExecApprovalManager<TPayload> | undefined;
  let databasePath: string | undefined = undefined;
  const requests: Promise<unknown>[] = [];
  let body: Promise<unknown> | undefined;
  async function drainRequests() {
    try {
      await manager?.drain();
    } finally {
      await Promise.allSettled(requests);
    }
  }
  test.onTestFinished(() => {
    void fixture.verifyCleanup(async () => {
      await drainRequests();
      await Promise.allSettled([body]);
      if (databasePath) {
        await closeOpenClawStateDatabaseByPathAsync(databasePath);
      }
    });
    return fixture.cleanup();
  });
  const root = fixture.createTempDir("openclaw-test-approval-");
  databasePath = path.join(root, "state.sqlite");
  const databaseOptions = {
    path: databasePath,
    env: { ...process.env, OPENCLAW_STATE_DIR: root },
  };
  try {
    openOpenClawStateDatabase(databaseOptions);
    manager = new ExecApprovalManager<TPayload>({
      ...options,
      scheduler:
        options.scheduler ??
        createTestGatewayScheduler(vi.isFakeTimers() ? "fake-timers" : undefined),
      persistence: { runtimeEpoch: randomUUID(), databaseOptions },
    });
    return {
      manager,
      databaseOptions,
      track: <T>(request: Promise<T>) => {
        requests.push(request);
        void request.catch(() => {});
        return request;
      },
      run: <T>(callback: () => Promise<T>) =>
        (body = fixture.run(async () => {
          try {
            return await callback();
          } finally {
            await drainRequests();
          }
        })),
    };
  } catch (error) {
    void fixture.track(
      Promise.reject(new Error("Approval fixture initialization failed", { cause: error })),
      true,
    );
    throw error;
  }
}
