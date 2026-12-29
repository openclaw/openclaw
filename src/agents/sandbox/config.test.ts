import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSandboxConfigForAgent } from "./config.js";

describe("sandbox config", () => {
  it("tracks whether tmpfs came from defaults or explicit config", () => {
    expect(resolveSandboxConfigForAgent().dockerTmpfsSource).toBe("default");
    expect(
      resolveSandboxConfigForAgent({
        agents: {
          defaults: {
            sandbox: {
              docker: { tmpfs: ["/run"] },
            },
          },
        },
      }).dockerTmpfsSource,
    ).toBe("configured");
  });

  it.each([
    { explicitMs: undefined, expected: 640 },
    { explicitMs: 230, expected: 230 },
  ])(
    "uses the scoped browser startup timeout unless explicitly overridden: $expected",
    ({ explicitMs, expected }) => {
      const cfg: OpenClawConfig = {
        timeouts: { "agents.sandbox.browser-startup": 640 },
        agents: { defaults: { sandbox: { browser: { autoStartTimeoutMs: explicitMs } } } },
      };
      expect(resolveSandboxConfigForAgent(cfg).browser.autoStartTimeoutMs).toBe(expected);
    },
  );

  it("caps browser autostart timeout to a timer-safe delay", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          sandbox: {
            browser: {
              autoStartTimeoutMs: Number.MAX_SAFE_INTEGER,
            },
          },
        },
      },
    };

    expect(resolveSandboxConfigForAgent(cfg, "main").browser.autoStartTimeoutMs).toBe(
      MAX_TIMER_TIMEOUT_MS,
    );
  });
});
