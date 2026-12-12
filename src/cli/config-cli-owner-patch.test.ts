import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { bindConfigOwner } from "./config-cli-owner-patch.js";

let lastCommitted: unknown;

// Commits one change through a synthetic owner and returns the config.patch request it sent.
async function commitThroughOwner(
  change: { previous: OpenClawConfig; next: OpenClawConfig },
  owner: { hash?: string; config?: unknown } = {},
  patchResponse: Record<string, unknown> = {},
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
  lastCommitted = await commit(change);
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
    // The Gateway's runtime view adds default arrays inside and outside the removed subtree.
    const config = {
      ...previous,
      agents: { entries: { main: { skills: ["notes"], tools: { allow: ["read"] } } } },
      models: { providers: { ollama: { models: [] } } },
    };
    const request = await commitThroughOwner({ previous, next }, { hash: "base-hash", config });
    // v2026.10.7 Gateways accept routed writes but close config.patch over these fields.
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

  it("acknowledges an array that the change replaces with an object", async () => {
    const previous = JSON.parse(
      '{"broadcast":{"slack:C0123":["reviewer","writer"]}}',
    ) as OpenClawConfig;
    const next = JSON.parse(
      '{"broadcast":{"slack:C0123":{"agents":["reviewer","writer"],"maxRounds":2,"maxTurns":4}}}',
    ) as OpenClawConfig;
    const request = await commitThroughOwner(
      { previous, next },
      { hash: "base-hash", config: previous },
    );
    expect(JSON.parse(request.raw)).toEqual(next);
    expect(request.replacePaths).toEqual(["broadcast.slack:C0123", "broadcast.slack:C0123.agents"]);
  });

  it("refuses a change the Gateway's merge patch cannot reproduce", async () => {
    await expect(
      commitThroughOwner({
        previous: {},
        // An authored null is not a value a merge patch can carry; null means delete.
        next: JSON.parse('{"gateway":{"remote":{"url":null}}}'),
      }),
    ).rejects.toThrow("cannot be expressed as a Gateway config patch");
  });
});
