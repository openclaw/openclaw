import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import * as audit from "../../../config/io.audit.js";
import { hashConfigRaw } from "../../../config/io.read-helpers.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createTestConfigSnapshot } from "../../test-runtime-config-helpers.js";
import { repairSnapshotModelMetadata } from "./model-metadata-corruption-repair.js";

const configPath = path.resolve("/tmp/openclaw-model-metadata-corruption.json");
const preservedModel = {
  id: "gpt-5.6-sol",
  name: "gpt-5.6-sol",
  contextWindow: 272_000,
  contextTokens: 272_000,
  api: "openai-chatgpt-responses" as const,
};
type WriteRecord = Extract<audit.ConfigAuditRecord, { event: "config.write" }>;
function corruptedConfig(): OpenClawConfig {
  const model = {
    ...preservedModel,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 8192,
  };
  return {
    models: {
      providers: {
        openai: {
          api: "openai-chatgpt-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          models: [model],
        },
      },
    },
  };
}

function writeRecord(raw: string, overrides?: Partial<WriteRecord>): WriteRecord {
  return {
    ts: "2026-08-28T00:00:00.000Z",
    source: "config-io",
    event: "config.write",
    result: "rename",
    configPath,
    pid: 1,
    ppid: 0,
    cwd: "/tmp",
    argv: ["openclaw", "update", "finalize", "--yes", "--channel", "dev"],
    execArgv: [],
    watchMode: false,
    watchSession: null,
    watchCommand: null,
    existsBefore: true,
    previousHash: "before",
    nextHash: hashConfigRaw(raw),
    previousBytes: 100,
    nextBytes: 200,
    previousDev: null,
    nextDev: null,
    previousIno: null,
    nextIno: null,
    previousMode: null,
    nextMode: null,
    previousNlink: null,
    nextNlink: null,
    previousUid: null,
    nextUid: null,
    previousGid: null,
    nextGid: null,
    changedPathCount: 96,
    changedPaths: [
      "models.providers.openai.models[0].reasoning",
      "models.providers.openai.models[0].input",
      "models.providers.openai.models[0].cost",
      "models.providers.openai.models[0].maxTokens",
      "…+92 more",
    ],
    hasMetaBefore: true,
    hasMetaAfter: true,
    gatewayModeBefore: "local",
    gatewayModeAfter: "local",
    suspicious: [],
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

function repair(
  config: OpenClawConfig,
  {
    parsed = config,
    record,
    plannedConfig,
  }: {
    parsed?: unknown;
    record?: Partial<WriteRecord>;
    plannedConfig?: OpenClawConfig;
  } = {},
) {
  const raw = JSON.stringify(parsed);
  vi.spyOn(audit, "readRecentConfigAuditRecords").mockReturnValue([writeRecord(raw, record)]);
  return repairSnapshotModelMetadata(
    config,
    { ...createTestConfigSnapshot(config, config, configPath), parsed, raw },
    plannedConfig,
  );
}

it("removes only the audit-proven generic fallback quartet", () => {
  const config = corruptedConfig();
  const before = structuredClone(config);
  const result = repair(config);
  expect(config).toEqual(before);
  expect(audit.readRecentConfigAuditRecords).toHaveBeenCalledOnce();
  const model = result.config.models?.providers?.openai?.models[0];
  expect(model).toStrictEqual(preservedModel);
  expect(result.changes).toHaveLength(1);
  expect(result.warnings).toEqual([]);
});

it("keeps overrides when preflight changes the route of a proven model", () => {
  const plannedConfig = corruptedConfig();
  const provider = expectDefined(plannedConfig.models?.providers?.openai, "provider fixture");
  provider.baseUrl = "https://proxy.example.test/v1";
  expect(repair(corruptedConfig(), { plannedConfig }).config).toEqual(corruptedConfig());
});

it.each(["failed write", "unrelated paths", "custom route", "included models"])(
  "leaves an exact fingerprint unchanged with %s",
  (scenario) => {
    const config = corruptedConfig();
    let parsed: unknown = config;
    let record: Partial<WriteRecord> | undefined;
    if (scenario === "failed write") {
      record = { result: "failed", nextHash: null };
    } else if (scenario === "unrelated paths") {
      record = {
        changedPaths: ["reasoning", "input", "cost", "maxTokens"].map(
          (field) => `models.providers.anthropic.models[0].${field}`,
        ),
      };
    } else if (scenario === "custom route") {
      const provider = expectDefined(config.models?.providers?.openai, "provider fixture");
      provider.api = "openai-responses";
      provider.baseUrl = "https://proxy.example.test/v1";
    } else {
      parsed = { models: { $include: "models.json" } };
    }
    const result = repair(config, { parsed, record });
    expect(result.config).toEqual(config);
    expect(result.changes).toEqual([]);
    if (scenario === "included models") {
      expect(result.warnings).toHaveLength(1);
    } else {
      expect(result.warnings.join("\n")).toContain(
        scenario === "custom route" ? "configured API route is not owned" : "left unchanged",
      );
    }
  },
);

it.each(["partial fallback tuple", "custom model"])("does not diagnose a %s", (scenario) => {
  const config = corruptedConfig();
  const model = expectDefined(config.models?.providers?.openai?.models[0], "model fixture");
  if (scenario === "partial fallback tuple") {
    Reflect.deleteProperty(model, "cost");
  } else {
    model.id = "custom-sol";
  }
  expect(repair(config)).toEqual({ config, changes: [], warnings: [] });
  expect(audit.readRecentConfigAuditRecords).not.toHaveBeenCalled();
});

it("does not load provenance for a config without model providers", () => {
  const config = {};
  expect(repair(config).config).toBe(config);
  expect(audit.readRecentConfigAuditRecords).not.toHaveBeenCalled();
});
