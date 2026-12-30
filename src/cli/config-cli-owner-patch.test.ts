import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeConfigPatchReplacePaths } from "../config/patch-replace-paths.js";
import { resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { bindConfigOwner } from "./config-cli-owner-patch.js";

let lastCommitted: unknown;

async function commitThroughOwner(
  change: { previous: OpenClawConfig; next: OpenClawConfig },
  owner: { hash?: string; config?: unknown } = {},
  patchResponse: Record<string, unknown> = {},
  replaceObjectPaths?: string[][],
) {
  const env = { OPENCLAW_CONFIG_PATH: path.resolve("synthetic-owner", "openclaw.json") };
  const sent: Record<string, unknown>[] = [];
  const requestOwner = async <R>(method: string, params: Record<string, unknown>): Promise<R> => {
    if (method !== "config.get") {
      sent.push(params);
    }
    // SAFETY: both synthetic responses match the fields the binder reads.
    return (
      method === "config.get" ? { path: resolveConfigPath(env), ...owner } : patchResponse
    ) as R;
  };
  const commit = await withDatabaseEngineSelection(
    { effectiveEngines: resolveDatabaseFamilyEngines({}) },
    () => bindConfigOwner(requestOwner, env),
  );
  lastCommitted = await commit(change, replaceObjectPaths);
  return sent[0] as { raw: string; baseHash?: string; replacePaths?: string[] };
}

describe("bindConfigOwner", () => {
  it("returns the owner's billing-route warnings with the restart hint", async () => {
    const warning = "Billing route changed for agents.defaults.subagents.model (agent main).";
    await commitThroughOwner(
      { previous: {}, next: { gateway: { reload: { mode: "off" } } } },
      { hash: "base-hash" },
      { restart: { scheduled: true }, billingRouteWarnings: [warning] },
    );
    expect(lastCommitted).toEqual({
      hint: "The Gateway is restarting to apply it.",
      warnings: [warning],
    });
  });

  it("sends only the change, with array replacement and deletion as explicit intent", async () => {
    const previous: OpenClawConfig = {
      gateway: { reload: { mode: "hybrid" }, nodes: { commands: { allow: ["a", "b"] } } },
      agents: { entries: { main: { skills: ["notes"] } } },
      tools: { toolSearch: { include: [{ source: "mcp" }] } },
    };
    const next: OpenClawConfig = {
      gateway: { reload: { mode: "off" }, nodes: { commands: { allow: ["b"] } } },
      agents: { entries: {} },
      tools: { toolSearch: false },
    };
    const config = {
      ...previous,
      agents: { entries: { main: { skills: ["notes"], tools: { allow: ["read"] } } } },
      models: { providers: { ollama: { models: [] } } },
    };
    const request = await commitThroughOwner({ previous, next }, { hash: "base-hash", config });
    const stableConfigPatchFields = new Set([
      "raw",
      "baseHash",
      "sessionKey",
      "deliveryContext",
      "note",
      "restartDelayMs",
      "replacePaths",
    ]);
    expect(Object.keys(request).filter((key) => !stableConfigPatchFields.has(key))).toEqual([]);
    expect(request.baseHash).toBe("base-hash");
    expect(JSON.parse(request.raw)).toEqual({
      gateway: { reload: { mode: "off" }, nodes: { commands: { allow: ["b"] } } },
      agents: { entries: { main: null } },
      tools: { toolSearch: false },
    });
    expect(request.replacePaths).toEqual([
      "gateway.nodes.commands.allow",
      "agents.entries.main.skills",
      "agents.entries.main.tools.allow",
      "tools.toolSearch.include",
    ]);
  });

  it("refuses a change the Gateway's merge patch cannot reproduce", async () => {
    await expect(
      commitThroughOwner({
        previous: {},
        next: JSON.parse('{"gateway":{"remote":{"url":null}}}'),
      }),
    ).rejects.toThrow("cannot be expressed as a Gateway config patch");
  });

  it("preserves a literal [] suffix when the Gateway normalizes replacement intent", async () => {
    const cfg = (rules: unknown): OpenClawConfig => ({
      agents: { entries: { main: { params: { "rules[]": rules } } } },
    });
    const request = await commitThroughOwner(
      { previous: cfg(["x"]), next: cfg({ mode: "all" }) },
      {},
      {},
      [["agents", "entries", "main", "params", "rules[]"]],
    );
    expect([...normalizeConfigPatchReplacePaths(request.replacePaths)]).toEqual([
      "agents.entries.main.params.rules[]",
    ]);
  });

  it("normalizes and deduplicates array replace paths after checking final values", async () => {
    const cfg = (params: Record<string, unknown>): OpenClawConfig => ({
      agents: { entries: { main: { params } } },
    });
    const base = ["agents", "entries", "main", "params"];
    const prefix = base.join(".");
    const p1 = [...base, "a.b", "c"];
    const request = await commitThroughOwner(
      {
        previous: cfg({
          "a.b": { c: ["x"] },
          same: ["z"],
          stages: [{ id: "one", rules: ["x"] }],
          items: { "0": { rules: ["y"] } },
        }),
        next: cfg({
          "a.b": { c: { ok: true } },
          a: { "b.c": { ok: true } },
          same: ["z"],
          stages: [{ id: "one", rules: { mode: "all" } }],
          items: { "0": { rules: { mode: "any" } } },
        }),
      },
      {},
      {},
      [
        p1,
        p1,
        [...base, "a", "b.c"],
        [...base, "same"],
        [...base, "stages", "0", "rules"],
        [...base, "items", "0", "rules"],
      ],
    );
    expect(request.replacePaths).toEqual([
      `${prefix}.stages`,
      `${prefix}.a.b.c`,
      `${prefix}.stages[].rules`,
      `${prefix}.items.0.rules`,
    ]);
  });

  it("confirms array-to-object changes only under the explicitly replaced object", async () => {
    const cfg = (rules: unknown): OpenClawConfig => ({
      agents: {
        entries: {
          main: {
            params: {
              group: { filters: { rules }, keep: ["x"] },
              sibling: { rules },
            },
          },
        },
      },
    });
    const request = await commitThroughOwner(
      { previous: cfg(["x"]), next: cfg({ mode: "all" }) },
      {},
      {},
      [["agents", "entries", "main", "params", "group"]],
    );
    expect(request.replacePaths).toEqual(["agents.entries.main.params.group.filters.rules"]);
  });

  it.each([
    { name: "a literal key beside the named object", roots: [["group"]], confirmed: false },
    { name: "a literal key deeper down", roots: [["group", "a"]], confirmed: false },
    { name: "two of three spellings named", roots: [["group"], ["group.a"]], confirmed: false },
    { name: "every spelling inside the named object", roots: [[]], confirmed: true },
  ])("confirms a shared dotted path only when every list was named: $name", async (testCase) => {
    const base = ["agents", "entries", "main", "params"];
    const cfg = (rules: unknown): OpenClawConfig => ({
      agents: {
        entries: {
          main: {
            params: { group: { a: { rules } }, "group.a": { rules }, "group.a.rules": rules },
          },
        },
      },
    });
    const request = await commitThroughOwner(
      { previous: cfg(["x"]), next: cfg({ mode: "all" }) },
      {},
      {},
      testCase.roots.map((root) => [...base, ...root]),
    );
    expect(request.replacePaths).toEqual(
      testCase.confirmed ? ["agents.entries.main.params.group.a.rules"] : undefined,
    );
  });

  it("does not confirm an unnamed list through the Gateway's path normalization", async () => {
    const base = ["agents", "entries", "main", "params"];
    const cfg = (params: Record<string, unknown>): OpenClawConfig => ({
      agents: { entries: { main: { params } } },
    });
    const list = ["x"];
    const object = { mode: "all" };
    const request = await commitThroughOwner(
      {
        previous: cfg({
          group: { "rules ": list },
          "group.rules": list,
          "stages[]": { rules: list },
          stages: [{ id: "one", rules: list }],
        }),
        next: cfg({
          group: { "rules ": object, "rules []": list },
          "group.rules": object,
          "stages[]": { rules: object },
          stages: [{ id: "one", rules: object }],
        }),
      },
      {},
      {},
      [
        [...base, "group"],
        [...base, "stages[]"],
      ],
    );
    expect([...normalizeConfigPatchReplacePaths(request.replacePaths)]).toEqual([
      "agents.entries.main.params.group.rules ",
      "agents.entries.main.params.stages",
    ]);
  });

  it.each([
    { name: "a literal [] suffix", key: "rules[]", next: { "rules[]": { mode: "all" } } },
    { name: "a repeated [] suffix", key: "rules[][]", next: { "rules[][]": { mode: "all" } } },
    { name: "a literal [] inside a key", key: "rules[]a", next: { "rules[]a": { mode: "all" } } },
    { name: "a trailing space", key: "rules ", next: { "rules ": { mode: "all" } } },
    { name: "a removed list", key: "rules[]", next: {} },
    { name: "a list swapped for a list", key: "rules[]", next: { "rules[]": ["y"] } },
  ])("confirms a list below the named object by its exact key: $name", async ({ key, next }) => {
    const base = ["agents", "entries", "main", "params"];
    const cfg = (lists: Record<string, unknown>): OpenClawConfig => ({
      agents: { entries: { main: { params: { group: { "stages[]": lists } } } } },
    });
    const change = { previous: cfg({ [key]: ["x"] }), next: cfg(next) };
    const confirmed = async (roots: string[][]) => {
      const request = await commitThroughOwner(change, {}, {}, roots);
      return normalizeConfigPatchReplacePaths(request.replacePaths);
    };
    const listPath = `agents.entries.main.params.group.stages[].${key}`;
    expect(await confirmed([[...base, "group"]])).toContain(listPath);
    expect(await confirmed([])).not.toContain(listPath);
  });

  it.each([
    { name: "entries without IDs", entry: { v: 1 }, next: { v: 2 }, confirmed: true },
    {
      name: "an unchanged list",
      entry: { id: "one", v: 1 },
      next: { id: "one", v: 2 },
      confirmed: true,
    },
    {
      name: "a changed list",
      entry: { id: "one" },
      next: { id: "one", rules: ["y"] },
      confirmed: false,
    },
  ])(
    "counts a list inside a list entry only when the patch reaches it: $name",
    async (testCase) => {
      const base = ["agents", "entries", "main", "params"];
      const cfg = (rules: unknown, entry: Record<string, unknown>): OpenClawConfig => ({
        agents: {
          entries: {
            main: {
              params: { group: { "list[]": { rules }, list: [{ rules: ["x"], ...entry }] } },
            },
          },
        },
      });
      const request = await commitThroughOwner(
        { previous: cfg(["x"], testCase.entry), next: cfg({ mode: "all" }, testCase.next) },
        {},
        {},
        [[...base, "group"]],
      );
      const paths = [...normalizeConfigPatchReplacePaths(request.replacePaths)];
      expect(paths.includes("agents.entries.main.params.group.list[].rules")).toBe(
        testCase.confirmed,
      );
    },
  );

  it("sends one path for each list whose key the Gateway rewrites", async () => {
    const keys = Array.from({ length: 128 }, (_, i) => [`k${i}`, `k${i}[]`]).flat();
    const cfg = (group: Record<string, unknown>): OpenClawConfig => ({
      agents: { entries: { main: { params: { group } } } },
    });
    const request = await commitThroughOwner(
      { previous: cfg(Object.fromEntries(keys.map((key) => [key, ["x"]]))), next: cfg({}) },
      {},
      {},
      [["agents", "entries", "main", "params", "group"]],
    );
    expect(request.replacePaths).toHaveLength(256);
    expect([...normalizeConfigPatchReplacePaths(request.replacePaths)].toSorted()).toEqual(
      keys.map((key) => `agents.entries.main.params.group.${key}`).toSorted(),
    );
  });

  it.each([
    { name: "past the path limit", lists: 256, key: "people[]" },
    { name: "whose key no path can express", lists: 1, key: "a[0].people" },
  ])("refuses when the Gateway would keep a removed entry of a list $name", async (testCase) => {
    const cfg = (value: unknown, people: { id: string }[]): OpenClawConfig => {
      const others = Array.from({ length: testCase.lists }, (_, i) => [`k${i}`, value]);
      const group = { ...Object.fromEntries(others), [testCase.key]: people };
      return { agents: { entries: { main: { params: { group } } } } };
    };
    const previous = cfg(["x"], [{ id: "a" }, { id: "b" }]);
    await expect(
      commitThroughOwner(
        { previous, next: cfg({ mode: "all" }, [{ id: "a" }]) },
        { config: previous },
        {},
        [["agents", "entries", "main", "params", "group"]],
      ),
    ).rejects.toThrow("cannot be expressed as a Gateway config patch");
  });

  it("refuses to drop duplicate paths past the limit when a removed entry would stay", async () => {
    const cfg = (value: string, literal: { id: string }[], plain: { id: string }[]) => {
      const others = Array.from({ length: 255 }, (_, i) => [`k${i}`, [value]]);
      const params = { ...Object.fromEntries(others), people: plain, "people[]": literal };
      return { agents: { entries: { main: { params } } } } as OpenClawConfig;
    };
    const [a, b] = [{ id: "a" }, { id: "b" }];
    const previous = cfg("x", [a, b], [a]);
    await expect(
      commitThroughOwner({ previous, next: cfg("y", [a], [a, b]) }, { config: previous }, {}),
    ).rejects.toThrow("cannot be expressed as a Gateway config patch");
  });

  it("does not let an inferred confirmation push a request over the path limit", async () => {
    const cfg = (rules: unknown, lists: Record<string, unknown> = {}): OpenClawConfig => ({
      agents: { entries: { main: { params: { group: { rules, ...lists } } } } },
    });
    const lists = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`list${i}`, ["x"]]));
    const request = await commitThroughOwner(
      { previous: cfg(["x"]), next: cfg({ mode: "all" }, lists) },
      { config: cfg({ mode: "old" }) },
      {},
      [["agents", "entries", "main", "params", "group"]],
    );
    expect(request.replacePaths).toHaveLength(256);
    expect(request.replacePaths).not.toContain("agents.entries.main.params.group.rules");
  });
});
