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
});
