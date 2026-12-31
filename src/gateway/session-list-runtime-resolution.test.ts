import { expect, it, vi } from "vitest";
import * as harnessPolicy from "../agents/harness/policy.js";
import { registerAgentHarness } from "../agents/harness/registry.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { filterSessionEntries } from "./session-list-filters.js";
import * as sessionRowModelFacts from "./session-row-model-facts.js";
import * as rowReads from "./session-row-projection-materialize.js";
import { listRows, writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import { withSessionRowProjectionState } from "./session-row-projection.test-support.js";
import { prepareSessionRowSelection } from "./session-utils-list.js";
import * as sessionModels from "./session-utils-model.js";

it("projects thinking only for selected rows across repeated session lists", async () => {
  await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    withSessionRowProjectionState(async (create) => {
      let cfg: OpenClawConfig = { agents: { defaults: { model: "fixture/first" } } };
      setRuntimeConfigSnapshot(cfg);
      const key = "agent:main:archived-0";
      const entry = { archivedAt: 1, updatedAt: 2, thinkingLevel: "low" };
      writeRow(key, entry);
      for (let index = 1; index < 12; index++) {
        writeRow(`agent:main:archived-${index}`, { archivedAt: 1, thinkingLevel: "off" });
      }
      const firstModel = {
        provider: "fixture",
        id: "first",
        name: "First",
        reasoning: true,
        contextWindow: 8192,
        contextTokens: 8192,
      };
      let catalog = [firstModel];
      const projection = await create({
        cfg,
        getConfig: () => cfg,
        getModelCatalog: async () => catalog,
      });
      await projection.prepareSelection({ includeCatalog: true });
      using thinking = vi.spyOn(sessionModels, "resolveGatewaySessionThinkingProjectionInternal");
      const list = (search: string) => listRows(projection, { search, archived: true, limit: 1 });

      for (let request = 0; request < 4; request++) {
        expect((await list("codex")).sessions).toEqual([]);
      }
      expect(thinking).not.toHaveBeenCalled();

      const expectFirst = async (
        search: string,
        model: string,
        contextTokens: number,
        thinkingLevel = "low",
      ) => {
        expect((await list(search)).sessions).toMatchObject([
          { key, model, contextTokens, thinkingLevel },
        ]);
      };
      for (let request = 0; request < 4; request++) {
        await expectFirst("openclaw", "first", 8192);
      }
      expect(thinking).toHaveBeenCalledOnce();

      catalog = [{ ...firstModel, contextWindow: 16_384, contextTokens: 16_384 }];
      notifyPreparedModelRuntimePublication({
        phase: "catalog-published",
        modelFactsChanged: true,
      });
      await projection.prepareSelection({ includeCatalog: true });
      await expectFirst("openclaw", "first", 16_384);

      cfg = { agents: { defaults: { model: "fixture/second" } } };
      setRuntimeConfigSnapshot(cfg);
      expect((await list("first")).sessions).toEqual([]);
      expect((await list("second")).sessions).toMatchObject([{ key, model: "second" }]);

      writeRow(key, {
        ...entry,
        providerOverride: "fixture",
        modelOverride: "first",
        thinkingLevel: "high",
      });
      await expectFirst("first", "first", 16_384, "high");
    }, true),
  );
});

it("shares runtime decisions while projecting a cold page in one materialization slice", async () => {
  await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    withSessionRowProjectionState(async (create) => {
      const cfg: OpenClawConfig = { agents: { defaults: { model: "fixture/first" } } };
      setRuntimeConfigSnapshot(cfg);
      const queries = Array.from({ length: 12 }, (_, index) => ({
        agentId: "main",
        key: `agent:main:archived-${index}`,
      }));
      for (const { key } of queries) {
        writeRow(key, { archivedAt: 1 });
      }
      const projection = await create({ cfg, modelCatalog: [] });
      await projection.prepareSelection();
      using policy = vi.spyOn(harnessPolicy, "resolveAgentHarnessPolicy");
      using clock = vi.spyOn(performance, "now");
      clock.mockReturnValue(0);
      const rows = await projection.withPreparedExactRows(
        () => queries,
        () => queries.map((query) => projection.snapshot(query).row),
      );
      expect(rows).toHaveLength(12);
      expect(rows.every((row) => row?.agentRuntime?.id === "openclaw")).toBe(true);
      expect(policy).toHaveBeenCalledOnce();
    }, true),
  );
});

it("rejects stale model facts when a session is replaced under the same key", async () => {
  await withSessionRowProjectionState(async (create) => {
    const cfg = { agents: { defaults: { model: "fixture/first" } } };
    setRuntimeConfigSnapshot(cfg);
    const key = "agent:main:replaced";
    writeRow(key, { sessionId: "original", archivedAt: 1 });
    const projection = await create({ cfg, modelCatalog: [] });
    const select = async () => {
      await projection.prepareSelection();
      return projection.selectEntries({ key })[0]!;
    };
    const previous = await select();
    writeRow(key, {
      sessionId: "replacement",
      archivedAt: 1,
      updatedAt: 2,
      providerOverride: "fixture",
      modelOverride: "second",
    });
    const current = await select();

    expect(() => projection.modelFacts(previous, true)).toThrow(
      "Session changed while preparing search facts",
    );
    expect(projection.modelFacts(current, true).selectedModel?.model).toBe("second");
  });
});

it("resolves cold search runtimes per agent and selection, observing later runtime and config changes", async () => {
  await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    withSessionRowProjectionState(async (create) => {
      const runtime = "fixture-runtime";
      const register = (supported: boolean) =>
        registerAgentHarness({
          id: runtime,
          label: "Fixture runtime",
          supports: () => ({ supported, fallbackRuntime: "openclaw" }),
          runAttempt: async () => {
            throw new Error("Search must not run an agent");
          },
        });
      register(true);
      const models = (first: string, second: string) => ({
        "fixture/first": { agentRuntime: { id: first } },
        "fixture/second": { agentRuntime: { id: second } },
      });
      let cfg: OpenClawConfig = {
        agents: {
          defaults: { model: "fixture/first" },
          entries: {
            alpha: { models: models("openclaw", runtime) },
            beta: { models: models(runtime, "openclaw") },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const variants: Array<[string, Partial<SessionEntry>]> = [
        ["default", {}],
        ["model", { providerOverride: "fixture", modelOverride: "second" }],
        ["pinned", { agentHarnessId: runtime, modelSelectionLocked: true }],
        [
          "plugin",
          { agentHarnessId: runtime, modelSelectionLocked: true, pluginOwnerId: "fixture" },
        ],
        ["override", { agentRuntimeOverride: runtime }],
      ];
      for (const agentId of ["alpha", "beta"]) {
        for (const [variant, entry] of variants) {
          for (let index = 0; index < 12; index++) {
            writeRow(`agent:${agentId}:${variant}-${index}`, { archivedAt: 1, ...entry }, agentId);
          }
        }
      }
      const projection = await create({ cfg, getConfig: () => cfg, modelCatalog: [] });
      const read = async () => {
        await projection.prepareSelection();
        return filterSessionEntries(
          prepareSessionRowSelection(
            projection,
            { search: "openclaw", archived: true },
            { metadataPrepared: true },
          ),
        ).entries.map(([key]) => key);
      };
      await projection.prepareSelection();
      using policy = vi.spyOn(harnessPolicy, "resolveAgentHarnessPolicy");
      const first = await read();
      expect(first).toHaveLength(36);
      expect(first.every((key) => /^agent:(alpha:(default|plugin)|beta:model)-/u.test(key))).toBe(
        true,
      );
      expect(policy).toHaveBeenCalledTimes(8);
      expect(
        Object.fromEntries(
          ["alpha", "beta"].map((agentId) => [
            agentId,
            policy.mock.calls.filter(
              ([params]) =>
                params.agentScope?.kind === "prepared" && params.agentScope.agentId === agentId,
            ).length,
          ]),
        ),
      ).toEqual({ alpha: 4, beta: 4 });

      register(false);
      expect(await read()).toHaveLength(96);
      register(true);
      cfg = {
        ...cfg,
        agents: {
          ...cfg.agents,
          entries: {
            ...cfg.agents!.entries,
            alpha: { models: models(runtime, runtime) },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const changed = await read();
      expect(changed).toHaveLength(12);
      expect(changed.every((key) => key.startsWith("agent:beta:model-"))).toBe(true);
    }, true),
  );
});

it("keeps cold search model facts apart for ACP-keyed rows", async () => {
  await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    withSessionRowProjectionState(async (create) => {
      const cfg: OpenClawConfig = { agents: { defaults: { model: "fixture/first" } } };
      setRuntimeConfigSnapshot(cfg);
      const ran = { archivedAt: 1, modelProvider: "fixture", model: "ran" };
      writeRow("agent:main:acp:before", ran);
      writeRow("agent:main:plain", ran);
      writeRow("agent:main:acp:zafter", ran);

      const projection = await create({ cfg, modelCatalog: [] });
      await projection.prepareSelection();
      using readModelFacts = vi.spyOn(sessionRowModelFacts, "readSessionRowModelFacts");
      const matched = filterSessionEntries(
        prepareSessionRowSelection(
          projection,
          { search: "first", archived: true },
          { metadataPrepared: true },
        ),
      ).entries.map(([key]) => key);

      expect(matched).toEqual(["agent:main:plain"]);
      expect(readModelFacts).toHaveBeenCalledTimes(3);
    }, true),
  );
});

it("deduplicates cold search model facts per distinct signature while preserving parent inheritance", async () => {
  await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    withSessionRowProjectionState(async (create) => {
      const cfg: OpenClawConfig = { agents: { defaults: { model: "fixture/first" } } };
      setRuntimeConfigSnapshot(cfg);
      for (let index = 0; index < 20; index++) {
        writeRow(`agent:main:default-${index}`, { archivedAt: 1 });
      }
      for (let index = 0; index < 5; index++) {
        writeRow(`agent:main:override-${index}`, {
          archivedAt: 1,
          providerOverride: "fixture",
          modelOverride: "second",
        });
      }
      for (let index = 0; index < 5; index++) {
        writeRow(`agent:main:third-${index}`, {
          archivedAt: 1,
          providerOverride: "fixture",
          modelOverride: "third",
        });
      }
      writeRow("agent:main:parent", {
        archivedAt: 1,
        providerOverride: "fixture",
        modelOverride: "second",
      });
      writeRow("agent:main:child", {
        archivedAt: 1,
        parentSessionKey: "agent:main:parent",
      });

      const projection = await create({ cfg, modelCatalog: [] });
      await projection.prepareSelection();
      using readModelFacts = vi.spyOn(sessionRowModelFacts, "readSessionRowModelFacts");
      using resolveRow = vi.spyOn(rowReads, "lookupSessionRow");

      const matched = filterSessionEntries(
        prepareSessionRowSelection(
          projection,
          { search: "second", archived: true },
          { metadataPrepared: true },
        ),
      ).entries.map(([key]) => key);

      expect(matched.toSorted()).toEqual([
        "agent:main:child",
        "agent:main:override-0",
        "agent:main:override-1",
        "agent:main:override-2",
        "agent:main:override-3",
        "agent:main:override-4",
        "agent:main:parent",
      ]);
      expect(readModelFacts).toHaveBeenCalledTimes(3);
      expect(resolveRow).not.toHaveBeenCalled();
    }, true),
  );
});
