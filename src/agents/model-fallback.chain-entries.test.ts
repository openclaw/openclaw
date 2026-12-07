import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentModelSchema } from "../config/zod-schema.agent-model.js";
import { FailoverError } from "./failover-error.js";
import type { ModelFallbackRunOptions } from "./model-fallback-attempt.js";
import { runWithModelFallback } from "./model-fallback-runner.js";

/**
 * Object-form chain entries (`{ model, thinking? }`) must drive the same run plan
 * as their bare refs: order decides which candidate runs, an auth failure moves to
 * the next candidate, and a duplicate model+profile repeat still collapses.
 */
type RunCall = [provider: string, model: string];

type Fallbacks = NonNullable<Extract<z.input<typeof AgentModelSchema>, object>["fallbacks"]>;

const calls = (run: ReturnType<typeof vi.fn>): RunCall[] =>
  run.mock.calls.map(([provider, model]) => [provider as string, model as string]);

function cfgWith(fallbacks: Fallbacks): OpenClawConfig {
  return {
    plugins: { enabled: false },
    agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5", fallbacks } } },
  };
}

describe("object-form model chain entries in the fallback runner", () => {
  it("runs the configured order and switches on an auth failure", async () => {
    const run = vi.fn(
      async (provider: string, _model: string, options?: ModelFallbackRunOptions) => {
        if (provider === "anthropic") {
          throw new FailoverError("anthropic auth failed", {
            reason: "auth",
            provider,
            model: "claude-opus-5-5",
          });
        }
        void options;
        return `${provider} answered`;
      },
    );

    const result = await runWithModelFallback({
      cfg: cfgWith([{ model: "openai/gpt-5.4", thinking: "medium" }, "deepseek/deepseek-chat"]),
      provider: "anthropic",
      model: "claude-opus-5-5",
      skipAuthProfileRuntime: true,
      manifestPlugins: [],
      run,
    });

    expect(result.result).toBe("openai answered");
    expect(calls(run)).toEqual([
      ["anthropic", "claude-opus-5-5"],
      ["openai", "gpt-5.4"],
    ]);
  });

  it("collapses a duplicate model entry instead of running it twice", async () => {
    const run = vi.fn(async (provider: string) => {
      if (provider === "anthropic") {
        throw new FailoverError("anthropic auth failed", {
          reason: "auth",
          provider,
          model: "claude-opus-5-5",
        });
      }
      return `${provider} answered`;
    });

    const result = await runWithModelFallback({
      cfg: cfgWith([
        { model: "openai/gpt-5.4", thinking: "medium" },
        { model: "openai/gpt-5.4", thinking: "high" },
        "deepseek/deepseek-chat",
      ]),
      provider: "anthropic",
      model: "claude-opus-5-5",
      skipAuthProfileRuntime: true,
      manifestPlugins: [],
      run,
    });

    expect(result.result).toBe("openai answered");
    // The thinking level is not part of candidate identity, so the repeat is one candidate.
    expect(calls(run)).toEqual([
      ["anthropic", "claude-opus-5-5"],
      ["openai", "gpt-5.4"],
    ]);
  });
});
