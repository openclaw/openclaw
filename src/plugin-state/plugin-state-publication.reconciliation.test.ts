import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  assertPluginStatePublicationPreserves,
  assertPluginStatePublicationSettled,
  beginPluginStatePublication,
  capturePluginStateReadDependencies,
  isPluginStatePublicationUnavailable,
  pluginStatePublication,
  reconcilePluginStatePublication,
} from "./plugin-state-publication.js";
import {
  createPluginStateKeyedStoreV2,
  createPluginStateSyncKeyedStore,
  resetPluginStateStoreForTests,
} from "./plugin-state-store.js";
import { confirmPluginStateCommittedInWorker } from "./plugin-state-worker-client.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
});

const unavailable = "Plugin state authority is unavailable";
const scope = { pluginId: "reconcile-test", namespace: "leases", key: "lease" };

function settleUnknown(identity: string) {
  beginPluginStatePublication(() => identity, undefined, scope).finish("unknown");
}

function latchedIdentity() {
  const identity = `reconcile:${randomUUID()}`;
  settleUnknown(identity);
  return identity;
}

describe("plugin state unknown settlement reconciliation", () => {
  it("latches the identity after an unknown settlement", () => {
    const identity = `reconcile:${randomUUID()}`;
    expect(() => assertPluginStatePublicationSettled(identity, scope)).not.toThrow();
    settleUnknown(identity);

    expect(isPluginStatePublicationUnavailable(identity)).toBe(true);
    expect(() => assertPluginStatePublicationSettled(identity)).toThrow(unavailable);
    expect(() =>
      assertPluginStatePublicationSettled(identity, { ...scope, namespace: "other" }),
    ).toThrow(unavailable);
    expect(() => assertPluginStatePublicationPreserves(identity, scope, () => {})).toThrow(
      unavailable,
    );
  });

  it("clears the latch once committed state is re-read and confirmed", async () => {
    const identity = latchedIdentity();
    const confirm = vi.fn(async () => {});

    await expect(reconcilePluginStatePublication(identity, confirm)).resolves.toBe(true);

    expect(confirm).toHaveBeenCalledOnce();
    expect(isPluginStatePublicationUnavailable(identity)).toBe(false);
    expect(() => assertPluginStatePublicationSettled(identity, scope)).not.toThrow();
    expect(() => assertPluginStatePublicationPreserves(identity, scope, () => {})).not.toThrow();
    settleUnknown(identity);
    expect(() => assertPluginStatePublicationSettled(identity, scope)).toThrow(unavailable);
  });

  it("does not confirm an identity that was never latched", async () => {
    const confirm = vi.fn(async () => {});
    await expect(
      reconcilePluginStatePublication(`reconcile:${randomUUID()}`, confirm),
    ).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("stays latched when committed state cannot be confirmed", async () => {
    const identity = latchedIdentity();

    await expect(
      reconcilePluginStatePublication(identity, async () => {
        throw new Error("worker lost");
      }),
    ).resolves.toBe(false);

    expect(() => assertPluginStatePublicationSettled(identity, scope)).toThrow(unavailable);
  });

  it("stays latched when another unknown outcome races the confirmation", async () => {
    const identity = latchedIdentity();
    let confirmed!: () => void;
    const reconciling = reconcilePluginStatePublication(
      identity,
      () =>
        new Promise<void>((resolve) => {
          confirmed = resolve;
        }),
    );
    settleUnknown(identity);
    confirmed();

    await expect(reconciling).resolves.toBe(false);
    expect(() => assertPluginStatePublicationSettled(identity, scope)).toThrow(unavailable);

    await expect(reconcilePluginStatePublication(identity, async () => {})).resolves.toBe(true);
    expect(() => assertPluginStatePublicationSettled(identity, scope)).not.toThrow();
  });

  it("shares one confirmation across concurrent callers", async () => {
    const identity = latchedIdentity();
    let confirmed!: () => void;
    const confirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          confirmed = resolve;
        }),
    );

    const first = reconcilePluginStatePublication(identity, confirm);
    const second = reconcilePluginStatePublication(identity, confirm);
    confirmed();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("keeps overlapping pending writes denied after recovery", async () => {
    const identity = latchedIdentity();
    await expect(reconcilePluginStatePublication(identity, async () => {})).resolves.toBe(true);

    const pending = beginPluginStatePublication(() => identity, undefined, scope);
    expect(() => assertPluginStatePublicationSettled(identity, scope)).toThrow(unavailable);
    pending.finish("completed");
    expect(() => assertPluginStatePublicationSettled(identity, scope)).not.toThrow();
  });

  it("restores authority from a committed worker read after an undelivered receipt", async () => {
    await withOpenClawTestState({ label: "plugin-state-reconcile" }, async ({ env }) => {
      const native = createPluginStateSyncKeyedStore("receipt-test", {
        namespace: "receipts",
        maxEntries: 10,
        env,
      });
      native.register("lease", true);
      const context = captureOpenClawStateWorkerContext({ env });
      const identity = context.admission.identity.key;
      const receiptScope = { pluginId: "receipt-test", namespace: "receipts" };
      const stopFault = pluginStatePublication.subscribeFacts((change) => {
        if (change.kind === "committed") {
          throw new Error("fact sink unavailable");
        }
      });
      try {
        native.delete("lease");
      } catch {
      } finally {
        stopFault();
      }
      expect(() => assertPluginStatePublicationSettled(identity, receiptScope)).toThrow(
        unavailable,
      );

      await expect(
        reconcilePluginStatePublication(identity, () =>
          confirmPluginStateCommittedInWorker(context, receiptScope),
        ),
      ).resolves.toBe(true);

      expect(() => assertPluginStatePublicationSettled(identity, receiptScope)).not.toThrow();
      expect(native.lookup("lease")).toBeUndefined();
    });
  });
});

it("invalidates an overlapping plugin-state read without throwing on the boolean path", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const store = createPluginStateKeyedStoreV2<string>(
      "read-capture-test",
      { namespace: "bindings", maxEntries: 10 },
      { assertCurrent() {} },
    );
    await store.register("binding", "before");
    const stable = await capturePluginStateReadDependencies(() => store.lookup("other"));
    try {
      const stale = await capturePluginStateReadDependencies(async () => {
        const value = await store.lookup("binding");
        await store.register("binding", "after");
        return value;
      });
      try {
        expect(stale.value).toBe("before");
        expect(stable.isCurrent()).toBe(true);

        let current: boolean;
        let errors: number;
        {
          using constructor = vi.spyOn(globalThis, "Error");
          current = stale.isCurrent();
          errors = constructor.mock.calls.length;
        }
        expect(current).toBe(false);
        expect(errors).toBe(0);
        expect(() => stale.assertCurrent()).toThrow(
          "Plugin state changed while preparing session ownership",
        );

        const context = captureOpenClawStateWorkerContext();
        const identity = context.admission.identity.key;
        settleUnknown(identity);
        expect(stable.isCurrent()).toBe(false);
        await expect(
          reconcilePluginStatePublication(identity, () =>
            confirmPluginStateCommittedInWorker(context, {
              pluginId: "read-capture-test",
              namespace: "bindings",
            }),
          ),
        ).resolves.toBe(true);
      } finally {
        stale.release();
      }
    } finally {
      stable.release();
    }
  });
});

it("keeps read captures current across unrelated namespace commits", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const target = createPluginStateKeyedStoreV2<string>(
      "read-capture-target",
      { namespace: "bindings", maxEntries: 16 },
      { assertCurrent() {} },
    );
    const unrelated = createPluginStateKeyedStoreV2<string>(
      "read-capture-other",
      { namespace: "sync", maxEntries: 16 },
      { assertCurrent() {} },
    );
    await target.register("k1", "initial");

    const capture = await capturePluginStateReadDependencies(() => target.lookup("k1"));
    try {
      expect(capture.value).toBe("initial");
      expect(capture.dependencies.every((d) => Object.isFrozen(d) && Object.isFrozen(d.keys))).toBe(
        true,
      );

      await unrelated.register("k1", "other-namespace");
      expect(capture.isCurrent()).toBe(true);

      await target.register("k2", "other-key");
      expect(capture.isCurrent()).toBe(true);

      await target.delete("k1");
      expect(capture.isCurrent()).toBe(false);
    } finally {
      capture.release();
    }
  });
});
