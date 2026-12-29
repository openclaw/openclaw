import { addAbortListener } from "node:events";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
} from "openclaw/plugin-sdk/windows-spawn";
import { CLAUDE_CLI_CLEAR_ENV } from "./cli-constants.js";
import { createClaudeCliTransport, type ClaudeCliTransport } from "./cli-transport.js";

const INITIALIZE_TIMEOUT_MS = 30_000;
const NATIVE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export async function discoverClaudeCliModels(
  params: Pick<ProviderCatalogContext, "env" | "signal" | "deferCleanup">,
): Promise<ModelDefinitionConfig[]> {
  params.signal?.throwIfAborted();
  const env = Object.fromEntries(
    Object.entries(params.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  for (const name of CLAUDE_CLI_CLEAR_ENV) {
    delete env[name];
  }
  const program = resolveWindowsSpawnProgram({
    command: "claude",
    env,
    packageName: "@anthropic-ai/claude-code",
  });
  const invocation = materializeWindowsSpawnProgram(program, [
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
    "--setting-sources",
    "user",
    "--settings",
    '{"disableAllHooks":true,"enabledPlugins":{}}',
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--tools",
    "",
  ]);
  const deadline = new AbortController();
  const timeout = setTimeout(
    () => deadline.abort(new Error("Claude CLI model discovery timed out.")),
    resolveTimeoutMs("plugin.anthropic.cli-model-discovery", INITIALIZE_TIMEOUT_MS),
  );
  timeout.unref();
  const signal = params.signal
    ? AbortSignal.any([params.signal, deadline.signal])
    : deadline.signal;
  const context = {
    command: invocation.command,
    args: invocation.argv,
    cwd: env.HOME ?? process.cwd(),
    env,
    abortSignal: signal,
    assertCurrent: () => signal.throwIfAborted(),
  };
  let transport: ClaudeCliTransport | undefined;
  let abortListener: Disposable | undefined;
  let finishing: Promise<void> | undefined;
  try {
    transport = await createClaudeCliTransport({
      context,
      args: invocation.argv,
      currentContext: () => (signal.aborted ? undefined : context),
      initialize: { hooks: {} },
      onMessage: async () => {},
      onRequest: async () => {
        throw new Error("Model discovery cannot authorize native requests.");
      },
      onError: () => {},
    });
    abortListener = addAbortListener(signal, () => transport?.close());
    const response = await transport.initialize();
    signal.throwIfAborted();
    if (!Array.isArray(response.models)) {
      throw new Error("Claude CLI initialization did not return a model menu.");
    }
    finishing = transport.finishDiscovery();
    const models = new Map<string, ModelDefinitionConfig>();
    const defaultAliasIds = new Set<string>();
    const nativeAliases = new Map<string, Set<string>>();
    for (const option of response.models) {
      if (
        !isRecord(option) ||
        typeof option.resolvedModel !== "string" ||
        !option.resolvedModel.trim()
      ) {
        continue;
      }
      const id = option.resolvedModel.trim();
      const value = typeof option.value === "string" ? option.value.trim() : "";
      if (value && value !== "default" && value !== id) {
        nativeAliases.set(id, (nativeAliases.get(id) ?? new Set()).add(value));
      }
      const displayName = typeof option.displayName === "string" ? option.displayName : id;
      const existing = models.get(id);
      if (existing) {
        if (option.value !== "default" && defaultAliasIds.delete(id)) {
          existing.name = displayName;
        }
        continue;
      }
      if (option.value === "default") {
        defaultAliasIds.add(id);
      }
      const supportedEffortLevels = Array.isArray(option.supportedEffortLevels)
        ? option.supportedEffortLevels
        : [];
      const levels = NATIVE_EFFORT_LEVELS.filter((level) => supportedEffortLevels.includes(level));
      models.set(id, {
        id,
        name: displayName,
        reasoning: levels.length > 0,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        maxTokens: 128_000,
        params: { claudeCodeFastMode: option.supportsFastMode === true },
        thinkingLevelMap: {
          off: option.supportsThinkingOff === false ? null : "off",
          minimal: null,
          ...Object.fromEntries(
            NATIVE_EFFORT_LEVELS.map((level) => [level, levels.includes(level) ? level : null]),
          ),
        },
      });
    }
    // Publish negative capabilities too. Otherwise a hosted metadata donor
    // can introduce a selector or fast mode missing from the native menu.
    for (const [id, model] of models) {
      model.params = {
        ...model.params,
        nativeModelAliases: [...(nativeAliases.get(id) ?? [])].toSorted(),
      };
    }
    return [...models.values()];
  } finally {
    clearTimeout(timeout);
    const cleanup = async () => {
      try {
        await finishing;
      } finally {
        abortListener?.[Symbol.dispose]();
        transport?.close();
        await transport?.waitForExit();
      }
      params.signal?.throwIfAborted();
    };
    if (!finishing || !params.deferCleanup?.(cleanup)) {
      await cleanup();
    }
  }
}
