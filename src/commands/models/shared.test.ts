// Model command shared tests cover shared config and provider helper behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatCliCommand } from "../../cli/command-format.js";
import { ExpectedCliError } from "../../cli/expected-cli-error.js";
import { formatCliFailureLines } from "../../cli/failure-output.js";
import type { OpenClawConfig } from "../../config/config.js";
import { loadValidConfigSnapshotOrThrow, resolveModelsTargetAgent } from "./shared.js";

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

  it("rejects unrepresentable --agent values instead of falling back to main", () => {
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {}, work: {} },
      },
    };

    expect(resolveModelsTargetAgent(cfg, "MAIN", { kind: "mutation" }).agentId).toBe("main");
    expect(resolveModelsTargetAgent(cfg, "WORK", { kind: "read" }).agentId).toBe("work");

    for (const invalidAgent of ["客服", "---", "🚀"] as const) {
      expect(() => resolveModelsTargetAgent(cfg, invalidAgent, { kind: "mutation" })).toThrow(
        ExpectedCliError,
      );
      expect(() => resolveModelsTargetAgent(cfg, invalidAgent, { kind: "mutation" })).toThrow(
        `Unknown agent id "${invalidAgent}".`,
      );
      expect(() => resolveModelsTargetAgent(cfg, invalidAgent, { kind: "read" })).toThrow(
        ExpectedCliError,
      );
      expect(() => resolveModelsTargetAgent(cfg, invalidAgent, { kind: "read" })).toThrow(
        `Unknown agent id "${invalidAgent}".`,
      );
    }

    for (const emptyAgent of ["", "   "] as const) {
      expect(() => resolveModelsTargetAgent(cfg, emptyAgent, { kind: "mutation" })).toThrow(
        "--agent must not be blank",
      );
      expect(() => resolveModelsTargetAgent(cfg, emptyAgent, { kind: "read" })).toThrow(
        "--agent must not be blank",
      );
    }
  });

  it.each([
    ["\u001b[31mghost\u001b[0m", "ghost"],
    ["ghost\u001b]8;;https://example.com\u0007客服\u001b]8;;\u0007", "ghost客服"],
    ["ghost\r\n\t客服", "ghost\\r\\n\\t客服"],
    ["\u202eghost\u202c客服", "ghost客服"],
  ])("renders rejected agent %j as one safe diagnostic", (rawAgentId, displayedAgentId) => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };

    for (const kind of ["read", "mutation"] as const) {
      let failure: unknown;
      try {
        resolveModelsTargetAgent(cfg, rawAgentId, { kind });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ExpectedCliError);
      expect(formatCliFailureLines({ title: "Command failed.", error: failure })).toEqual([
        `Unknown agent id "${displayedAgentId}". Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
      ]);
    }
  });
});
