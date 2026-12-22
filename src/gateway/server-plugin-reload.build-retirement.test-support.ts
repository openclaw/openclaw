import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  observeRetainedWork,
  observeSettlement,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  expectSiblingUnchanged,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
import { createReadinessChecker } from "./server/readiness.js";

export function registerBuildRetirementTests(
  createRecoveryFixture: RecoveryFixtureFactory,
  cleanups: Array<() => Promise<void>>,
) {
  it.each([
    "upgrade",
    "same build",
    "refused publication",
    "still live",
    "late success",
    "disable",
    "other plugin",
    "other package",
    "unnamed package",
    "blank package",
    "disable failure",
  ] as const)(
    "settles a shared plugin singleton only on committed build retirement: %s",
    async (scenario) => {
      const pluginId = scenario === "other plugin" ? "other" : "codex";
      const disable = scenario === "disable" || scenario === "disable failure";
      const late = scenario === "late success" ? createDeferredCore() : undefined;
      const fails = scenario === "still live" || scenario === "disable failure";
      const key = Symbol(`pool:${pluginId}`);
      const pool = resolveGlobalSingleton(key, () => ({ closed: false }));
      cleanups.push(async () => {
        Reflect.deleteProperty(globalThis, key);
      });
      const retireBuild = vi.fn(async ({ packageVersion }: { packageVersion: string }) => {
        expect(packageVersion).toBe("1.0.0");
        if (fails) {
          throw new Error("Writer is still live");
        }
        await late?.promise;
        resolveGlobalSingleton(key, () => ({ closed: false })).closed = true;
      });
      let registrations = 0;
      const fixture = await createRecoveryFixture({
        primaryPluginId: pluginId,
        abortOnCandidateStart: false,
        registerFirst(api, record) {
          record.origin = "global";
          record.packageName =
            scenario === "other package" && registrations > 0 ? "other" : `@fixture/${pluginId}`;
          if (scenario === "unnamed package" || scenario === "blank package") {
            record.packageName = scenario === "blank package" ? "  " : undefined;
          }
          record.packageVersion =
            ++registrations === 1 || scenario === "same build" ? "1.0.0" : "2.0.0";
          if (registrations !== 1 || scenario !== "upgrade") {
            api.lifecycle.registerRuntimeLifecycle({ id: "pool", retireBuild });
          }
        },
        beforePublish: async () => {
          if (registrations === 2) {
            expect(retireBuild).not.toHaveBeenCalled();
          }
          if (scenario === "refused publication") {
            throw new Error("publication refused");
          }
        },
      });
      const held = scenario === "disable failure" ? fixture.instance().retainConsumer() : undefined;
      const drain = held && observeRetainedWork(fixture.instance());
      const reload = fixture.reload(
        disable ? { plugins: { entries: { [pluginId]: { enabled: false } } } } : undefined,
      );
      if (held && drain) {
        const operation = observeSettlement(reload);
        try {
          await Promise.race([drain.entered, operation.result]);
          expect(operation.state.settled).toBe(false);
          expect(retireBuild).not.toHaveBeenCalled();
        } finally {
          held.release();
          drain.restore();
        }
      }
      if (scenario === "refused publication") {
        await expect(reload).rejects.toMatchObject({ details: { committed: false } });
      } else if (fails || late) {
        await expect(reload).rejects.toMatchObject({
          details: { committed: true, phase: "dispose" },
          message: expect.stringContaining(late ? "still retiring" : "Restart the Gateway"),
        });
        expect(fixture.firstStart).toHaveBeenCalledOnce();
        const readiness = createReadinessChecker({
          startedAt: Date.now(),
          channelManager: fixture.runtime.channelManager,
          shouldSkipChannelReadiness: () => true,
          getPluginReloadStatus: fixture.owner.getReloadStatus,
        });
        expect(readiness().coreReady).toBe(true);
        await expect(
          fixture.reload({ plugins: { allow: [pluginId, "sibling"] } }),
        ).rejects.toMatchObject({
          details: { committed: false },
          message: expect.stringContaining("1.0.0"),
        });
        expect(readiness().coreReady).toBe(true);
        if (late) {
          late.resolve();
          await vi.waitFor(() => expect(pool.closed).toBe(true));
          await expect(fixture.reload()).resolves.toMatchObject({
            runtime: { pluginIds: [pluginId] },
          });
        }
      } else {
        await expect(reload).resolves.toMatchObject({ runtime: { pluginIds: [pluginId] } });
      }
      const retained =
        scenario === "same build" ||
        scenario === "refused publication" ||
        scenario === "other package" ||
        scenario === "unnamed package" ||
        scenario === "blank package";
      expect(retireBuild).toHaveBeenCalledTimes(retained ? 0 : 1);
      expect(pool.closed).toBe(!retained && !fails);
      expectSiblingUnchanged(fixture);
    },
  );
}
