// Model command shared tests cover shared config and provider helper behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadValidConfigSnapshotOrThrow,
  resolveModelsTargetAgent,
  resolveModelTarget,
} from "./shared.js";

const mocks = vi.hoisted(() => ({
  readConfigFileSnapshot: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  readConfigFileSnapshot: (...args: unknown[]) => mocks.readConfigFileSnapshot(...args),
}));

describe("models/shared", () => {
  beforeEach(() => {
    mocks.readConfigFileSnapshot.mockClear();
  });

  it("returns the paired source and runtime config when the snapshot is valid", async () => {
    const cfg: OpenClawConfig = { logging: { level: "debug" } };
    const snapshot = {
      valid: true,
      sourceConfig: {},
      runtimeConfig: cfg,
    };
    mocks.readConfigFileSnapshot.mockResolvedValue(snapshot);

    await expect(loadValidConfigSnapshotOrThrow()).resolves.toEqual(snapshot);
  });

  it("throws formatted issues when snapshot is invalid", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      valid: false,
      path: "/tmp/openclaw.json",
      issues: [{ path: "providers.openai.apiKey", message: "Required" }],
    });

    await expect(loadValidConfigSnapshotOrThrow()).rejects.toThrowError(
      "Invalid config at /tmp/openclaw.json\n- providers.openai.apiKey: Required",
    );
  });

  it("uses the unique configured provider for bare models while preserving explicit routes and aliases", () => {
    const model = "qwen3:8b";
    const cfg: OpenClawConfig = {
      agents: { defaults: { models: { "other/aliased": { alias: "local" } } } },
      models: {
        providers: {
          ollama: { baseUrl: "http://127.0.0.1:11434", models: [modelDefinition(model)] },
        },
      },
    };
    expect(resolveModelTarget({ cfg, raw: model })).toEqual({ provider: "ollama", model });
    expect(resolveModelTarget({ cfg, raw: "other/explicit" })).toEqual({
      provider: "other",
      model: "explicit",
    });
    expect(resolveModelTarget({ cfg, raw: "local" })).toEqual({
      provider: "other",
      model: "aliased",
    });
    cfg.models!.providers!.other = {
      baseUrl: "http://127.0.0.1:11435",
      models: [modelDefinition(model)],
    };
    expect(resolveModelTarget({ cfg, raw: model })).toEqual({ provider: DEFAULT_PROVIDER, model });
  });

  it("resolves unscoped model reads through the configured system agent", () => {
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "helper" } },
        entries: { main: {}, helper: {} },
      },
    };

    expect(resolveModelsTargetAgent(cfg, undefined, { kind: "read" }).agentId).toBe("helper");
    expect(resolveModelsTargetAgent(cfg, "main", { kind: "read" }).agentId).toBe("main");
    expect(() => resolveModelsTargetAgent(cfg, "", { kind: "read" })).toThrow(
      "--agent must not be blank",
    );
    expect(() =>
      resolveModelsTargetAgent(
        {
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "missing" } },
            entries: { main: {}, helper: {} },
          },
        },
        undefined,
        { kind: "read" },
      ),
    ).toThrow('Unknown agent id "missing".');
  });

  it("keeps credential mutations explicit on an ambiguous roster", () => {
    expect(() =>
      resolveModelsTargetAgent(
        { agents: { ownership: "explicit", entries: { main: {}, helper: {} } } },
        undefined,
        { kind: "mutation" },
      ),
    ).toThrow(
      "Multiple agents are configured, but the model command has no explicit owner. Pass --agent <id>.",
    );
  });
});
