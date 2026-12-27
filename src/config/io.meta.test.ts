import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { VERSION } from "../version.js";
import { usesImplicitMemoryEmbeddings } from "./implicit-memory-embedding-era.js";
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

  it.each([
    ["a new config", null, true],
    ["a config OpenClaw never wrote", {}, true],
    [
      "a config an earlier release wrote",
      { meta: { lastTouchedVersion: "2026.12.21" } },
      undefined,
    ],
    [
      "an earlier-release config replaced without its marker",
      { meta: { lastTouchedVersion: "2026.12.22", migrations: { explicitMemoryProvider: true } } },
      true,
    ],
  ] as const)("marks memory search as explicit for %s", (_name, previous, expected) => {
    expect(
      stampConfigWriteMetadata({}, undefined, previous).meta?.migrations?.explicitMemoryProvider,
    ).toBe(expected);
  });

  function withAgentIndex(agentId: string, meta: object, run: (env: NodeJS.ProcessEnv) => void) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-memory-marker-"));
    try {
      const agentDir = path.join(stateDir, "agents", agentId, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const db = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
      db.exec("CREATE TABLE memory_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT INTO memory_index_meta VALUES ('memory_index_meta_v1', ?)").run(
        JSON.stringify(meta),
      );
      db.close();
      run({ OPENCLAW_STATE_DIR: stateDir });
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  it.each([
    ["an OpenAI index", "openai", "text-embedding-3-small", undefined],
    ["a keyword-only index", "none", "fts-only", true],
  ] as const)(
    "treats an unstamped config with %s the same before and after its first save",
    (_name, provider, model, expected) => {
      withAgentIndex("main", { provider, model }, (env) => {
        expect(usesImplicitMemoryEmbeddings({}, env)).toBe(expected === undefined);
        for (const previous of [{}, null]) {
          expect(
            stampConfigWriteMetadata({}, undefined, previous, env).meta?.migrations
              ?.explicitMemoryProvider,
          ).toBe(expected);
        }
      });
    },
  );

  it.each([
    ["an agent database without a memory index", "empty", true],
    ["an agent database that cannot be read", "unreadable", undefined],
  ] as const)("treats an unstamped config with %s", (_name, kind, expected) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-memory-marker-"));
    try {
      const agentDir = path.join(stateDir, "agents", "main", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const file = path.join(agentDir, "openclaw-agent.sqlite");
      if (kind === "empty") {
        new DatabaseSync(file).close();
      } else {
        fs.writeFileSync(file, "not a database, but more than a header of text");
      }
      const env = { OPENCLAW_STATE_DIR: stateDir };
      expect(usesImplicitMemoryEmbeddings({}, env)).toBe(expected === undefined);
      expect(
        stampConfigWriteMetadata({}, undefined, {}, env).meta?.migrations?.explicitMemoryProvider,
      ).toBe(expected);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("skips the index check for a write without database access", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-memory-marker-"));
    try {
      const agentDir = path.join(stateDir, "agents", "main", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite")).close();
      const env = { OPENCLAW_STATE_DIR: stateDir };
      const stampedMarker = (options: { databaseAccess?: "none" }) =>
        stampConfigWriteMetadata({}, undefined, {}, env, options).meta?.migrations
          ?.explicitMemoryProvider;
      expect(stampedMarker({})).toBe(true);
      expect(stampedMarker({ databaseAccess: "none" })).toBeUndefined();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("ignores an index built under another agent's provider choice", () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {}, work: { memory: { search: { provider: "openai" } } } } },
    };
    withAgentIndex("work", { provider: "openai", model: "text-embedding-3-small" }, (env) => {
      expect(usesImplicitMemoryEmbeddings(config, env)).toBe(false);
      expect(
        stampConfigWriteMetadata(config, undefined, config, env).meta?.migrations
          ?.explicitMemoryProvider,
      ).toBe(true);
    });
  });

  it.each([
    { database: { engine: "postgres" as const } },
    { database: { families: { agent: { engine: "postgres" as const } } } },
  ])("treats an unstamped config whose agent store is not SQLite as earlier (%j)", (config) => {
    const env = { OPENCLAW_STATE_DIR: path.join(os.tmpdir(), "openclaw-memory-marker-none") };
    expect(usesImplicitMemoryEmbeddings(config, env)).toBe(true);
    for (const previous of [config, null]) {
      expect(
        stampConfigWriteMetadata(config, undefined, previous, env).meta?.migrations
          ?.explicitMemoryProvider,
      ).toBeUndefined();
    }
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
