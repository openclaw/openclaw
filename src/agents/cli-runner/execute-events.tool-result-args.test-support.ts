import { vi } from "vitest";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import type { CliToolTracking } from "./execute-tool-tracking.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

export function buildContext(runId: string): PreparedCliRunContext {
  const backend = {
    command: "claude",
    args: [],
    output: "jsonl" as const,
    input: "stdin" as const,
    serialize: true,
  };
  return createPreparedCliContext(
    {
      provider: "claude-cli",
      model: "claude-haiku-4-5",
      runId,
      agentId: "main",
      sessionKey: "agent:main:main",
    },
    {
      id: "claude-cli",
      config: backend,
      bundleMcp: false,
      projectNativeToolAuthority: buildAnthropicCliBackend().projectNativeToolAuthority,
    },
  );
}

export function buildToolTracking(): CliToolTracking {
  return {
    shouldSuppressAssistantOutput: vi.fn(() => false),
    handleCliToolUseStart: vi.fn(),
    handleCliToolResult: vi.fn(),
    resolveCliLoopbackTerminalOutcome: vi.fn(() => undefined),
    resolveCliLoopbackCall: vi.fn(() => undefined),
    beginGatewayCapture: vi.fn(),
  } as unknown as CliToolTracking;
}
