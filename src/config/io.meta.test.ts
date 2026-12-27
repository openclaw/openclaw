import { describe, expect, it } from "vitest";
import { VERSION } from "../version.js";
import { resolveConfigWriteTouchedVersion } from "./implicit-primary-era.js";
import { stampConfigWriteMetadata } from "./io.meta.js";
import { computeModelPolicyAllowlist } from "./model-policy-allowlist-migration.js";
import type { AgentModelEntryConfig, AgentModelPolicyConfig } from "./types.agent-defaults.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { validateConfigObjectRaw } from "./validation-core.js";

const models = { "openai/gpt-5.5": {} };
const marker = { migrations: { modelPolicyAllowlist: true as const } };
const withModels = (
  entries: Record<string, AgentModelEntryConfig>,
  modelPolicy?: AgentModelPolicyConfig,
): OpenClawConfig => ({
  agents: {
    defaults: { models: entries, ...(modelPolicy ? { modelPolicy } : {}) },
    entries: { main: {} },
  },
});
const legacy = withModels(models);
const restricted = withModels(models, { allow: Object.keys(models) });
const perAgent: OpenClawConfig = {
  agents: {
    defaults: legacy.agents?.defaults,
    entries: { worker: { models: { "anthropic/claude-sonnet-4-6": {} } } },
  },
};

describe("config write metadata stamping", () => {
  const cases: Array<
    [string, OpenClawConfig | null, OpenClawConfig, AgentModelPolicyConfig | undefined]
  > = [
    ["retains restrictions after removing metadata", legacy, {}, { allow: Object.keys(models) }],
    ["materializes only default restrictions", perAgent, perAgent, { allow: Object.keys(models) }],
    [
      "does not trust candidate markers",
      withModels({ "demo/previous": {} }),
      { ...legacy, meta: marker },
      { allow: ["demo/previous"] },
    ],
    ["leaves new maps unrestricted", null, legacy, undefined],
    [
      "does not restore removed marked policies",
      { ...restricted, meta: marker },
      legacy,
      undefined,
    ],
    ["does not restore removed pre-marker policies", restricted, legacy, undefined],
    ["honors explicit allow-any", legacy, withModels(models, {}), {}],
  ];
  it.each(cases)("%s", (_name, previous, next, policy) => {
    const original = structuredClone({ previous, next });
    const stamped = stampConfigWriteMetadata(next, "2026.7.2", previous);
    expect(stamped.agents?.defaults?.modelPolicy).toEqual(policy);
    expect(stamped.agents?.entries).toEqual(next.agents?.entries);
    expect(stamped.meta?.migrations?.modelPolicyAllowlist).toBe(true);
    expect(stamped.meta?.lastTouchedVersion).toBe("2026.7.2");
    expect({ previous, next }).toEqual(original);
  });

  it("keeps the implicit-model era version until a primary is configured", () => {
    const previous: OpenClawConfig = { meta: { lastTouchedVersion: "2026.11.6" } };
    const unrelated = { ...previous, gateway: { port: 18_880 } };
    expect(stampConfigWriteMetadata(unrelated, undefined, previous).meta?.lastTouchedVersion).toBe(
      "2026.11.6",
    );
    const chosen = { ...previous, agents: { defaults: { model: "openai/gpt-6-astra" } } };
    expect(stampConfigWriteMetadata(chosen, undefined, previous).meta?.lastTouchedVersion).toBe(
      VERSION,
    );
  });

  it("keeps an earlier version until a memory search provider is configured", () => {
    const previous: OpenClawConfig = {
      meta: { lastTouchedVersion: "2026.12.21" },
      agents: { defaults: { model: "openai/gpt-6-astra" } },
    };
    const write = (cfg: OpenClawConfig) =>
      resolveConfigWriteTouchedVersion(cfg, previous, "2026.12.22");
    expect(write({ ...previous, gateway: { port: 18_880 } })).toBe("2026.12.21");
    expect(write({ ...previous, memory: { search: { provider: "none" } } })).toBe("2026.12.22");
  });

  it("keeps an unversioned existing config unstamped until a primary is configured", () => {
    const unrelated: OpenClawConfig = { gateway: { port: 18_880 } };
    const first = stampConfigWriteMetadata(unrelated, undefined, {});
    expect(first.meta?.lastTouchedVersion).toBeUndefined();
    expect(
      stampConfigWriteMetadata(first, undefined, first).meta?.lastTouchedVersion,
    ).toBeUndefined();
    const chosen = { ...first, agents: { defaults: { model: "local-fixture/chat" } } };
    expect(stampConfigWriteMetadata(chosen, undefined, first).meta?.lastTouchedVersion).toBe(
      VERSION,
    );
    expect(stampConfigWriteMetadata(unrelated, undefined, null).meta?.lastTouchedVersion).toBe(
      VERSION,
    );
  });

  it.each([undefined, {}, { meta: { lastTouchedVersion: "2026.11.6" } }])(
    "honors an explicit version stamp without choosing a primary (previous: %j)",
    (previous) => {
      const stamped = stampConfigWriteMetadata({}, "9999.1.1", previous);
      expect(stamped.meta?.lastTouchedVersion).toBe("9999.1.1");
      expect(stamped.agents?.defaults?.model).toBeUndefined();
      expect(stamped.meta?.migrations?.utilityModelSeparation).toBeUndefined();
    },
  );

  it("preserves a restriction containing wildcard, alias and selector refs", () => {
    const modelMap = {
      "openai/*": {},
      approved: {},
      "demo/model": { alias: "approved" },
      "demo/namespace/*": {},
      "openrouter:auto": {},
      "openrouter:free": {},
    };
    const previous = withModels(modelMap);
    const stamped = stampConfigWriteMetadata(previous, undefined, previous);
    expect(stamped.agents?.defaults?.modelPolicy?.allow).toEqual(Object.keys(modelMap));
    expect(stamped.meta?.migrations?.modelPolicyAllowlist).toBe(true);
    expect(validateConfigObjectRaw(stamped)).toEqual({ ok: true, config: expect.anything() });
  });

  it.each([false, true])(
    "defers unresolved restrictions despite candidate marker %s",
    (candidateMarker) => {
      const previous = withModels({ bare: {} });
      const next = { ...previous, ...(candidateMarker ? { meta: marker } : {}) };
      const stamped = stampConfigWriteMetadata(next, undefined, previous);
      expect(stamped.agents).toEqual(next.agents);
      expect(stamped.meta?.migrations?.modelPolicyAllowlist).toBeUndefined();
      expect(validateConfigObjectRaw(stamped)).toEqual({ ok: true, config: expect.anything() });
      expect(
        computeModelPolicyAllowlist({ root: stamped, defaults: stamped.agents?.defaults }),
      ).toEqual(["bare"]);
    },
  );

  it("extends only pre-split skill_workshop policy once, then records the split", () => {
    const previous: OpenClawConfig = {
      tools: { allow: ["skill_workshop"], deny: ["exec"] },
      agents: { entries: { main: { tools: { allow: ["read"] } } } },
    };
    const next: OpenClawConfig = {
      tools: previous.tools,
      agents: { entries: { main: { tools: { deny: ["skill_workshop"] } } } },
    };
    const stamped = stampConfigWriteMetadata(next, undefined, previous);
    expect(stamped.tools?.allow).toEqual(["skill_workshop", "skill_library"]);
    expect(stamped.agents?.entries?.main?.tools?.deny).toEqual(["skill_workshop"]);
    expect(stamped.meta?.migrations?.skillLibraryToolSplit).toBe(true);
    const fresh = stampConfigWriteMetadata(previous, undefined, null);
    expect(fresh.tools?.allow).toEqual(["skill_workshop"]);
    expect(fresh.meta?.migrations?.skillLibraryToolSplit).toBe(true);
    const restamped = stampConfigWriteMetadata({ tools: previous.tools }, undefined, stamped);
    expect(restamped.tools?.allow).toEqual(["skill_workshop"]);
    expect(restamped.meta?.migrations?.skillLibraryToolSplit).toBe(true);
  });
});
