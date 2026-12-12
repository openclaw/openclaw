import { randomUUID } from "node:crypto";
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
import { handleGatewayRequest } from "../src/gateway/server-methods.js";
import { pluginHostHookHandlers } from "../src/gateway/server-methods/plugin-host-hooks.js";
import type { GatewayClient } from "../src/gateway/server-methods/types.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { createPluginRecord } from "../src/plugins/status.test-fixtures.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

const fixture = createFeatureActionFixture();
type Fixture = ReturnType<typeof fixture>;
type Dispatch = (
  actionId:
    | "status"
    | "stores_snapshot"
    | "stores_change"
    | "stores_change_status"
    | "maintenance_status"
    | "scribe_preflight"
    | "agent_query"
    | "agent_action"
    | "records_detail"
    | "save_page",
  payload: Record<string, unknown>,
  guard: () => void,
) => Promise<unknown>;

async function withRegisteredFeature(
  run: (f: Fixture, dispatch: Dispatch) => Promise<void>,
  seed = true,
  options?: Parameters<typeof fixture>[0],
) {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const f = fixture(options);
    if (seed) {
      expect(await f.seed("Owner plan")).toMatchObject({ state: "published" });
    }
    const { config, registry } = createPluginRegistryFixture(f.config);
    registerTestPlugin({
      config,
      registry,
      record: createPluginRecord({ id: "knowledge" }),
      register: (api) => f.register(api),
    });
    const owner = createPluginRegistryOwner(registry.registry);
    setActivePluginRegistry(registry.registry);
    const methodRegistry = createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
      registry.registry,
    );
    const dispatch: Dispatch = async (actionId, payload, sessionMutationCommitGuard) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: {
          id: randomUUID(),
          type: "req",
          method: "plugins.sessionAction",
          params: { pluginId: "knowledge", actionId, payload },
        },
        methodRegistry,
        client: {
          connId: "knowledge-feature-one-use",
          connect: { role: "operator", scopes: ["operator.admin"] },
        } as GatewayClient,
        isWebchatConnect: () => false,
        sessionMutationCommitGuard,
        respond,
        context: {
          ...createDirectChatContext({ getRuntimeConfig: () => f.config }),
          getGatewayMethodRegistry: () => methodRegistry,
        },
      });
      expect(respond.mock.calls).toHaveLength(1);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      return respond.mock.calls[0]?.[1];
    };
    try {
      await run(f, dispatch);
    } finally {
      await owner.close();
      await disposePluginRegistryInstances(registry.registry);
      await clearActivePluginRegistry();
    }
  });
}

it.each([
  { name: "populated", seed: true, provision: false, store: "ready", records: 1 },
  { name: "empty", seed: false, provision: true, store: "ready", records: 0 },
  { name: "unprovisioned", seed: false, provision: false, store: "unprovisioned", records: 0 },
])("discloses $name Knowledge status through a one-use action guard", async (state) => {
  await withRegisteredFeature(async (f, dispatch) => {
    if (state.provision) {
      expect(await f.titles()).toEqual([]);
    }
    const expected = {
      ok: true,
      result: {
        service: "knowledge",
        agent: "main",
        store: state.store,
        scope: "private",
        writesEnabled: true,
        records: state.records,
        validRecords: state.records,
        ...(state.store === "unprovisioned"
          ? { vault: "", live: "stopped", ontologyAvailable: false }
          : { vault: expect.stringMatching(/.+/) }),
      },
    };
    expect(await dispatch("status", {}, () => {})).toMatchObject(expected);
    const refuse = vi.fn(() => {
      throw new Error("status disclosure refused");
    });
    const refused = await dispatch("status", {}, refuse);
    expect(refused).toMatchObject({ ok: false, error: "status disclosure refused" });
    expect(refused).not.toHaveProperty("result");
    expect(refuse).toHaveBeenCalledOnce();
    let effectCalls = 0;
    const response = await dispatch("status", {}, () => {
      if (++effectCalls > 1) {
        throw new Error("status effect already consumed");
      }
    });
    expect({ response, effectCalls }).toMatchObject({ response: expected, effectCalls: 1 });
    expect(await dispatch("status", {}, () => {})).toMatchObject(expected);
  }, state.seed);
});

it("discloses an ordinary Knowledge browse through a one-use action guard", async () => {
  await withRegisteredFeature(async (f, dispatch) => {
    const expected = {
      ok: true,
      result: { records: [expect.objectContaining({ title: "Owner plan" })] },
    };
    expect(await dispatch("records_detail", {}, () => {})).toMatchObject(expected);
    const refuse = vi.fn(() => {
      throw new Error("disclosure refused");
    });
    const refused = await dispatch("records_detail", {}, refuse);
    expect(refused).toMatchObject({ ok: false, error: "disclosure refused" });
    expect(refused).not.toHaveProperty("result");
    expect(refuse).toHaveBeenCalledOnce();
    let effectCalls = 0;
    const response = await dispatch("records_detail", {}, () => {
      if (++effectCalls > 1) {
        throw new Error("effect already consumed");
      }
    });
    expect({ response, effectCalls, persisted: await f.titles() }).toMatchObject({
      response: expected,
      effectCalls: 1,
      persisted: ["Owner plan"],
    });
  });
});

it("publishes an allowed ordinary Knowledge write through a one-use action guard", async () => {
  await withRegisteredFeature(async (f, dispatch) => {
    const save = (title: string, guard: () => void) =>
      dispatch(
        "save_page",
        { requestId: randomUUID(), title, type: "note", body: title + " body." },
        guard,
      );
    expect(await save("Control write", () => {})).toMatchObject({
      ok: true,
      result: { state: "published" },
    });
    expect(await f.titles()).toStrictEqual(["Control write", "Owner plan"]);
    const refuse = vi.fn(() => {
      throw new Error("publication refused");
    });
    expect(await save("Refused write", refuse)).toMatchObject({
      ok: false,
      error: "publication refused",
    });
    expect(refuse).toHaveBeenCalledOnce();
    expect(await f.titles()).toStrictEqual(["Control write", "Owner plan"]);
    let effectCalls = 0;
    const response = await save("One-use write", () => {
      if (++effectCalls > 1) {
        throw new Error("effect already consumed");
      }
    });
    expect({ response, effectCalls, persisted: await f.titles() }).toMatchObject({
      response: { ok: true, result: { state: "published" } },
      effectCalls: 1,
      persisted: ["Control write", "One-use write", "Owner plan"],
    });
  });
});

it.each([
  {
    name: "store inventory with counts",
    actionId: "stores_snapshot",
    payload: {},
    expected: {
      ok: true,
      result: {
        stores: expect.arrayContaining([
          expect.objectContaining({ binding: "agent:main", records: 1 }),
        ]),
      },
    },
  },
  {
    name: "store inventory without counts",
    actionId: "stores_snapshot",
    payload: { includeRecordCounts: false },
    expected: {
      ok: true,
      result: {
        stores: expect.arrayContaining([
          expect.objectContaining({ binding: "agent:main", records: null }),
        ]),
      },
    },
  },
  {
    name: "missing assignment receipt",
    actionId: "stores_change_status",
    payload: { requestId: "00000000-0000-4000-8000-000000000001" },
    expected: { ok: true, result: { outcome: "not-applied" } },
  },
  {
    name: "maintenance status",
    actionId: "maintenance_status",
    payload: {},
    expected: { ok: true, result: { writesEnabled: true, jobs: ["relink"] } },
  },
  {
    name: "Scribe preflight",
    actionId: "scribe_preflight",
    payload: { agent: "main", scribe: "memory" },
    expected: { ok: true, result: { missing: expect.any(Array) } },
  },
  {
    name: "unknown proxied query",
    actionId: "agent_query",
    payload: { agent: "main", operation: "missing_operation", input: {} },
    expected: { ok: false, error: "Unknown query operation: missing_operation." },
  },
  {
    name: "unknown proxied agent",
    actionId: "agent_query",
    payload: { agent: "ghost", operation: "status", input: {} },
    expected: { ok: false, error: "Unknown agent." },
  },
  {
    name: "invalid proxied input",
    actionId: "agent_query",
    payload: { agent: "main", operation: "status", input: { extra: true } },
    expected: { ok: false, error: "Invalid input for status." },
  },
  {
    name: "unknown proxied action",
    actionId: "agent_action",
    payload: { agent: "main", operation: "missing_operation", input: {} },
    expected: { ok: false, error: "Unknown action operation: missing_operation." },
  },
] as const)("cutover fences $name at disclosure", async ({ actionId, payload, expected }) => {
  await withRegisteredFeature(async (_f, dispatch) => {
    const control = await dispatch(actionId, payload, () => {});
    expect(control, JSON.stringify(control)).toMatchObject(expected);
    let effectCalls = 0;
    const response = await dispatch(actionId, payload, () => {
      if (++effectCalls > 1) {
        throw new Error("cutover effect already consumed");
      }
    });
    expect.soft({ response, effectCalls }).toMatchObject({ response: expected, effectCalls: 1 });
    const refuse = vi.fn(() => {
      throw new Error("cutover disclosure refused");
    });
    const refused = await dispatch(actionId, payload, refuse);
    expect.soft(refused).toMatchObject({ ok: false, error: "cutover disclosure refused" });
    expect.soft(refused).not.toHaveProperty("result");
    expect.soft(refuse).toHaveBeenCalledOnce();
  });
});

it("cutover keeps assignment publication and its receipt on one effect guard", async () => {
  await withRegisteredFeature(
    async (f, dispatch) => {
      const before = { shared: { agents: ["research"] } };
      expect(f.assignments()).toEqual(before);
      const change = async (guard: () => void) =>
        dispatch(
          "stores_change",
          {
            requestId: randomUUID(),
            expectedRevision: await f.revision(),
            agent: "research",
            change: { kind: "use_own" },
          },
          guard,
        );
      const refuse = vi.fn(() => {
        throw new Error("assignment publication refused");
      });
      const refused = await change(refuse);
      expect.soft(refused).not.toHaveProperty("result.snapshot");
      expect.soft(refuse).toHaveBeenCalledOnce();
      expect(f.assignments()).toEqual(before);
      let effectCalls = 0;
      const response = await change(() => {
        if (++effectCalls > 1) {
          throw new Error("assignment effect already consumed");
        }
      });
      expect({ response, effectCalls, assignments: f.assignments() }).toMatchObject({
        response: {
          ok: true,
          result: {
            outcome: "applied",
            snapshot: {
              stores: expect.arrayContaining([
                expect.objectContaining({ binding: "agent:main", records: 1 }),
              ]),
            },
          },
        },
        effectCalls: 1,
        assignments: { shared: { agents: [] } },
      });
    },
    true,
    { agents: ["main", "research"], stores: { shared: { agents: ["research"] } } },
  );
});
