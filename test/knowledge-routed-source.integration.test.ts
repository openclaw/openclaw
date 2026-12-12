import { randomUUID } from "node:crypto";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { expect, it, vi } from "vitest";
import { createFeatureActionFixture } from "../extensions/knowledge/test-api.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../src/gateway/methods/registry.js";
import { createDirectChatContext } from "../src/gateway/server-chat.agent-events.test-helpers.js";
import { dispatchGatewayRequestInProcessRaw } from "../src/gateway/server-in-process-dispatch.js";
import { createMemoryOperatorClient } from "../src/gateway/server-methods/memory-provider.test-support.js";
import { pluginHostHookHandlers } from "../src/gateway/server-methods/plugin-host-hooks.js";
import {
  currentExecRequestOwners,
  execRequestAbortSignal,
} from "../src/infra/exec-request-context.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { getGatewayContextLifetime } from "../src/plugins/runtime/gateway-context-binding.js";
import { createPluginRecord } from "../src/plugins/status.test-fixtures.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

const fixture = createFeatureActionFixture();

async function withSourceFixture(
  run: (
    f: ReturnType<typeof fixture>,
    dispatch: (
      actionId: "save_page" | "records_detail" | "stores_grant" | "stores_change",
      payload: Record<string, unknown>,
      guard: () => void,
      source: AbortSignal,
    ) => { result: Promise<unknown>; settled(): Promise<void> },
    source: AbortController,
  ) => Promise<void>,
  options?: Parameters<typeof fixture>[0],
) {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const f = fixture(options);
    expect(await f.seed("Owner plan")).toMatchObject({ state: "published" });
    const { config, registry } = createPluginRegistryFixture(f.config);
    registerTestPlugin({
      config,
      registry,
      record: createPluginRecord({ id: "knowledge" }),
      register: (api) => f.register(api),
    });
    const owner = createPluginRegistryOwner(registry.registry);
    setActivePluginRegistry(registry.registry);
    const methods = createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
      registry.registry,
    );
    const context = createDirectChatContext({
      getRuntimeConfig: () => f.config,
      getGatewayMethodRegistry: () => methods,
    });
    const resolveContext = () => context;
    context.resolveGatewayContext = resolveContext;
    const source = getGatewayContextLifetime(resolveContext);
    const dispatch: Parameters<typeof run>[1] = (actionId, payload, guard, lifetime) => {
      let execution = Promise.resolve();
      const result = dispatchGatewayRequestInProcessRaw(
        "plugins.sessionAction",
        { pluginId: "knowledge", actionId, payload },
        {
          client: createMemoryOperatorClient(["operator.admin"]),
          context,
          methodRegistry: methods,
          assertPreparationCurrent: () => lifetime.throwIfAborted(),
          sessionMutationCommitGuard: guard,
          onExecution: (pending) => {
            execution = pending;
          },
        },
      );
      void result.catch(() => {});
      return { result, settled: () => execution };
    };
    try {
      await run(f, dispatch, source);
    } finally {
      await owner.close();
      await disposePluginRegistryInstances(registry.registry);
      await clearActivePluginRegistry();
    }
  });
}

function holdWorkerMessage(matches: (message: Record<string, unknown>) => boolean) {
  const entered = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply retains the emitting Worker.
  const nativeEmit = Worker.prototype.emit;
  let release: (() => void) | undefined;
  let released = false;
  const spy = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (
    this: Worker,
    event: string | symbol,
    ...args: unknown[]
  ) {
    const message = args[0];
    if (!release && event === "message" && isRecord(message) && matches(message)) {
      release = () => {
        spy.mockRestore();
        Reflect.apply(nativeEmit, this, [event, ...args]);
      };
      entered.resolve();
      return true;
    }
    return Reflect.apply(nativeEmit, this, [event, ...args]);
  });
  return {
    entered: entered.promise,
    release() {
      if (released) {
        return;
      }
      released = true;
      release?.();
      spy.mockRestore();
    },
  };
}

it.each([false, true])(
  "checks the preparation source after Knowledge write handoff (ended: %s)",
  async (ended) => {
    await withSourceFixture(async (f, dispatch, source) => {
      let effectCalls = 0;
      let workSignal: AbortSignal | undefined;
      const held = holdWorkerMessage((message) => message.type === "assert" && effectCalls === 1);
      const pending = dispatch(
        "save_page",
        {
          requestId: randomUUID(),
          title: "Revoked write",
          type: "note",
          body: "Must not publish.",
        },
        () => {
          if (++effectCalls > 1) {
            throw new Error("effect already consumed");
          }
          workSignal = execRequestAbortSignal(currentExecRequestOwners());
        },
        source.signal,
      );
      try {
        await Promise.race([
          held.entered,
          pending.result.then(() => {
            throw new Error("Write completed before its worker authority check");
          }),
        ]);
        expect(effectCalls).toBe(1);
        if (ended) {
          source.abort(new Error("original request source ended"));
        }
        expect(workSignal?.aborted).toBe(false);
        held.release();
        const result = await pending.result.catch((error: unknown) => error);
        await pending.settled();
        expect({ effectCalls, persisted: await f.titles() }).toStrictEqual({
          effectCalls: 1,
          persisted: ended ? ["Owner plan"] : ["Owner plan", "Revoked write"],
        });
        if (ended) {
          expect(result).not.toMatchObject({ ok: true, payload: { ok: true } });
        } else {
          expect(result).toMatchObject({
            ok: true,
            payload: { ok: true, result: { state: "published" } },
          });
        }
      } finally {
        held.release();
        await Promise.allSettled([pending.result, pending.settled()]);
      }
    });
  },
);

it("withholds a completed Knowledge read when its preparation source ends", async () => {
  await withSourceFixture(async (_f, dispatch, source) => {
    let effectCalls = 0;
    const held = holdWorkerMessage(
      (message) =>
        message.type === "done" &&
        message.ok === true &&
        isRecord(message.value) &&
        Array.isArray(message.value.records),
    );
    const pending = dispatch(
      "records_detail",
      {},
      () => {
        if (++effectCalls > 1) {
          throw new Error("effect already consumed");
        }
      },
      source.signal,
    );
    try {
      await Promise.race([
        held.entered,
        pending.result.then(() => {
          throw new Error("Read disclosed before its worker result");
        }),
      ]);
      expect(effectCalls).toBe(0);
      source.abort(new Error("original request source ended"));
      held.release();
      expect(await pending.result).toMatchObject({
        ok: true,
        payload: { ok: false, error: "original request source ended" },
      });
      expect(effectCalls).toBe(0);
    } finally {
      held.release();
      await Promise.allSettled([pending.result, pending.settled()]);
    }
  });
});

it("withholds the fresh grant snapshot after its source ends during committed Stop", async () => {
  await withSourceFixture(
    async (f, dispatch, source) => {
      const sessionKey = "agent:main:discord:channel:123";
      const retainedGrant = "agent:research:discord:channel:456";
      expect(await f.grant(sessionKey, "read")).toMatchObject({ outcome: "applied" });
      expect(await f.grant(retainedGrant, "read")).toMatchObject({ outcome: "applied" });
      const settlement = Promise.withResolvers<void>();
      const retained = await f.retainConversationWork(sessionKey, settlement.promise);
      expect(retained.aborted).toBe(false);
      const stopping = Promise.withResolvers<void>();
      retained.addEventListener("abort", () => stopping.resolve(), { once: true });
      let effectCalls = 0;
      let completed = false;
      let workSignal: AbortSignal | undefined;
      const pending = dispatch(
        "stores_grant",
        {
          expectedRevision: await f.grantRevision(),
          sessionKey,
          access: "none",
        },
        () => {
          if (++effectCalls > 1) {
            throw new Error("effect already consumed");
          }
          workSignal = execRequestAbortSignal(currentExecRequestOwners());
        },
        source.signal,
      );
      void pending.result.then(
        () => {
          completed = true;
        },
        () => {
          completed = true;
        },
      );
      try {
        await Promise.race([
          stopping.promise,
          pending.result.then(() => {
            throw new Error("Grant returned before its retained work stopped");
          }),
        ]);
        expect(await f.grants()).toEqual({ [retainedGrant]: "read" });
        expect({ effectCalls, completed, workAborted: workSignal?.aborted }).toEqual({
          effectCalls: 1,
          completed: false,
          workAborted: false,
        });
        source.abort(new Error("original request source ended"));
        expect(workSignal?.aborted).toBe(false);
        settlement.resolve();
        const response = await pending.result;
        await pending.settled();
        expect(response).toMatchObject({
          ok: true,
          payload: { ok: true, result: { outcome: "applied", message: "Access removed." } },
        });
        expect(effectCalls).toBe(1);
        expect(response).not.toHaveProperty("payload.result.snapshot");
      } finally {
        settlement.resolve();
        await Promise.allSettled([pending.result, pending.settled()]);
      }
    },
    { agents: ["main", "research"] },
  );
});

it("withholds the fresh assignment snapshot after its source ends after commit", async () => {
  await withSourceFixture(
    async (f, dispatch, source) => {
      const requestId = randomUUID();
      const expectedRevision = await f.revision();
      let effectCalls = 0;
      let workSignal: AbortSignal | undefined;
      const held = holdWorkerMessage((message) => {
        if (message.ok !== true || !(message.value instanceof Uint8Array) || effectCalls !== 1) {
          return false;
        }
        const value: unknown = deserialize(Buffer.from(message.value));
        return (
          isRecord(value) &&
          isRecord(value.snapshot) &&
          value.snapshot.pending === null &&
          isRecord(value.snapshot.reconciled) &&
          value.snapshot.reconciled.revision !== expectedRevision
        );
      });
      const pending = dispatch(
        "stores_change",
        { requestId, expectedRevision, agent: "research", change: { kind: "use_own" } },
        () => {
          if (++effectCalls > 1) {
            throw new Error("effect already consumed");
          }
          workSignal = execRequestAbortSignal(currentExecRequestOwners());
        },
        source.signal,
      );
      try {
        await Promise.race([
          held.entered,
          pending.result.then(() => {
            throw new Error("Assignment returned before its committed registry response");
          }),
        ]);
        expect(f.assignments()).toEqual({ shared: { agents: [] } });
        expect(effectCalls).toBe(1);
        source.abort(new Error("original request source ended"));
        expect(workSignal?.aborted).toBe(false);
        held.release();
        const response = await pending.result;
        await pending.settled();
        expect(await f.assignmentReceipt(requestId)).toMatchObject({ state: "applied" });
        expect(response).toMatchObject({
          ok: true,
          payload: { ok: true, result: { outcome: "applied", message: "Assignment saved." } },
        });
        expect(effectCalls).toBe(1);
        expect(response).not.toHaveProperty("payload.result.snapshot");
      } finally {
        held.release();
        await Promise.allSettled([pending.result, pending.settled()]);
      }
    },
    { agents: ["main", "research"], stores: { shared: { agents: ["research"] } } },
  );
});
