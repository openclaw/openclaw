import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCodeModeConfig, type CodeModeLimitAdjustment } from "./code-mode-runtime.js";

describe("Code Mode configuration", () => {
  it("uses the original Code Mode limits without a model or authored settings", () => {
    expect(resolveCodeModeConfig()).toEqual({
      enabled: "auto",
      executor: "node",
      mode: "only",
      timeoutMs: 10000,
      memoryLimitBytes: 67108864,
      maxOutputBytes: 65536,
      maxSnapshotBytes: 10485760,
      maxPendingToolCalls: 16,
      snapshotTtlSeconds: 900,
      searchDefaultLimit: 8,
      maxSearchLimit: 50,
    });
  });

  it("applies partial defaults below authored settings and within execution limits", () => {
    const defaults = {
      enabled: true,
      executor: undefined,
      timeoutMs: 1,
      maxSearchLimit: 100,
      maxPendingToolCalls: 99999,
    };
    const config: OpenClawConfig = {
      agents: {
        defaults: { models: { "test/model": { codeMode: false } } },
        entries: { ops: { tools: { codeMode: { timeoutMs: 2345 } } } },
      },
    };
    expect(resolveCodeModeConfig(config, undefined, undefined, defaults)).toMatchObject({
      enabled: true,
      executor: "node",
      timeoutMs: 100,
      maxSearchLimit: 50,
      maxPendingToolCalls: 128,
    });
    expect(resolveCodeModeConfig(config, "ops", undefined, defaults)).toMatchObject({
      enabled: true,
      timeoutMs: 2345,
    });
    const model = { provider: "test", modelId: "model" };
    expect(resolveCodeModeConfig(config, "ops", model, defaults).enabled).toBe(false);
    for (const codeMode of [{}, { timeoutMs: 3456 }, false]) {
      expect(resolveCodeModeConfig({ tools: { codeMode } }, "ops", model, defaults).enabled).toBe(
        false,
      );
    }
  });

  it("model on overrides global off", () => {
    const cfg: OpenClawConfig = {
      tools: { codeMode: { enabled: false, timeoutMs: 1234, maxOutputBytes: 4096 } },
      agents: {
        defaults: { models: { "test/model-a": { codeMode: true } } },
        entries: {
          ops: {
            tools: { codeMode: { timeoutMs: 2345 } },
            models: { "test/model-a": { alias: "A" } },
          },
        },
      },
    };
    expect(
      resolveCodeModeConfig(cfg, "ops", { provider: "test", modelId: "model-a" }),
    ).toMatchObject({ enabled: true, timeoutMs: 2345, maxOutputBytes: 4096 });
    expect(
      resolveCodeModeConfig(cfg, "ops", { provider: "test", modelId: "model-b" }).enabled,
    ).toBe(false);
  });

  it("records each winning source and both bounds without changing execution settings", () => {
    const config: OpenClawConfig = {
      tools: { codeMode: { executor: "node", mode: "only", timeoutMs: 1 } },
      agents: { entries: { ops: { tools: { codeMode: { executor: "node" } } } } },
    };
    const defaults = { enabled: true, maxPendingToolCalls: 129 };
    const sources: Record<string, string> = {};
    const adjustments: CodeModeLimitAdjustment[] = [];
    const resolved = resolveCodeModeConfig(config, "ops", undefined, defaults, {
      source(field, source) {
        sources[field] = source;
      },
      adjustment: (adjustment) => adjustments.push(adjustment),
    });
    expect(resolved).toEqual(resolveCodeModeConfig(config, "ops", undefined, defaults));
    expect(resolved).toMatchObject({ enabled: false, timeoutMs: 100, maxPendingToolCalls: 128 });
    expect(sources).toMatchObject({
      enabled: "global",
      executor: "agent",
      mode: "global",
      timeoutMs: "global",
      maxPendingToolCalls: "profile",
      memoryLimitBytes: "base",
    });
    expect(adjustments).toEqual([
      { field: "timeoutMs", requested: 1, effective: 100, reason: "minimum" },
      { field: "maxPendingToolCalls", requested: 129, effective: 128, reason: "maximum" },
    ]);
  });

  it("resolves object config defaults", () => {
    expect(resolveCodeModeConfig()).toMatchObject({ enabled: "auto", executor: "node" });
    expect(resolveCodeModeConfig({ tools: { codeMode: true } })).toMatchObject({
      enabled: true,
      executor: "node",
    });
    const resolved = resolveCodeModeConfig({
      tools: {
        codeMode: {
          timeoutMs: 1234,
        },
      },
    } as never);
    expect(resolved.enabled).toBe(false);
    expect(resolveCodeModeConfig({ tools: { codeMode: { enabled: true } } } as never).enabled).toBe(
      true,
    );
    expect(resolved.executor).toBe("node");
    expect(resolved.mode).toBe("only");
    expect(resolved.timeoutMs).toBe(1234);
    const limitedSearch = resolveCodeModeConfig({
      tools: {
        codeMode: {
          enabled: true,
          maxSearchLimit: 3,
        },
      },
    } as never);
    expect(limitedSearch.searchDefaultLimit).toBe(3);
    expect(limitedSearch.maxSearchLimit).toBe(3);
  });

  it("inherits the executor independently of activation and overrides it per agent", () => {
    const config: OpenClawConfig = {
      tools: { codeMode: { enabled: "auto", executor: "quickjs", timeoutMs: 2500 } },
      agents: {
        entries: {
          inherited: { tools: { codeMode: true } },
          fast: { tools: { codeMode: { executor: "node" } } },
        },
      },
    };

    expect(resolveCodeModeConfig(config, "inherited")).toMatchObject({
      enabled: true,
      executor: "quickjs",
      timeoutMs: 2500,
    });
    expect(resolveCodeModeConfig(config, "fast")).toMatchObject({
      enabled: "auto",
      executor: "node",
      timeoutMs: 2500,
    });
    expect(resolveCodeModeConfig(config, "missing").executor).toBe("quickjs");
  });
});
