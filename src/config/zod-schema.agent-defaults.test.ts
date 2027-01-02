import { assert, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "./types.openclaw.js";
import { validateConfigObject } from "./validation.js";
import { AgentDefaultsSchema } from "./zod-schema.agent-defaults.js";
import { AgentEntrySchema } from "./zod-schema.agent-runtime.js";

type SchemaParseResult = {
  success: boolean;
  error?: { issues: Array<{ path: Array<string | number | symbol> }> };
};

function expectSchemaFailurePath(result: SchemaParseResult, prefix: string): void {
  assert(!result.success && result.error, `Expected schema validation to fail at ${prefix}.`);
  const paths = result.error.issues.map(({ path }) => path.join("."));
  expect(paths.some((value) => value === prefix || value.startsWith(`${prefix}.`))).toBe(true);
}

const validateAgents = (agents: OpenClawConfig["agents"]) => validateConfigObject({ agents });

describe("agent defaults schema", () => {
  it("accepts up to 100 ordinary children per parent", () => {
    const subagents = { maxChildrenPerAgent: 100 };
    expect(AgentDefaultsSchema.parse({ subagents })?.subagents).toEqual(subagents);
    expectSchemaFailurePath(
      AgentDefaultsSchema.safeParse({ subagents: { maxChildrenPerAgent: 101 } }),
      "subagents.maxChildrenPerAgent",
    );
  });

  it("accepts only a positive integer for the optional CLI live-session cap", () => {
    expect(AgentDefaultsSchema.parse({})?.cliLiveSessionMax).toBeUndefined();
    expect(AgentDefaultsSchema.parse({ cliLiveSessionMax: 2 })?.cliLiveSessionMax).toBe(2);
    for (const cliLiveSessionMax of [0, -1, 1.5, "2"]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ cliLiveSessionMax }),
        "cliLiveSessionMax",
      );
    }
  });

  it("accepts only numeric CLI swap weights from zero through one", () => {
    expect(AgentDefaultsSchema.parse({})?.cliLiveSessionSwapWeight).toBeUndefined();
    for (const cliLiveSessionSwapWeight of [0, 0.5, 1]) {
      expect(AgentDefaultsSchema.parse({ cliLiveSessionSwapWeight })).toMatchObject({
        cliLiveSessionSwapWeight,
      });
    }
    for (const cliLiveSessionSwapWeight of [-0.1, 1.5, "0.5"]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ cliLiveSessionSwapWeight }),
        "cliLiveSessionSwapWeight",
      );
    }
  });

  it("accepts only nonnegative whole MiB for the CLI memory floor", () => {
    for (const cliLiveSessionMinFreeMiB of [0, 512]) {
      expect(AgentDefaultsSchema.parse({ cliLiveSessionMinFreeMiB })).toMatchObject({
        cliLiveSessionMinFreeMiB,
      });
    }
    for (const cliLiveSessionMinFreeMiB of [-1, 0.5, "512"]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ cliLiveSessionMinFreeMiB }),
        "cliLiveSessionMinFreeMiB",
      );
    }
  });

  it("accepts only a Boolean opt-in for the usage-ranked tool index without adding defaults", () => {
    expect(AgentDefaultsSchema.parse({})?.experimental).toBeUndefined();
    for (const usageRankedToolIndex of [true, false]) {
      expect(AgentDefaultsSchema.parse({ experimental: { usageRankedToolIndex } })).toMatchObject({
        experimental: { usageRankedToolIndex },
      });
    }
    for (const usageRankedToolIndex of ["true", { enabled: true }, null]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ experimental: { usageRankedToolIndex } }),
        "experimental.usageRankedToolIndex",
      );
    }
  });

  it("accepts only a Boolean opt-in for Skill Workshop decay without adding defaults", () => {
    expect(AgentDefaultsSchema.parse({})?.experimental).toBeUndefined();
    for (const skillWorkshopDecay of [true, false]) {
      expect(AgentDefaultsSchema.parse({ experimental: { skillWorkshopDecay } })).toMatchObject({
        experimental: { skillWorkshopDecay },
      });
    }
    for (const skillWorkshopDecay of ["true", { enabled: true }, null]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ experimental: { skillWorkshopDecay } }),
        "experimental.skillWorkshopDecay",
      );
    }
  });

  it("accepts bounded explicit picker runtimes only on exact model refs", () => {
    const models = {
      "openai/gpt-5.6-sol": { agentRuntime: { id: "openclaw" }, pickerRuntimes: ["codex"] },
    };
    expect(AgentDefaultsSchema.parse({ models })?.models).toEqual(models);
    expect(AgentEntrySchema.parse({ id: "ops", models }).models).toEqual(models);
    for (const pickerRuntimes of [["auto"], [""], ["unknown runtime"], Array(9).fill("codex")]) {
      expectSchemaFailurePath(
        AgentDefaultsSchema.safeParse({ models: { "openai/gpt-5.6-sol": { pickerRuntimes } } }),
        "models.openai/gpt-5.6-sol.pickerRuntimes",
      );
    }
    for (const key of ["openai/*", "model"]) {
      expectSchemaFailurePath(
        AgentEntrySchema.safeParse({ id: "ops", models: { [key]: { pickerRuntimes: ["codex"] } } }),
        `models.${key}.pickerRuntimes`,
      );
    }
  });

  it("preserves separate run directories through config validation and list projection", () => {
    const result = validateAgents({
      defaults: { workspace: "/agent-workspace", cwd: "/default-repo" },
      entries: { worker: { cwd: "/agent-repo" } },
    });
    assert(result.ok);
    expect(result.config.agents).toMatchObject({
      defaults: { workspace: "/agent-workspace", cwd: "/default-repo" },
      entries: { worker: { cwd: "/agent-repo" } },
    });
    expect(Object.getOwnPropertyDescriptor(result.config.agents, "list")).toMatchObject({
      enumerable: false,
      value: [{ id: "worker", cwd: "/agent-repo" }],
    });
  });

  it("accepts exact refs, nested wildcards, configured aliases, and compat selectors", () => {
    const result = validateAgents({
      entries: { main: {} },
      defaults: {
        models: {
          "anthropic/claude-sonnet-4-6": { alias: "sonnet" },
          "openrouter/openai/gpt-oss-120b:free": {},
        },
        modelPolicy: {
          allow: [
            "openai/gpt-5.6-sol",
            "provider/a/b/c/d/e/f",
            "clawrouter/anthropic/*",
            "provider/a/b/c/d/*",
            "sonnet",
            "openrouter:free",
          ],
        },
      },
    });
    expect(result.ok).toBe(true);
  });

  it("reports keyed per-agent policy paths", () => {
    const result = validateAgents({
      ownership: "explicit",
      entries: {
        main: {},
        runner: { modelPolicy: { allow: ["not-a-model-ref"] } },
      },
    });
    assert(!result.ok);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: "agents.entries.runner.modelPolicy.allow.0" }),
    );
  });

  it("validates contextHandoff byte-size and windowShare defaults", () => {
    expect(
      AgentDefaultsSchema.safeParse({
        contextHandoff: { maxBytes: "256kb", windowShare: 0.25 },
      }).success,
    ).toBe(true);
    expect(
      AgentDefaultsSchema.safeParse({
        contextHandoff: { maxBytes: 0 },
      }).success,
    ).toBe(true);
    expect(
      AgentDefaultsSchema.safeParse({
        contextHandoff: { maxBytes: String(Number.MAX_SAFE_INTEGER + 1) },
      }).success,
    ).toBe(false);
    expect(
      AgentDefaultsSchema.safeParse({
        contextHandoff: { windowShare: 0 },
      }).success,
    ).toBe(false);
    expect(
      AgentDefaultsSchema.safeParse({
        contextHandoff: { windowShare: 1.1 },
      }).success,
    ).toBe(false);
  });

  it("rejects unsafe byte-size strings in compaction defaults", () => {
    const unsafe = String(Number.MAX_SAFE_INTEGER + 1);
    for (const compaction of [
      { maxActiveTranscriptBytes: unsafe },
      { memoryFlush: { forceFlushTranscriptBytes: unsafe } },
    ]) {
      expect(AgentDefaultsSchema.safeParse({ compaction }).success).toBe(false);
    }
  });

  it("rejects retired heartbeat config at both runtime agent scopes", () => {
    const heartbeat = { every: "30m", target: "owner" };
    expect(AgentDefaultsSchema.safeParse({ heartbeat }).success).toBe(false);
    expect(AgentEntrySchema.safeParse({ id: "ops", heartbeat }).success).toBe(false);
  });
});
