import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { model } from "../agents/model-catalog-fixtures.test-support.js";
import { projectSessionBillingSnapshot } from "../config/sessions/session-entry-usage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import {
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";

it("does not reprice a partial native retry from retained session counters", () =>
  withSessionRowProjectionState(async (create) => {
    const provider = "acp-antigravity";
    const cost = { input: 2, output: 6, cacheRead: 1, cacheWrite: 3 };
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} }, defaults: { model: "acp-antigravity/priced" } },
      models: {
        providers: {
          [provider]: {
            baseUrl: "https://fixture.example.test",
            models: [model("priced", "Priced", { cost })],
          },
        },
      },
    };
    const counts = { input: 20, output: 4, cacheRead: 12, cacheWrite: 3, total: 39 };
    const partial = projectSessionBillingSnapshot(
      { ...counts, costStatus: "unavailable" },
      undefined,
    );
    expect(partial).toMatchObject({
      inputTokens: 20,
      outputTokens: 4,
      cacheRead: 12,
      cacheWrite: 3,
    });
    const identity = { modelProvider: provider, model: "priced" };
    const complete = projectSessionBillingSnapshot(counts, undefined);
    seedProjectionRow("partial", { ...identity, ...partial });
    seedProjectionRow("recovered", { ...identity, ...partial, ...complete });
    seedProjectionRow("legacy", {
      ...identity,
      inputTokens: 20,
      outputTokens: 4,
      cacheRead: 12,
      cacheWrite: 3,
    });
    const projection = await create({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const { sessions } = await listProjectedSessions({ projection, opts: { limit: 10 } });
    const prices = new Map(sessions.map((row) => [row.key, row.estimatedCostUsd]));
    expect(prices.get("agent:main:legacy")).toBeCloseTo(0.000085, 9);
    expect(prices.get("agent:main:recovered")).toBeCloseTo(0.000085, 9);
    expect(prices.has("agent:main:partial")).toBe(true);
    expect(prices.get("agent:main:partial")).toBeUndefined();
  }));

it("prepares prices before row projection and refreshes them at config publication", () =>
  withSessionRowProjectionState(async (create) => {
    const config = (input: number): OpenClawConfig => ({
      agents: { entries: { main: {} }, defaults: { model: "fixture/priced" } },
      models: {
        providers: {
          fixture: {
            baseUrl: "https://fixture.invalid",
            models: [
              model("priced", "Priced", {
                cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
              }),
            ],
          },
        },
      },
    });
    let cfg = config(2);
    const { query } = seedProjectionRow("pricing", {
      modelProvider: "fixture",
      model: "priced",
      inputTokens: 1_000,
    });
    using stats = vi.spyOn(fs, "lstatSync");
    const projection = await create({ cfg, getConfig: () => cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const cost = async () =>
      (await listProjectedSessions({ projection, opts: { limit: 1 } })).sessions[0]
        ?.estimatedCostUsd;
    expect(await cost(), "initial prepared wire cost").toBe(0.002);
    sessionChanges.emit({ all: true, scope: "catalog" });
    expect(await cost(), "immediate catalog publication wire cost").toBe(0.002);
    for (let index = 0; index < 3; index++) {
      sessionChanges.emit({
        sessionKey: query.key,
        agentId: query.agentId,
        factsInvalidated: true,
      });
      await projection.ensureMaterialized();
      expect(await cost()).toBe(0.002);
    }
    expect(stats.mock.calls.filter(([file]) => String(file).endsWith("models.json"))).toEqual([]);
    cfg = config(7);
    sessionChanges.emit({ all: true, scope: "config" });
    await projection.ensureMaterialized();
    expect(await cost()).toBe(0.007);
  }));
