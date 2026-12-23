import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { assertCronOwnerAccess } from "../cron/human-owner-access.js";
import { makeCronStreamSandboxTarget } from "../cron/stream-sandbox.test-support.js";
import { ensureOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createCronExitWatchers } from "./cron-exit-watchers.js";
import { makeFakeSupervisor, onExitJob } from "./cron-exit-watchers.test-support.js";
import { createCronStreamWatcherFixture, job } from "./cron-stream-watchers.test-helpers.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";

it("pauses watched commands of a removed person without starting them", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({ gateway: { openclawId: { enabled: true } } });
    const { id: ownerProfileId } = ensureOpenClawIdUserProfile(
      { accountId: "acct", email: "person@id.example.test" },
      {},
    );
    setOpenClawIdMemberAccountLookup(() => false);
    const paused = createDeferred<string>();
    const native = makeFakeSupervisor();
    const exits = createCronExitWatchers(
      {
        getProcessSupervisor: () => native.supervisor as never,
        fireOnExit: async () => {},
        ownerAccess: { assert: assertCronOwnerAccess, pause: async ({ id }) => paused.resolve(id) },
        logger: { info: () => {}, warn: () => {} },
      },
      createTestGatewayScheduler(),
    );
    let stopping: Promise<void> | undefined;
    const pause = vi.fn(async ({ id }: { id: string }) => {
      stopping = streams.stop(id, "disabled");
      await stopping;
    });
    const spawnSandboxSource = vi.fn(async () => {
      throw new Error("A removed person's stream started.");
    });
    const { watchers: streams, updateState } = createCronStreamWatcherFixture({
      ownerAccess: { assert: assertCronOwnerAccess, pause },
      spawnSandboxSource,
    });
    try {
      exits.reconcile([{ ...onExitJob("watched"), ownerProfileId }]);
      expect(await paused.promise).toBe("watched");
      expect(native.supervisor.spawn).not.toHaveBeenCalled();

      await streams.start(
        job({ id: "stream", ownerProfileId, streamSandbox: makeCronStreamSandboxTarget() }),
      );
      expect(pause).toHaveBeenCalledWith(expect.objectContaining({ id: "stream" }));
      await stopping;
      expect(updateState.mock.lastCall?.[1]).toMatchObject({
        streamError: expect.stringContaining("access to this Gateway has ended"),
      });
      expect(spawnSandboxSource).not.toHaveBeenCalled();

      // After a restart, a new owner stops the job it finds already paused.
      const saved = job({ id: "saved", ownerProfileId });
      saved.state.streamError = updateState.mock.lastCall?.[1].streamError;
      await streams.stop("saved", "disabled", saved);
      expect(updateState.mock.lastCall?.[1]).toMatchObject({
        streamError: expect.stringContaining("access to this Gateway has ended"),
      });

      setOpenClawIdMemberAccountLookup(undefined);
      await streams
        .start(job({ id: "waiting", ownerProfileId, streamSandbox: makeCronStreamSandboxTarget() }))
        .catch(() => {});
      expect(updateState.mock.lastCall?.[1]).toMatchObject({
        streamStatus: "restarting",
        streamError: expect.stringContaining("cannot be checked right now"),
      });
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
      await exits.cancelAll();
      await streams.stopAll("shutdown");
    }
  }));

it("confirms a watched command stopped only after its process ends", async () => {
  const { supervisor, runs } = makeFakeSupervisor();
  const watchers = createCronExitWatchers(
    {
      getProcessSupervisor: () => supervisor as never,
      fireOnExit: async () => {},
      logger: { info: () => {}, warn: () => {} },
    },
    createTestGatewayScheduler(),
  );
  watchers.reconcile([onExitJob("watched")]);
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  const settled = vi.fn();
  const stopping = watchers.stop("watched").then(settled);
  await setImmediate();
  expect(settled).not.toHaveBeenCalled();
  runs[0]!.deferred.resolve({ exitCode: null, reason: "manual-cancel" });
  await stopping;
  expect(watchers.activeJobIds()).toEqual([]);
});
