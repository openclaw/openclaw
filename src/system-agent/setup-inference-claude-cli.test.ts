import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import { describeClaudeCliAuthFailure } from "./setup-inference-claude-cli.js";

const claude = vi.hoisted(() => ({
  probe: vi.fn<NonNullable<ProviderPlugin["prepareSyntheticAuth"]>>(),
}));

// mock-isolation: Stand in for the Anthropic plugin's `claude auth status` probe without a CLI.
vi.mock("../plugins/provider-discovery.runtime.js", () => {
  const providers = [
    { id: "claude-cli", label: "Claude CLI", auth: [], prepareSyntheticAuth: claude.probe },
  ];
  return {
    resolvePluginDiscoveryProvidersRuntime: () => providers,
    resolvePluginDiscoveryProvidersRuntimeAsync: async () => providers,
  };
});

const cliError = "Not logged in · Please run /login";
const nativeLogin = (kind: "subscription" | "api") => ({
  apiKey: "synthetic-native-presence",
  source: "Claude CLI native auth",
  mode: "oauth" as const,
  nativeAuth: { runtime: "claude-cli", mode: "oauth" as const, display: { kind } },
});

describe("describeClaudeCliAuthFailure", () => {
  beforeEach(() => {
    claude.probe.mockReset();
  });

  it("tells a missing Claude Code login apart from a rejected one", async () => {
    claude.probe.mockResolvedValueOnce(undefined);
    await expect(describeClaudeCliAuthFailure({}, cliError, undefined)).resolves.toEqual({
      error: "Claude Code isn’t signed in. Run claude auth login, then try again.",
      activationRecovery: "claude-code-sign-in",
    });

    claude.probe.mockResolvedValueOnce(nativeLogin("subscription"));
    await expect(
      describeClaudeCliAuthFailure(
        {},
        "OAuth session expired and could not be refreshed",
        undefined,
      ),
    ).resolves.toEqual({
      error: "Claude Code’s sign-in expired or was revoked. Run claude auth login, then try again.",
      activationRecovery: "claude-code-sign-in",
    });
    expect(claude.probe).toHaveBeenCalledTimes(2);
  });

  it("keeps the original error when Claude Code uses an API key or its status is unknown", async () => {
    claude.probe.mockResolvedValueOnce(nativeLogin("api"));
    await expect(describeClaudeCliAuthFailure({}, "Invalid API key", undefined)).resolves.toEqual({
      error: "Invalid API key",
    });

    claude.probe.mockRejectedValueOnce(new Error("probe failed"));
    await expect(describeClaudeCliAuthFailure({}, cliError, undefined)).resolves.toEqual({
      error: cliError,
    });
  });
});
