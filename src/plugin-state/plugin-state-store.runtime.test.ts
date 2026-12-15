import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createChannelIngressQueue } from "../channels/message/ingress-queue.js";
import { resolveStateDir } from "../config/paths.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as mutationAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import type { OpenClawConfig, OpenClawPluginToolContext } from "../plugin-sdk/plugin-entry.js";
import {
  preparePluginStateGuard,
  preparePluginStateRead,
} from "../plugin-sdk/plugin-state-runtime.js";
import { createPluginStateKeyedStore as createPublishedPluginStateKeyedStore } from "../plugin-sdk/plugin-state-store-runtime.js";
import {
  createPluginStateKeyedStoreForTests,
  createPluginStateKeyedStoreV2ForTests,
  createPluginStateSyncKeyedStoreForTests,
  importPluginStateEntriesForDoctorForTests,
} from "../plugin-sdk/plugin-state-test-runtime.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import {
  capturePluginLifecycleAuthority,
  markPluginRegistryActive,
  markPluginRegistryRetired,
  revokePluginRecord,
  supersedePluginRegistry,
  withPluginRegistryPreparationScope,
} from "../plugins/registry-lifecycle.js";
import type { PluginRecord } from "../plugins/registry-types.js";
import { createPluginRegistry } from "../plugins/registry.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import {
  startPluginServices,
  type PluginServicesHandle,
} from "../plugins/services.test-support.js";
import { createPluginRecord as pluginRecord } from "../plugins/status.test-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createVisitorAccessPluginConfig } from "../test-utils/visitor-access-config.test-support.js";
import { resetPluginBlobStoreForTests } from "./plugin-blob-store.js";
import { stateTest } from "./plugin-state-fixtures.test-support.js";
import {
  createCorePluginStateKeyedStoreV2,
  createPluginStateKeyedStore,
  createPluginStateKeyedStoreV2,
  createPluginStateRuntimeStores,
  createPluginStateSyncKeyedStore,
  resetPluginStateStoreForTests,
} from "./plugin-state-store.js";

const replacementAdmission = vi.hoisted(() => ({
  observe: undefined as ((stage: string) => void) | undefined,
}));
vi.mock("../infra/sqlite-worker-operation-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../infra/sqlite-worker-operation-admission.js")>();
  return {
    ...actual,
    createSqliteWorkerOperationAdmission: (
      admit: Parameters<typeof actual.createSqliteWorkerOperationAdmission>[0],
      ...args: [
        attachment?: Parameters<typeof actual.createSqliteWorkerOperationAdmission>[1],
        prepare?: Parameters<typeof actual.createSqliteWorkerOperationAdmission>[2],
      ]
    ) =>
      actual.createSqliteWorkerOperationAdmission(
        (request, grant) => {
          replacementAdmission.observe?.(request.stage);
          admit(request, grant);
        },
        ...args,
      ),
  };
});

vi.mock("../infra/sqlite-worker-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/sqlite-worker-store.js")>();
  return {
    ...actual,
    createSqliteWorkerWriteAdmission: (
      assertCurrent: Parameters<typeof actual.createSqliteWorkerWriteAdmission>[0],
      ...args: [
        nativeLocations: Parameters<typeof actual.createSqliteWorkerWriteAdmission>[1],
        attachment?: Parameters<typeof actual.createSqliteWorkerWriteAdmission>[2],
        prepare?: Parameters<typeof actual.createSqliteWorkerWriteAdmission>[3],
      ]
    ) =>
      actual.createSqliteWorkerWriteAdmission(
        (request) => {
          replacementAdmission.observe?.(request.stage);
          assertCurrent(request);
        },
        ...args,
      ),
  };
});

const it = stateTest("plugin-state-store.runtime");
function workerCommand(message: unknown) {
  const request = asOptionalRecord(message);
  return request?.type === "execute" && request.input instanceof Uint8Array
    ? asOptionalRecord(deserialize(request.input))
    : undefined;
}

const inactiveIngress = 'Plugin "ingress-owner" runtime is no longer active';
const expectInactiveIngress = (operation: Promise<unknown>) =>
  expect(operation).rejects.toThrow(inactiveIngress);
const unexpectedRuntimeCall = () => {
  throw new Error("Unexpected host runtime call");
};

describe("plugin-state-store.authority", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenClawStateDatabaseAsync();
  });

  it("refuses a continuous Visitor renewal whose original grant expires before native commit", async ({
    state,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const bundledEnv = {
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../extensions/", import.meta.url)),
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    };
    Object.assign(state.envVars, bundledEnv);
    Object.assign(state.env, bundledEnv);
    state.applyEnv();
    try {
      const pluginId = "visitor-access";
      const email = "visitor@example.test";
      const previous = {
        grantId: randomUUID(),
        email,
        createdAt: Date.now(),
        expiresAt: Date.now() + 1_000,
      };
      const store = createPluginStateKeyedStore<typeof previous>(pluginId, {
        namespace: "visitor-grants",
        maxEntries: 500,
        overflowPolicy: "reject-new",
        env: state.env,
      });
      await store.register(email, previous);
      const config: OpenClawConfig = {
        gateway: {
          roles: {
            default: "guest",
            definitions: {
              guest: {
                accessPolicyPlugin: pluginId,
                sessions: { others: "view" },
                agents: ["main"],
                scopes: ["operator.sessions.write"],
                sandbox: "required",
                modelPolicy: {},
              },
            },
          },
        },
        plugins: createVisitorAccessPluginConfig("test", "test", "synthetic-visitor-token"),
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const policyUrl =
        "https://api.cloudflare.com/client/v4/accounts/test/access/apps/test/policies";
      const policy = {
        id: "visitors",
        name: "Visitors (openclaw-managed)",
        decision: "allow",
        include: [{ email: { email } }],
      };
      let providerConfirmed = false;
      vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        expect(init?.method).toBe("GET");
        expect(url.href.startsWith(policyUrl)).toBe(true);
        if (url.pathname.endsWith("/visitors")) {
          providerConfirmed = true;
        }
        return Response.json({ success: true, result: url.search ? [policy] : policy });
      });
      const toolContext: OpenClawPluginToolContext<2> = {
        senderIsOwner: true,
        assertInvocationCurrent() {},
      };
      const gateway: PluginRuntime["gateway"] = {
        isAvailable: async () => true,
        openPluginPanel: unexpectedRuntimeCall,
        readSessionFacts: unexpectedRuntimeCall,
        withSessionFacts: unexpectedRuntimeCall,
        notifyPage: unexpectedRuntimeCall,
        appendAgentMessage: unexpectedRuntimeCall,
        subscribeSessionChanges: unexpectedRuntimeCall,
        request: unexpectedRuntimeCall,
      };
      vi.spyOn(gateway, "request").mockImplementation(async (method) => {
        expect(method).toBe("users.list");
        return { profiles: [] };
      });
      const registry = await loadAndActivateRootPluginRegistry({
        config,
        env: state.env,
        workspaceDir: state.workspaceDir,
        onlyPluginIds: [pluginId],
        preferBuiltPluginArtifacts: true,
        cache: false,
        runtimeOptions: {
          gateway,
          subagent: {
            complete: unexpectedRuntimeCall,
            forkSession: unexpectedRuntimeCall,
            runForkedTurn: unexpectedRuntimeCall,
            run: unexpectedRuntimeCall,
            waitForRun: unexpectedRuntimeCall,
            getSessionMessages: unexpectedRuntimeCall,
            deleteSession: unexpectedRuntimeCall,
          },
        },
      });
      let services: PluginServicesHandle | undefined;
      try {
        const loaded = registry.plugins.find(({ id }) => id === pluginId);
        expect(loaded, loaded?.error).toMatchObject({
          origin: "bundled",
          status: "loaded",
        });
        await startPluginServices({
          registry,
          config,
          workspaceDir: state.workspaceDir,
          throwOnStartError: true,
          onHandle: (handle) => {
            services = handle;
          },
        });
        const registration = registry.tools.find(
          ({ pluginId: owner, names }) => owner === pluginId && names.includes("visitor_invite"),
        );
        if (!registration || registration.contextVersion !== 2) {
          throw new Error(
            "Visitor Access did not register its invitation tool with action authority",
          );
        }
        const created = registration.factory(toolContext);
        const invite = Array.isArray(created)
          ? created.find(({ name }) => name === "visitor_invite")
          : created;
        if (!invite || invite.name !== "visitor_invite") {
          throw new Error("Visitor Access did not create its invitation tool");
        }
        providerConfirmed = false;
        const submittedRenewals: unknown[] = [];
        // oxlint-disable-next-line typescript/unbound-method -- call supplies the intercepted worker receiver.
        const nativePost = Worker.prototype.postMessage;
        const posting = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
          this: Worker,
          message,
          transferList,
        ) {
          let renewalJson: string | undefined;
          const operation = workerCommand(message);
          if (operation) {
            const input = asOptionalRecord(operation?.input);
            if (
              operation?.type === "pluginState.register" &&
              input?.pluginId === pluginId &&
              input.namespace === "visitor-grants"
            ) {
              expect(providerConfirmed).toBe(true);
              expect(input.key).toBe(email);
              if (typeof input.valueJson !== "string") {
                throw new Error("Expected the native visitor grant submission");
              }
              renewalJson = input.valueJson;
            }
          }
          nativePost.call(this, message, transferList);
          if (renewalJson !== undefined) {
            submittedRenewals.push(JSON.parse(renewalJson));
          }
        });
        let heldCommit = false;
        const admission = probe.admission(mutationAdmission, (request, grant, admit) => {
          if (request.stage === "commit" && !heldCommit && submittedRenewals.length > 0) {
            heldCommit = true;
            vi.setSystemTime(previous.expiresAt + 1);
          }
          admit(request, grant);
        });
        try {
          const renewal = await invite.execute("renew", { email, days: 2 });
          expect(heldCommit).toBe(true);
          expect(submittedRenewals).toEqual([
            { ...previous, expiresAt: previous.createdAt + 2 * 86_400_000 },
          ]);
          expect(renewal).toMatchObject({ isError: true, details: { error: true } });
          expect(await store.lookup(email)).toEqual(previous);
        } finally {
          admission.mockRestore();
          posting.mockRestore();
        }

        await expect(invite.execute("reinvite", { email, days: 2 })).resolves.toMatchObject({
          details: {},
        });
        const reissued = await store.lookup(email);
        expect(reissued).toMatchObject({
          grantId: expect.any(String),
          expiresAt: previous.expiresAt + 1 + 2 * 86_400_000,
        });
        expect(reissued?.grantId).not.toBe(previous.grantId);
      } finally {
        try {
          const stopped = await services?.stop({ strict: true });
          if (stopped) {
            expect(stopped.errors).toEqual([]);
          }
        } finally {
          await clearActivePluginRegistry(registry);
        }
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it.for([
    ["manager", "dispatch", "register"],
    ["manager", "transaction", "register"],
    ["manager", "commit", "register"],
    ["manager", "after commit", "register"],
    ["plugin", "transaction", "delete"],
    ["plugin", "commit", "delete"],
  ] as const)(
    "preserves %s authority settlement at %s for %s",
    async ([authority, revocation, operation], { state }) => {
      let current = true;
      const assertInvocationCurrent = vi.fn(() => {
        if (!current) {
          throw new Error(`Synthetic ${authority} authority closed`);
        }
      });
      const options = {
        namespace: "visitors",
        maxEntries: 10,
        overflowPolicy: "reject-new" as const,
        env: state.env,
      };
      const store =
        authority === "plugin"
          ? createPluginStateRuntimeStores(
              "visitor-access",
              assertInvocationCurrent,
            ).openKeyedStore<{
              expiresAt: number;
            }>(options)
          : createPluginStateKeyedStore<{ expiresAt: number }>("visitor-access", options);
      const inspector = createPluginStateKeyedStore<{ expiresAt: number }>(
        "visitor-access",
        options,
      );
      const email = "visitor@example.test";
      const previous = { expiresAt: Date.now() + 60_000 };
      const renewed = { expiresAt: previous.expiresAt + 60_000 };
      const action = store.withCurrent({
        assertCurrent: authority === "manager" ? assertInvocationCurrent : () => {},
      });
      await (authority === "plugin" ? action : store).register(email, previous);
      const stages: string[] = [];
      probe.admission(mutationAdmission, (request, grant, admit) => {
        stages.push(request.stage);
        if (request.stage === revocation) {
          current = false;
        }
        admit(request, grant);
        if (request.stage === "commit" && revocation === "after commit") {
          current = false;
        }
      });
      if (revocation === "dispatch") {
        const postMessageSpy = vi.spyOn(Worker.prototype, "postMessage");
        postMessageSpy.mockImplementationOnce(function (this: Worker, message, transferList) {
          if (workerCommand(message)?.type === "pluginState.register") {
            current = false;
          }
          postMessageSpy.mockRestore();
          return this.postMessage(message, transferList);
        });
      }

      const writing =
        operation === "delete" ? action.delete(email) : action.register(email, renewed);
      const settles = revocation === "after commit" || authority === "plugin";
      if (settles && operation === "delete") {
        await expect(writing).resolves.toBe(true);
      } else if (settles) {
        await expect(writing).resolves.toBeUndefined();
      } else {
        await expect(writing).rejects.toMatchObject({ code: "PLUGIN_STATE_WRITE_FAILED" });
      }
      expect(current).toBe(false);
      expect(assertInvocationCurrent).toHaveBeenCalled();
      if (revocation !== "dispatch") {
        expect(stages).toEqual(
          revocation === "transaction" && !settles ? ["transaction"] : ["transaction", "commit"],
        );
      }
      expect(await inspector.lookup(email)).toEqual(
        settles ? (operation === "delete" ? undefined : renewed) : previous,
      );
    },
  );

  it.for(["update conflict", "delete conflict"] as const)(
    "withholds a %s observation when authority closes after transaction admission",
    async (operation, { state }) => {
      const store = createPluginStateKeyedStore<string>("private-records", {
        namespace: "observations",
        maxEntries: 10,
        env: state.env,
      });
      await store.register("key", "before");
      const observed = await store.observe("key");
      await store.register("key", "private current value");
      let current = true;
      const action = store.withCurrent({
        assertCurrent: () => {
          if (!current) {
            throw new Error("Synthetic reader authority closed");
          }
        },
      });
      probe.admission(mutationAdmission, (request, grant, admit) => {
        admit(request, grant);
        if (request.stage === "commit") {
          current = false;
        }
      });
      const reading = action.compareAndApply("key", observed.comparison, {
        operation: operation === "update conflict" ? "update" : "delete",
        action: "keep",
      });
      await expect(reading).rejects.toThrow();
      expect(current).toBe(false);
      expect(await store.lookup("key")).toBe("private current value");
    },
  );
});

describe("plugin-state-store.published-caller", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenClawStateDatabaseAsync();
  });

  it.for([
    ["direct", "transaction", "caller"],
    ["direct", "commit", "caller"],
    ["withCurrent", "transaction", "caller"],
    ["withCurrent", "commit", "caller"],
    ["withCurrent", "commit", "action"],
    ["native", "commit", "caller"],
  ] as const)(
    "preserves the published %s caller guard at %s when %s authority expires",
    async ([entrypoint, revocation, revoked], { state }) => {
      let callerCurrent = true;
      const assertCallerCurrent = () => {
        if (!callerCurrent) {
          throw new Error("Caller authority expired");
        }
      };
      const action = {
        current: true,
        assertCurrent() {
          if (!this.current) {
            throw new Error("Action authority expired");
          }
        },
      };
      const options = { namespace: "published-caller", maxEntries: 10, env: state.env };
      const runtime = createPluginStateRuntimeStores("caller-owner", () => {});
      const inspector = runtime.openKeyedStore<string>(options);
      await inspector.register("key", "before");
      const published = createPublishedPluginStateKeyedStore<string>(
        "caller-owner",
        options,
        assertCallerCurrent,
      );
      const store = entrypoint === "withCurrent" ? published.withCurrent(action) : published;
      const facts = await preparePluginStateRead(store, "key");
      expect(facts?.read()).toBe("before");
      const stages: string[] = [];
      probe.admission(mutationAdmission, (request, grant, admit) => {
        stages.push(request.stage);
        if (request.stage === revocation) {
          if (revoked === "caller") {
            callerCurrent = false;
          } else {
            action.current = false;
          }
        }
        admit(request, grant);
      });
      const writing =
        entrypoint === "native" ? store.deleteKeys!(["key"]) : store.register("key", "denied");
      try {
        await expect(writing).rejects.toMatchObject({ code: "PLUGIN_STATE_WRITE_FAILED" });
        expect(stages).toEqual(
          revocation === "transaction" ? ["transaction"] : ["transaction", "commit"],
        );
        await expect(store.lookup("key")).rejects.toThrow(/authority expired/u);
        expect(() => facts?.read()).toThrow(/authority expired/u);
        expect(await inspector.lookup("key")).toBe("before");
      } finally {
        facts?.release();
      }
    },
  );

  it.for(["update", "deleteIf"] as const)(
    "rechecks the published caller guard after a legacy %s callback",
    async (operation, { state }) => {
      let current = true;
      const options = { namespace: "legacy-caller", maxEntries: 10, env: state.env };
      const inspector = createPublishedPluginStateKeyedStore<string>("caller-owner", options);
      await inspector.register("key", "before");
      const store = createPublishedPluginStateKeyedStore<string>("caller-owner", options, () => {
        if (!current) {
          throw new Error("Caller authority expired");
        }
      });
      const writing =
        operation === "update"
          ? store.update("key", () => {
              current = false;
              return "denied";
            })
          : store.deleteIf("key", () => {
              current = false;
              return true;
            });
      await expect(writing).rejects.toMatchObject({ code: "PLUGIN_STATE_WRITE_FAILED" });
      expect(current).toBe(false);
      expect(await inspector.lookup("key")).toBe("before");
    },
  );
});

describe("plugin-state-store.runtime", () => {
  function setup(
    id: string,
    origin: PluginRecord["origin"] = "bundled",
    active = true,
    trustedOfficialInstall?: boolean,
    activateGlobalSideEffects?: boolean,
  ) {
    const record = pluginRecord({
      id,
      source: `/plugins/${id}/index.ts`,
      origin,
      trustedOfficialInstall,
    });
    const registry = createPluginRegistry({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      activateGlobalSideEffects,
      runtime: {
        state: {
          resolveStateDir,
          openBlobStore: unexpectedRuntimeCall,
          openKeyedStore: unexpectedRuntimeCall,
          openSyncKeyedStore: unexpectedRuntimeCall,
        },
      } as unknown as PluginRuntime,
    });
    registry.registry.plugins.push(record);
    if (active) {
      markPluginRegistryActive(registry.registry);
    }
    function addPlugin(pluginId: string, pluginOrigin: PluginRecord["origin"]) {
      const plugin = pluginRecord({
        id: pluginId,
        source: `/plugins/${pluginId}/index.ts`,
        origin: pluginOrigin,
      });
      registry.registry.plugins.push(plugin);
      return registry.createApi(plugin, { config: {} }).runtime.state;
    }
    return {
      record,
      registry,
      addPlugin,
      runtime: registry.createApi(record, { config: {} }).runtime.state,
    };
  }

  const keyedOptions = { namespace: "runtime", maxEntries: 10 };
  const blobOptions = { ...keyedOptions, maxBytesPerEntry: 1024, maxBytesPerNamespace: 4096 };

  it("returns an admitted comparison conflict when the plugin retires", async ({
    state: _state,
  }) => {
    const previous = setup("comparison-retirement");
    const store = previous.runtime.openKeyedStoreV2<string>(keyedOptions);
    const { comparison } = await store.observe!("key");
    await store.register("key", "current");
    replacementAdmission.observe = (stage) => {
      if (stage === "transaction") {
        markPluginRegistryRetired(previous.registry.registry);
      }
    };
    try {
      await expect(
        store.compareAndApply!("key", comparison, { operation: "update", action: "keep" }),
      ).resolves.toMatchObject({ status: "conflict", current: { value: "current" } });
      await expect(store.lookup("key")).rejects.toThrow(/runtime is no longer active/u);
    } finally {
      replacementAdmission.observe = undefined;
    }
  });

  it("keeps pending successor values out of retired guard predicates", async ({
    state: _state,
  }) => {
    const previous = setup("guard-retirement");
    const options = { ...keyedOptions, overflowPolicy: "reject-new" as const };
    const old = previous.runtime.openKeyedStore<string>(options);
    await old.register("key", "before");
    const observed: (string | undefined)[] = [];
    const guard = await preparePluginStateGuard(old, "key", (value) => observed.push(value));
    markPluginRegistryRetired(previous.registry.registry);
    const next = setup(previous.record.id).runtime.openKeyedStore<string>(options);
    const current = await next.observe!("key");
    const pending = next.compareAndApply!("key", current.comparison, {
      operation: "update",
      action: "set",
      value: "successor",
    });
    try {
      expect(() => guard!.assertCurrent()).toThrow(/runtime is no longer active/u);
      expect(observed).toEqual([]);
    } finally {
      guard?.release();
      await pending;
    }
    await expect(preparePluginStateRead(old, "key")).rejects.toThrow(
      /runtime is no longer active/u,
    );
  });

  it("refuses a Blob read waiting for storage when the plugin retires", async ({
    state: _state,
  }) => {
    const access = await import("../infra/gateway-state-owner.js");
    const previous = setup("pending-blob");
    const store = previous.runtime.openBlobStore<string>(blobOptions);
    await store.register("key", new Uint8Array([1]), "before");
    const started = createDeferredCore();
    const release = createDeferredCore();
    const prepare = access.prepareStateDatabaseReadAccess;
    const gate = vi
      .spyOn(access, "prepareStateDatabaseReadAccess")
      .mockImplementationOnce(async (admission) => {
        started.resolve();
        await release.promise;
        return prepare(admission);
      });
    const pending = store.lookup("key");
    try {
      await started.promise;
      markPluginRegistryRetired(previous.registry.registry);
      const next = setup(previous.record.id).runtime.openBlobStore<string>(blobOptions);
      await next.register("key", new Uint8Array([2]), "successor");
      release.resolve();
      await expect(pending).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: expect.stringMatching(/runtime is no longer active/u),
        }),
      });
    } finally {
      release.resolve();
      gate.mockRestore();
      await Promise.allSettled([pending]);
    }
  });

  it.for([true, false])(
    "refuses fresh state work while a superseded managed invocation drains (global=%s)",
    async (activateGlobalSideEffects, { state: _state }) => {
      const previous = setup(
        "overlapping-state-owner",
        "bundled",
        true,
        undefined,
        activateGlobalSideEffects,
      );
      const instance = getPluginInstance(previous.record)!;
      const old = previous.runtime;
      const sync = old.openSyncKeyedStore<string>(keyedOptions);
      const keyed = old.openKeyedStore<string>(keyedOptions);
      const v2 = old.openKeyedStoreV2<string>(keyedOptions);
      const blob = old.openBlobStore<string>(blobOptions);
      await keyed.register("key", "A");
      await blob.register("key", new Uint8Array([1]), "A");
      const started = createDeferredCore();
      const published = createDeferredCore();
      const attempts: Array<{ name: string; run: () => unknown }> = [
        { name: "sync write", run: () => sync.register("key", "late") },
        { name: "keyed write", run: () => keyed.register("key", "late") },
        { name: "V2 write", run: () => v2.register("key", "late") },
        { name: "native write", run: () => v2.deleteKeys!(["key"]) },
        { name: "Blob write", run: () => blob.register("key", new Uint8Array([3]), "late") },
        { name: "sync read", run: () => sync.lookup("key") },
        { name: "keyed read", run: () => keyed.lookup("key") },
        { name: "V2 read", run: () => v2.lookup("key") },
        { name: "Blob read", run: () => blob.lookup("key") },
        { name: "sync open", run: () => old.openSyncKeyedStore(keyedOptions) },
        { name: "keyed open", run: () => old.openKeyedStore(keyedOptions) },
        { name: "V2 open", run: () => old.openKeyedStoreV2(keyedOptions) },
        { name: "Blob open", run: () => old.openBlobStore(blobOptions) },
      ];
      const pending = instance.run(async () => {
        started.resolve();
        await published.promise;
        expect(instance.hasActiveCall).toBe(true);
        expect(
          capturePluginLifecycleAuthority(previous.registry.registry, previous.record, {
            admittedRuntime: true,
          })?.(),
        ).toBe(true);
        const results: Array<{ name: string; error?: string }> = [];
        for (const { name, run } of attempts) {
          try {
            await run();
            results.push({ name });
          } catch (error) {
            results.push({ name, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return results;
      });
      try {
        await started.promise;
        const successor = setup(previous.record.id);
        supersedePluginRegistry(previous.registry.registry);
        expect(instance.acceptingCalls).toBe(false);
        const current = successor.runtime.openKeyedStoreV2<string>(keyedOptions);
        const currentBlob = successor.runtime.openBlobStore<string>(blobOptions);
        await current.register("key", "B");
        await currentBlob.register("key", new Uint8Array([2]), "B");
        published.resolve();
        const results = await pending;
        expect.soft(results).toEqual(
          attempts.map(({ name }) => ({
            name,
            error: expect.stringMatching(/runtime is no longer active/u),
          })),
        );
        expect.soft(await current.lookup("key")).toBe("B");
        expect((await currentBlob.lookup("key"))?.metadata).toBe("B");
      } finally {
        published.resolve();
        await Promise.allSettled([pending]);
        await instance.dispose();
      }
    },
  );
  it.for(["runtime", "direct", "core", "withCurrent"] as const)(
    "preserves the %s action-authority binding and receiver through commit admission",
    async (entrypoint, { state }) => {
      const pluginId = `authority-receiver-${entrypoint}`;
      const runtime = setup(pluginId).runtime;
      const authority = {
        current: false,
        assertCurrent() {
          if (!this.current) {
            throw new Error("Action expired");
          }
        },
      };
      const open = (maxEntries: number) => {
        const options = { namespace: "receiver", maxEntries, env: state.env };
        if (entrypoint === "runtime") {
          return runtime.openKeyedStoreV2<string>(options, authority);
        }
        if (entrypoint === "direct") {
          return createPluginStateKeyedStoreV2<string>(pluginId, options, authority);
        }
        if (entrypoint === "core") {
          return createCorePluginStateKeyedStoreV2<string>(
            { ...options, ownerId: `core:${pluginId}` },
            authority,
          );
        }
        return runtime.openKeyedStore<string>(options).withCurrent!(authority);
      };
      expect(() => open(entrypoint === "withCurrent" ? 10 : 1)).toThrow("Action expired");
      authority.current = true;
      const store = open(10);
      authority.assertCurrent = () => {};
      await store.register("key", "before");
      expect(await store.lookup("key")).toBe("before");
      const stages: string[] = [];
      replacementAdmission.observe = (stage) => {
        stages.push(stage);
        if (stage === "commit") {
          authority.current = false;
        }
      };
      try {
        await expect(store.register("key", "denied")).rejects.toMatchObject({
          code: "PLUGIN_STATE_WRITE_FAILED",
        });
        expect([...new Set(stages)]).toEqual(["transaction", "commit"]);
      } finally {
        replacementAdmission.observe = undefined;
      }
      await expect(store.lookup("key")).rejects.toThrow("Action expired");
      authority.current = true;
      expect(await open(10).lookup("key")).toBe("before");
    },
  );

  it("does not reserve namespace options for a retired V2 open", async ({ state: _state }) => {
    const previous = setup("refused-v2-open");
    markPluginRegistryRetired(previous.registry.registry);
    const retiredOptions = { namespace: "retired", maxEntries: 1 };
    expect(() => previous.runtime.openKeyedStoreV2(retiredOptions)).toThrow(
      /runtime is no longer active/u,
    );
    const successor = setup(previous.record.id);
    const current = successor.runtime.openKeyedStoreV2<string>({
      ...retiredOptions,
      maxEntries: 10,
    });
    await current.register("key", "successor");
    expect(await current.lookup("key")).toBe("successor");
  });

  it.for(["keyed", "v2", "retained", "blob", "native"] as const)(
    "settles transaction-admitted %s writes across managed replacement",
    async (kind, { state: _state }) => {
      const previous = setup(`settlement-${kind}`);
      const open = (runtime: typeof previous.runtime) => {
        if (kind === "blob") {
          const store = runtime.openBlobStore<string>(blobOptions);
          return {
            write: (key: string, value: string) => store.register(key, new Uint8Array([1]), value),
            read: async (key: string) => (await store.lookup(key))?.metadata,
          };
        }
        const store =
          kind === "keyed"
            ? runtime.openKeyedStore<string>(keyedOptions)
            : runtime.openKeyedStoreV2<string>(
                kind === "retained"
                  ? { namespace: "settlement", retention: "retained" }
                  : keyedOptions,
              );
        return {
          write: (key: string, value: string) =>
            kind === "native" && value === "A"
              ? store.deleteKeys!([key])
              : store.register(key, value),
          read: (key: string) => store.lookup(key),
        };
      };
      const old = open(previous.runtime);
      await old.write("key", "before");
      let successor: ReturnType<typeof open> | undefined;
      let queued: Promise<unknown> | undefined;
      let later: Promise<unknown> | undefined;
      let replaced = false;
      const replace = (stage: string) => {
        if (stage === "transaction" && !replaced) {
          replaced = true;
          queued = old.write("queued", "denied");
          void queued.catch(() => {});
          markPluginRegistryRetired(previous.registry.registry);
          successor = open(setup(previous.record.id).runtime);
          later = successor.write("key", "B");
          void later.catch(() => {});
        }
      };
      replacementAdmission.observe = replace;
      try {
        await expect(old.write("key", "A")).resolves.toBeUndefined();
        expect(replaced).toBe(true);
        await expect(queued).rejects.toMatchObject({
          cause: expect.objectContaining({
            message: expect.stringMatching(/runtime is no longer active/u),
          }),
        });
        await expect(old.write("stale", "denied")).rejects.toThrow(/runtime is no longer active/u);
        await later;
        expect(await successor!.read("key")).toBe("B");
        expect(await successor!.read("queued")).toBeUndefined();
        expect(await successor!.read("stale")).toBeUndefined();
      } finally {
        replacementAdmission.observe = undefined;
        await Promise.allSettled([queued, later]);
      }
    },
  );
  async function ingress(origin: PluginRecord["origin"] = "bundled", id = "retained") {
    const { record, registry, runtime } = setup("ingress-owner", origin, true);
    const queue = runtime.openChannelIngressQueue<{ text: string }>({ now: () => 10 });
    await queue.enqueue(id, { text: "retained" });
    const claimed = await queue.claim(id, { ownerId: "previous" });
    expect(claimed).not.toBeNull();
    return { record, registry, queue, claimed };
  }

  afterEach(async () => {
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    resetPluginBlobStoreForTests();
    resetPluginStateStoreForTests();
  });

  it("warns once per legacy factory and leaves V2 factories silent", async ({ state: _state }) => {
    const pluginId = "sdk-state-factory-warning";
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const runtime = createPluginStateRuntimeStores(pluginId, () => {});
      createPluginStateKeyedStoreV2(pluginId, keyedOptions, { assertCurrent() {} });
      runtime.openKeyedStoreV2(keyedOptions);
      expect(warning).not.toHaveBeenCalled();
      createPluginStateSyncKeyedStore(pluginId, keyedOptions);
      createPluginStateSyncKeyedStore(pluginId, keyedOptions);
      runtime.openSyncKeyedStore(keyedOptions);
      runtime.openSyncKeyedStore(keyedOptions);
      expect(warning).toHaveBeenCalledTimes(2);
      for (const [method, replacement] of [
        ["createPluginStateSyncKeyedStore", "createPluginStateKeyedStoreV2"],
        ["api.runtime.state.openSyncKeyedStore", "api.runtime.state.openKeyedStoreV2"],
      ]) {
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining(`${method} is deprecated; use ${replacement}`),
          { code: "DEP_PLUGIN_SDK", type: "DeprecationWarning" },
        );
      }
      for (const [message] of warning.mock.calls) {
        expect(message).toContain("first January 2027 stable release");
      }
    } finally {
      warning.mockRestore();
    }
  });

  it("binds keyed stores to local plugin ids and keeps resolveStateDir", async ({ state }) => {
    const { addPlugin, runtime } = setup("discord", "config");

    expect(runtime.resolveStateDir()).toBe(state.stateDir);
    const observation = observeHostDataSql();
    const sql = observation.calls;
    try {
      const store = runtime.openKeyedStore<{ plugin: string }>(keyedOptions);
      await expect(store.registerIfAbsent("k", { plugin: "discord" })).resolves.toBe(true);
      await expect(store.registerIfAbsent("k", { plugin: "duplicate" })).resolves.toBe(false);

      const telegramStore = addPlugin("telegram", "workspace").openKeyedStore<{ plugin: string }>(
        keyedOptions,
      );
      await expect(telegramStore.lookup("k")).resolves.toBeUndefined();
      await expect(telegramStore.count?.()).resolves.toBe(0);
      await expect(store.count?.()).resolves.toBe(1);
      await expect(store.lookup("k")).resolves.toEqual({ plugin: "discord" });

      await store.register("temporary", { plugin: "discord" });
      await expect(store.consume("temporary")).resolves.toEqual({ plugin: "discord" });
      await store.register("deleted", { plugin: "discord" });
      await expect(store.delete("deleted")).resolves.toBe(true);
      await telegramStore.register("retained", { plugin: "telegram" });
      await store.clear();
      await expect(store.entries()).resolves.toEqual([]);
      await expect(telegramStore.lookup("retained")).resolves.toEqual({ plugin: "telegram" });
      for (const method of sql) {
        expect(method).not.toHaveBeenCalled();
      }
    } finally {
      observation.restore();
    }

    const syncStore = runtime.openSyncKeyedStore<{ plugin: string }>({
      namespace: "sync-runtime",
      maxEntries: 10,
    });
    expect(syncStore.registerIfAbsent("k", { plugin: "discord" })).toBe(true);
    expect(syncStore.lookup("k")).toEqual({ plugin: "discord" });
  });

  it("fences retained operations and range reads when the owning plugin closes", async ({
    state: _state,
  }) => {
    const { record, registry, runtime } = setup("history-owner", "config", true);
    const sourceOptions = { namespace: "history", maxEntries: 10 };
    const retainedOptions = { namespace: "history", retention: "retained" as const };
    const source = runtime.openKeyedStore<number>(sourceOptions);
    const retained = runtime.openKeyedStore<number>(retainedOptions);
    await source.register("legacy", 1);
    await retained.register("current", 2);
    const observed = await retained.observe!("current");
    const range = { keyStartInclusive: "a", keyEndExclusive: "z", limit: 10 };
    const detachedRead = retained.entriesInKeyRange!;
    const pendingMove = retained.moveEntriesFrom!({
      namespace: "history",
      entries: [{ sourceKey: "legacy", targetKey: "promoted" }],
    });
    revokePluginRecord(registry.registry, record);
    await expect(pendingMove).rejects.toThrow();
    for (const operation of [
      () => retained.register("denied", 3),
      () => retained.registerIfAbsent("denied", 3),
      () => retained.observe!("current"),
      () =>
        retained.compareAndApply!("current", observed.comparison, {
          operation: "update",
          action: "set",
          value: 3,
        }),
      () => retained.update!("current", () => 3),
      () => retained.deleteIf!("current", () => true),
      () => retained.deleteIfEqual!("current", 2),
      () => retained.lookup("current"),
      () => retained.lookupMany!(["current"]),
      () => retained.consume("current"),
      () => retained.delete("current"),
      () => retained.entries(),
      () => retained.count!(),
      () => retained.clear(),
      () => detachedRead(range),
      () => source.entriesInKeyRange!(range),
    ]) {
      await expect(operation()).rejects.toThrow();
    }
    expect(() => runtime.openKeyedStore(retainedOptions)).toThrow();
    const canonicalSource = createPluginStateKeyedStore<number>(record.id, sourceOptions);
    const canonicalRetained = createPluginStateKeyedStore<number>(record.id, retainedOptions);
    expect(await canonicalSource.lookup("legacy")).toBe(1);
    expect(await canonicalRetained.lookup("current")).toBe(2);
    expect(await canonicalRetained.lookup("promoted")).toBeUndefined();
    expect(await canonicalRetained.lookup("denied")).toBeUndefined();
  });

  it("preserves successor state against retired legacy and blob handles", async ({
    state: _state,
  }) => {
    const previous = setup("replacement-owner");
    const keyed = previous.runtime.openKeyedStore<string>(keyedOptions);
    const sync = previous.runtime.openSyncKeyedStore<string>(keyedOptions);
    const blob = previous.runtime.openBlobStore<string>(blobOptions);
    await keyed.register("key", "A");
    await blob.register("key", new Uint8Array([1]), "A");
    const observed = await keyed.observe!("key");
    const staged = setup("replacement-owner", "bundled", false);
    const stagedWrites = [
      async () => {
        const candidate = staged.runtime.openKeyedStoreV2<string>({
          ...keyedOptions,
          maxEntries: 1,
        });
        await candidate.register("candidate", "eviction");
      },
      async () => {
        const candidate = staged.runtime.openBlobStore<string>({ ...blobOptions, maxEntries: 1 });
        await candidate.register("candidate", new Uint8Array([3]), "eviction");
      },
    ];
    const stagedResults = await withPluginRegistryPreparationScope(staged.registry.registry, () =>
      Promise.allSettled(stagedWrites.map((run) => run())),
    );
    markPluginRegistryRetired(staged.registry.registry);
    expect(await keyed.lookup("key")).toBe("A");
    expect((await blob.lookup("key"))?.metadata).toBe("A");
    for (const result of stagedResults) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/incompatible options/u),
        }),
      });
    }
    markPluginRegistryRetired(previous.registry.registry);
    const next = setup("replacement-owner");
    const current = next.runtime.openKeyedStoreV2<string>(keyedOptions);
    const currentBlob = next.runtime.openBlobStore<string>(blobOptions);
    await current.register("key", "B");
    await currentBlob.register("key", new Uint8Array([2]), "B");
    const sibling = next.addPlugin("other-owner", "bundled").openKeyedStoreV2<string>(keyedOptions);
    await sibling.register("key", "other");
    markPluginRegistryActive(previous.registry.registry);
    const inactive = /runtime is no longer active/u;
    for (const operation of [
      () => keyed.register("key", "late"),
      () => keyed.registerIfAbsent("fresh", "late"),
      () => keyed.observe!("key"),
      () =>
        keyed.compareAndApply!("key", observed.comparison, {
          operation: "delete",
          action: "delete",
        }),
      () => keyed.update!("key", () => "late"),
      () => keyed.deleteIf!("key", () => true),
      () => keyed.deleteIfEqual!("key", "B"),
      () => keyed.lookup("key"),
      () => keyed.lookupMany!(["key"]),
      () => keyed.consume("key"),
      () => keyed.delete("key"),
      () => keyed.entries(),
      () => keyed.entriesInKeyRange!({ keyStartInclusive: "a", keyEndExclusive: "z", limit: 1 }),
      () => keyed.count!(),
      () => keyed.clear(),
      () => blob.register("key", new Uint8Array([3]), "late"),
      () => blob.registerIfAbsent("fresh", new Uint8Array([3]), "late"),
      () => blob.registerIfAbsentWithReceipt("fresh", new Uint8Array([3]), "late"),
      () => blob.lookup("key"),
      () => blob.entries(),
      () => blob.delete("key"),
      () => blob.deleteExpiredKey("key"),
      () => blob.deleteExpired(),
      () => blob.clear(),
    ]) {
      await expect(operation()).rejects.toThrow(inactive);
    }
    for (const operation of [
      () => sync.register("key", "late"),
      () => sync.registerIfAbsent("fresh", "late"),
      () => sync.update!("key", () => "late"),
      () => sync.deleteIf!("key", () => true),
      () => sync.lookup("key"),
      () => sync.lookupMany!(["key"]),
      () => sync.consume("key"),
      () => sync.delete("key"),
      () => sync.entries(),
      () => sync.count!(),
      () => sync.clear(),
      () => keyed.withCurrent!({ assertCurrent() {} }),
      () => previous.runtime.openKeyedStore(keyedOptions),
      () => previous.runtime.openKeyedStoreV2(keyedOptions),
      () => previous.runtime.openSyncKeyedStore(keyedOptions),
      () => previous.runtime.openBlobStore(blobOptions),
    ]) {
      expect(operation).toThrow(inactive);
    }
    expect(await current.lookup("key")).toBe("B");
    expect((await currentBlob.lookup("key"))?.metadata).toBe("B");
    expect(await sibling.lookup("key")).toBe("other");
  });

  it("fences revoked ingress reads, admission, and recovery", async ({ state }) => {
    const { record, registry, queue, claimed } = await ingress("config", "claimed");
    const entered = createDeferredCore();
    const releasePolicy = createDeferredCore<boolean>();
    const recovering = queue.recoverStaleClaims({
      now: 20,
      staleMs: 5,
      shouldRecover: () => {
        entered.resolve();
        return releasePolicy.promise;
      },
    });
    try {
      await entered.promise;
      const listing = queue.listClaims();
      const admission = queue.enqueue("denied", { text: "revoked" });
      revokePluginRecord(registry.registry, record);
      releasePolicy.resolve(false);
      await Promise.all([
        expectInactiveIngress(recovering),
        expectInactiveIngress(listing),
        expectInactiveIngress(admission),
      ]);
      const maintenance = createChannelIngressQueue({
        channelId: record.id,
        stateDir: state.stateDir,
      });
      expect(await maintenance.listClaims()).toEqual([claimed]);
      expect(await maintenance.listPending()).toEqual([]);
    } finally {
      releasePolicy.resolve(false);
      await recovering.catch(() => {});
    }
  });

  it.for(
    (["enqueue", "recovery"] as const).flatMap((operation) =>
      (["before", "after"] as const).map((revocation) => ({ operation, revocation })),
    ),
  )(
    "settles ingress $operation when its owner is revoked $revocation the commit grant",
    async ({ operation, revocation }, { state }) => {
      const { record, registry, queue, claimed } = await ingress();
      const stages: string[] = [];
      const admission = probe.admission(mutationAdmission, (request, grant, admit) => {
        stages.push(request.stage);
        if (request.stage === "commit" && revocation === "before") {
          revokePluginRecord(registry.registry, record);
        }
        admit(request, grant);
        if (request.stage === "commit" && revocation === "after") {
          revokePluginRecord(registry.registry, record);
        }
      });
      try {
        const writing =
          operation === "enqueue"
            ? queue.enqueue("admitted", { text: "new event" })
            : queue.recoverStaleClaims({ now: 20, staleMs: 5 });
        if (revocation === "before") {
          await expectInactiveIngress(writing);
        } else if (operation === "enqueue") {
          await expect(writing).resolves.toMatchObject({
            kind: "accepted",
            duplicate: false,
            record: { id: "admitted" },
          });
        } else {
          await expect(writing).resolves.toBe(1);
        }
        expect(stages).toEqual(["transaction", "commit"]);
        const inspector = createChannelIngressQueue({
          channelId: record.id,
          stateDir: state.stateDir,
          access: "read-only",
        });
        expect((await inspector.listPending()).map((row) => row.id)).toEqual(
          revocation === "before" ? [] : [operation === "enqueue" ? "admitted" : "retained"],
        );
        expect(await inspector.listClaims()).toEqual(
          operation === "recovery" && revocation === "after" ? [] : [claimed],
        );
      } finally {
        admission.mockRestore();
      }
    },
  );

  it("binds blob stores to untrusted plugin ids", async ({ state: _state }) => {
    const { addPlugin, runtime } = setup("diffs", "global");

    const store = runtime.openBlobStore<{ kind: string }>(blobOptions);
    await expect(
      store.registerIfAbsent("viewer", new Uint8Array([1, 2, 3]), { kind: "viewer" }),
    ).resolves.toBe(true);
    await expect(store.lookup("viewer")).resolves.toMatchObject({
      key: "viewer",
      metadata: { kind: "viewer" },
      sizeBytes: 3,
    });

    const otherStore = addPlugin("other", "bundled").openBlobStore<{ kind: string }>(blobOptions);
    await expect(otherStore.lookup("viewer")).resolves.toBeUndefined();
  });

  it("ignores plugin-supplied state directory overrides", async ({ state }) => {
    const { runtime } = setup("diffs", "global", true, true);
    const redirectedEnv = {
      ...state.env,
      OPENCLAW_STATE_DIR: `${state.stateDir}-redirected`,
    };

    const options = { ...blobOptions, namespace: "runtime-env", env: redirectedEnv };
    const store = runtime.openBlobStore<{ kind: string }>(options);
    await store.register("viewer", new Uint8Array([1]), { kind: "viewer" });

    await closeOpenClawStateDatabaseAsync();
    resetPluginBlobStoreForTests();
    const { db } = openOpenClawStateDatabase({ env: state.env });
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM plugin_blob_entries
             WHERE plugin_id = ? AND namespace = ? AND entry_key = ?`,
        )
        .get("diffs", "runtime-env", "viewer"),
    ).toEqual({ count: 1 });
  });
});

const invalidKey = "account\0resource";
const invalidInput = { code: "PLUGIN_STATE_INVALID_INPUT", operation: "register" };

it("rejects NUL registrations in synchronous fixtures", ({ state }) => {
  const store = createPluginStateSyncKeyedStoreForTests("fixture-plugin", {
    namespace: "portable-keys",
    maxEntries: 10,
    env: state.env,
  });
  expect(() => store.register(invalidKey, 1)).toThrow(expect.objectContaining(invalidInput));
  expect(() => store.registerIfAbsent(invalidKey, 1)).toThrow(
    expect.objectContaining(invalidInput),
  );
});

it.for(["async", "action", "v2"] as const)(
  "rejects NUL registrations while preserving %s fixture read bindings",
  async (mode, { state }) => {
    const options = { namespace: "portable-keys", maxEntries: 10, env: state.env };
    const store =
      mode === "v2"
        ? createPluginStateKeyedStoreV2ForTests<number>("fixture-plugin", options, {
            assertCurrent() {},
          })
        : mode === "action"
          ? createPluginStateKeyedStoreForTests<number>("fixture-plugin", options).withCurrent({
              assertCurrent() {},
            })
          : createPluginStateKeyedStoreForTests<number>("fixture-plugin", options);
    await expect(store.register(invalidKey, 1)).rejects.toMatchObject(invalidInput);
    await expect(store.registerIfAbsent(invalidKey, 1)).rejects.toMatchObject(invalidInput);
    await store.register("portable", 2);
    const prepared = await preparePluginStateRead(store, "portable");
    expect(prepared).toBeDefined();
    try {
      expect(prepared?.read()).toBe(2);
    } finally {
      prepared?.release();
    }
  },
);

it("keeps imported legacy SQLite NUL keys readable and consumable", async ({ state }) => {
  const options = { namespace: "portable-keys", maxEntries: 10, env: state.env };
  importPluginStateEntriesForDoctorForTests("fixture-plugin", options, [
    { key: invalidKey, value: 3, createdAt: Date.now() },
  ]);
  const sync = createPluginStateSyncKeyedStoreForTests<number>("fixture-plugin", options);
  const store = createPluginStateKeyedStoreForTests<number>("fixture-plugin", options);
  expect(sync.lookup(invalidKey)).toBe(3);
  expect(await store.entries()).toEqual([expect.objectContaining({ key: invalidKey, value: 3 })]);
  expect(await store.consume(invalidKey)).toBe(3);
  expect(sync.lookup(invalidKey)).toBeUndefined();
});
