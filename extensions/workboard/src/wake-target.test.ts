import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import type { SessionReferenceGateway } from "./sessions-board-references.js";
import type { WorkboardStore } from "./store.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

function readableSessions(keys: readonly string[]): SessionReferenceGateway {
  const readable = new Set(keys);
  return {
    withSessionFacts: async (selection, run) =>
      run({
        sessions: (selection.sessionKeys ?? [])
          .filter((key) => readable.has(key))
          .map((key) => ({ key })),
      } as never),
  } as SessionReferenceGateway;
}

function toolsFor(
  store: WorkboardStore,
  context: OpenClawPluginToolContext,
  gateway = readableSessions([]),
) {
  const tools = new Map(
    createWorkboardTools({ store, context, gateway }).map((tool) => [tool.name, tool]),
  );
  return {
    schema: (name: string) => expectDefined(tools.get(name), name).parameters,
    run: async (name: string, params: Record<string, unknown>) => {
      const result = await expectDefined(tools.get(name), name).execute(name, params);
      return (result.details as { card: WorkboardCard }).card;
    },
  };
}

const wakeOf = (card: WorkboardCard | undefined) => card?.metadata?.automation?.wakeSessionKey;

describe("Workboard wake target", () => {
  it("defaults an agent card to its creator session and honors explicit targets", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolsFor(
      store,
      { agentId: "main", sessionKey: "agent:main:lead" },
      readableSessions(["agent:ops:watch"]),
    );
    expect(wakeOf(await tools.run("workboard_create", { title: "Default" }))).toBe(
      "agent:main:lead",
    );
    expect(
      wakeOf(await tools.run("workboard_create", { title: "Quiet", wakeOnMove: false })),
    ).toBeUndefined();
    expect(
      wakeOf(
        await tools.run("workboard_create", { title: "Ops", wakeSessionKey: "agent:ops:watch" }),
      ),
    ).toBe("agent:ops:watch");
    await expect(
      tools.run("workboard_create", { title: "Hidden", wakeSessionKey: "agent:ops:private" }),
    ).rejects.toThrow("That session isn't available to you. Choose a session you can read.");
    await expect(
      tools.run("workboard_create", {
        title: "Both",
        wakeOnMove: false,
        wakeSessionKey: "agent:ops:watch",
      }),
    ).rejects.toThrow("Pass wakeSessionKey or wakeOnMove: false, not both.");
    expect(Value.Check(tools.schema("workboard_create"), { title: "x", wakeSessionKey: 3 })).toBe(
      false,
    );
    expect((await store.list()).map((card) => card.title)).toEqual(["Default", "Quiet", "Ops"]);
  });

  it("leaves manual, unbound and legacy cards without an implicit wake", async () => {
    const store = createWorkboardSqliteTestStore();
    expect(wakeOf(await store.create({ title: "Manual" }))).toBeUndefined();
    const unbound = toolsFor(store, { agentId: "main" });
    expect(wakeOf(await unbound.run("workboard_create", { title: "Unbound" }))).toBeUndefined();
    const legacy = await store.create({
      title: "Legacy",
      metadata: { automation: { wakeSessionKey: "agent:main:lead" } },
    });
    expect(wakeOf(legacy)).toBeUndefined();
  });

  it("keeps long creator sessions and creates cards from non-agent sessions without a wake", async () => {
    const store = createWorkboardSqliteTestStore();
    const longKey = `agent:main:${"x".repeat(300)}`;
    const tooLong = `agent:main:${"y".repeat(510)}`;
    expect(
      wakeOf(
        await toolsFor(store, { agentId: "main", sessionKey: longKey }).run("workboard_create", {
          title: "Long",
        }),
      ),
    ).toBe(longKey);
    const global = toolsFor(store, { agentId: "main", sessionKey: "global" });
    expect(wakeOf(await global.run("workboard_create", { title: "Global" }))).toBeUndefined();
    await expect(
      global.run("workboard_create", { title: "Own", wakeOnMove: true }),
    ).rejects.toThrow("wakeSessionKey must be an agent session key");
    await expect(
      global.run("workboard_create", { title: "Named", wakeSessionKey: "global" }),
    ).rejects.toThrow("wakeSessionKey must be an agent session key");
    await expect(
      toolsFor(
        store,
        { agentId: "main", sessionKey: "agent:main:lead" },
        readableSessions([tooLong]),
      ).run("workboard_create", { title: "Too long", wakeSessionKey: tooLong }),
    ).rejects.toThrow("wakeSessionKey");
    expect((await store.list()).map((card) => card.title)).toEqual(["Long", "Global"]);
  });

  it("ignores wake targets in Gateway specify and decompose input", async () => {
    const store = createWorkboardSqliteTestStore();
    const { api, invoke } = createGatewayMethodCapture();
    Object.assign(api.runtime, { gateway: readableSessions([]) });
    registerWorkboardGatewayMethods({ api: api as OpenClawPluginApi, store });
    const card = await toolsFor(store, { agentId: "main", sessionKey: "agent:main:lead" }).run(
      "workboard_create",
      { title: "Rough", status: "triage" },
    );

    const specified = await invoke("workboard.cards.specify", {
      id: card.id,
      summary: "Clear scope",
      wakeSessionKey: "agent:ops:private",
    });
    expect(specified.mock.calls[0]?.[0]).toBe(true);
    expect(await store.get(card.id)).toMatchObject({
      status: "todo",
      metadata: { automation: { wakeSessionKey: "agent:main:lead" } },
    });

    const parent = await store.create({ title: "Parent" });
    const split = await invoke("workboard.cards.decompose", {
      id: parent.id,
      children: [{ title: "Child", wakeSessionKey: "agent:ops:private" }],
    });
    expect(split.mock.calls[0]?.[0]).toBe(true);
    const [child] = (
      expectDefined(split.mock.calls[0], "decompose response")[1] as { children: WorkboardCard[] }
    ).children;
    expect(wakeOf(await store.get(expectDefined(child, "child").id))).toBeUndefined();
  });

  it("changes and clears the wake target through workboard_update", async () => {
    const store = createWorkboardSqliteTestStore();
    const tools = toolsFor(
      store,
      { agentId: "main", sessionKey: "agent:main:lead" },
      readableSessions(["agent:ops:watch"]),
    );
    const card = await store.create({ title: "Shared" });
    expect(wakeOf(await tools.run("workboard_update", { id: card.id, wakeOnMove: true }))).toBe(
      "agent:main:lead",
    );
    expect(
      wakeOf(
        await tools.run("workboard_update", { id: card.id, wakeSessionKey: "agent:ops:watch" }),
      ),
    ).toBe("agent:ops:watch");
    await expect(
      tools.run("workboard_update", { id: card.id, wakeSessionKey: "agent:ops:private" }),
    ).rejects.toThrow("That session isn't available to you. Choose a session you can read.");
    expect(
      wakeOf(await tools.run("workboard_update", { id: card.id, wakeSessionKey: null })),
    ).toBeUndefined();
    await tools.run("workboard_update", { id: card.id, wakeOnMove: true });
    expect(
      wakeOf(await tools.run("workboard_update", { id: card.id, wakeOnMove: false })),
    ).toBeUndefined();
    expect(
      Value.Check(tools.schema("workboard_update"), { id: card.id, wakeSessionKey: null }),
    ).toBe(true);
  });

  it("lets the operator set, refuse and clear a wake target through the Gateway", async () => {
    const store = createWorkboardSqliteTestStore();
    const { api, invoke } = createGatewayMethodCapture();
    Object.assign(api.runtime, { gateway: readableSessions(["agent:ops:watch"]) });
    registerWorkboardGatewayMethods({ api: api as OpenClawPluginApi, store });
    const created = (await invoke("workboard.cards.create", { title: "From the UI" })).mock
      .calls[0]?.[1] as { card: WorkboardCard };
    expect(wakeOf(created.card)).toBeUndefined();
    const id = created.card.id;

    const set = await invoke("workboard.cards.update", {
      id,
      patch: { wakeSessionKey: "agent:ops:watch" },
    });
    expect(set.mock.calls[0]?.[0]).toBe(true);
    expect(wakeOf(await store.get(id))).toBe("agent:ops:watch");

    const hidden = await invoke("workboard.cards.update", {
      id,
      patch: { wakeSessionKey: "agent:ops:private" },
    });
    expect(hidden.mock.calls[0]?.[2]?.message).toBe(
      "That session isn't available to you. Choose a session you can read.",
    );
    const smuggled = await invoke("workboard.cards.update", {
      id,
      patch: { metadata: { automation: { wakeSessionKey: "agent:ops:private" } } },
    });
    expect(smuggled.mock.calls[0]?.[0]).toBe(true);
    const malformed = await invoke("workboard.cards.update", {
      id,
      patch: { wakeSessionKey: "main" },
    });
    expect(malformed.mock.calls[0]?.[2]?.message).toBe(
      "wakeSessionKey must be an agent session key, such as agent:main:main.",
    );
    expect(wakeOf(await store.get(id))).toBe("agent:ops:watch");

    await invoke("workboard.cards.update", { id, patch: { wakeSessionKey: null } });
    expect(wakeOf(await store.get(id))).toBeUndefined();
  });
});
