import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
  type ThinkingCatalogPolicyCarrier,
} from "./provider-thinking-catalog.js";
import { rebindModelCatalogThinkingPolicies } from "./provider-thinking.js";

const policy = (): PreparedThinkingPolicy => ({ resolve: () => ({ levels: [{ id: "off" }] }) });

type Row = ModelCatalogEntry & ThinkingCatalogPolicyCarrier;

function row(provider: string, owner?: PreparedThinkingPolicy | null): Row {
  const entry: Row = { provider, id: `${provider}-model`, name: provider };
  return owner === undefined ? entry : { ...entry, [PREPARED_THINKING_POLICY]: owner };
}

const published = (...entries: Row[]) => ({ entries, routeVariants: [] });

describe("rebindModelCatalogThinkingPolicies", () => {
  it("keeps rows already bound to the published policies", () => {
    const current = policy();
    const rows = [row("demo", current), row("plain")];

    expect(rebindModelCatalogThinkingPolicies(rows, published(row("demo", current)))).toEqual(rows);
  });

  it("rebinds captured policies to the published generation and keeps unpublished providers", () => {
    const retired = policy();
    const current = policy();
    const unpublished = policy();
    const rows = [row("demo", retired), row("other", unpublished), row("plain")];

    const rebound = rebindModelCatalogThinkingPolicies(rows, published(row("demo", current)));

    expect(rebound.map((entry) => entry[PREPARED_THINKING_POLICY])).toEqual([
      current,
      unpublished,
      undefined,
    ]);
    expect(rebound[0]).toMatchObject({ provider: "demo", id: "demo-model" });
    expect(rebound[2]).toBe(rows[2]);
    expect(rows[0]?.[PREPARED_THINKING_POLICY]).toBe(retired);
  });
});
