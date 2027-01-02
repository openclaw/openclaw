import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { exitCliAfterOutput } from "../one-shot-exit.js";
import { parseOptionalPositiveInteger } from "../parse-positive-integer.js";
import { applyParentDefaultHelpAction } from "../program/parent-default-help.js";
import { formatEnvelopeForText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

function describeWebResultFailure(result: Record<string, unknown>): string | undefined {
  const statusCode = asFiniteNumber(result.statusCode);
  const error = result.error;
  const errorMessage =
    readStringValue(error) ?? readStringValue(asOptionalObjectRecord(error)?.message);
  if (result.ok !== false && (statusCode === undefined || statusCode < 400) && !errorMessage) {
    return undefined;
  }
  return (
    errorMessage ??
    (statusCode ? `provider returned status ${statusCode}` : "provider reported failure")
  );
}

async function runWebCommand(
  capability: "web.search" | "web.fetch",
  json: boolean | undefined,
  run: (signal?: AbortSignal) => Promise<{ provider: string; result: Record<string, unknown> }>,
): Promise<void> {
  const signal = getAsyncWorkSignal();
  let failed = false;
  await runCapabilityCommand(json, formatEnvelopeForText, async () => {
    const { provider, result } = await run(signal);
    const error = describeWebResultFailure(result);
    failed = error !== undefined;
    const guidance =
      !json && capability === "web.search" && typeof result.error === "string"
        ? readStringValue(result.message)?.trim()
        : undefined;
    const failure =
      guidance && guidance !== error
        ? redactSensitiveText(sanitizeTerminalText(`${error}: ${guidance}`))
        : error;
    return {
      ok: !failed,
      capability,
      transport: "local" as const,
      provider,
      attempts: [],
      outputs: [{ result }],
      ...(failure ? { error: failure } : {}),
    } satisfies CapabilityEnvelope;
  });
  if (failed && !signal?.aborted) {
    exitCliAfterOutput(defaultRuntime, 1);
  }
}

export function registerWebCapabilityCommands(capability: Command): void {
  const web = capability.command("web").description("Web capabilities");
  applyParentDefaultHelpAction(web.helpCommand(true));

  web
    .command("search")
    .description("Run web search")
    .requiredOption("--query <text>", "Search query")
    .option("--provider <id>", "Provider id")
    .option("--limit <n>", "Result limit")
    .option("--json", "Output JSON", false)
    .action((opts) =>
      runWebCommand("web.search", opts.json, async (signal) => {
        const query = String(opts.query);
        const provider = opts.provider as string | undefined;
        const limit = parseOptionalPositiveInteger(opts.limit, "--limit");
        const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
        const { getCapabilityWebSearchCommandSecretTargets } =
          await import("../command-secret-targets.js");
        const { resolveLocalCapabilityRuntimeConfig } = await import("./shared.js");
        const { runWebSearch } = await import("../../web-search/runtime.js");
        const rawConfig = await captureRuntimeConfigAsyncReader()();
        const scopedTargets = getCapabilityWebSearchCommandSecretTargets(rawConfig, {
          providerId: provider,
        });
        const cfg = await resolveLocalCapabilityRuntimeConfig({
          commandName: "infer web search",
          ...scopedTargets,
          config: rawConfig,
        });
        return runWebSearch({
          config: cfg,
          providerId: provider,
          signal,
          args: {
            query,
            count: limit,
            limit,
          },
        });
      }),
    );

  web
    .command("fetch")
    .description("Fetch one URL")
    .requiredOption("--url <url>", "URL")
    .option("--provider <id>", "Provider id")
    .option("--format <format>", "Format hint")
    .option("--json", "Output JSON", false)
    .action((opts) =>
      runWebCommand("web.fetch", opts.json, async (signal) => {
        const url = String(opts.url);
        const provider = opts.provider as string | undefined;
        const format = opts.format as string | undefined;
        const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
        const { getCapabilityWebFetchCommandSecretTargets } =
          await import("../command-secret-targets.js");
        const { resolveLocalCapabilityRuntimeConfig } = await import("./shared.js");
        const rawConfig = await captureRuntimeConfigAsyncReader()();
        const scopedTargets = getCapabilityWebFetchCommandSecretTargets(rawConfig, {
          providerId: provider,
        });
        const cfg = await resolveLocalCapabilityRuntimeConfig({
          commandName: "infer web fetch",
          ...scopedTargets,
          config: rawConfig,
        });
        const disabledMessage =
          "web.fetch is disabled. Set tools.web.fetch.enabled=true to enable it.";
        if (provider === undefined) {
          const { createWebFetchTool } = await import("../../agents/tools/web-fetch.js");
          const tool = createWebFetchTool({ config: cfg });
          if (!tool) {
            throwExpectedCliError(disabledMessage);
          }
          const { details: result } = await tool.execute(
            "infer-web-fetch",
            { url, extractMode: format },
            signal,
          );
          if (!isRecord(result)) {
            throw new Error("web.fetch returned no structured result.");
          }
          const resultProvider = isRecord(result.externalContent)
            ? result.externalContent.provider
            : undefined;
          return {
            provider: typeof resultProvider === "string" ? resultProvider : "direct",
            result,
          };
        }
        const { resolveWebFetchDefinition } = await import("../../web-fetch/runtime.js");
        const resolved = resolveWebFetchDefinition({
          config: cfg,
          providerId: provider,
        });
        if (!resolved) {
          throwExpectedCliError(
            cfg.tools?.web?.fetch?.enabled === false
              ? disabledMessage
              : `web.fetch provider "${provider}" is not available; check it with \`openclaw infer web providers\`.`,
          );
        }
        const result = await resolved.definition.execute({ url, extractMode: format }, { signal });
        return { provider: resolved.provider.id, result };
      }),
    );

  registerLocalProvidersCommand(web, "List web providers", async (cfg, agentId) => {
    const { resolveAgentDir } = await import("../../agents/agent-scope.js");
    const { isWebFetchProviderConfigured, listWebFetchProviders } =
      await import("../../web-fetch/runtime.js");
    const { isWebSearchProviderConfigured, listWebSearchProvidersAsync } =
      await import("../../web-search/runtime.js");
    const agentDir = resolveAgentDir(cfg, agentId);
    const { ensureAuthProfileStoreWithoutExternalProfilesAsync } =
      await import("../../agents/auth-profiles/store-runtime.js");
    const authStore = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
    const selectedSearchProvider = normalizeLowercaseStringOrEmpty(
      cfg.tools?.web?.search?.provider,
    );
    const selectedFetchProvider = normalizeLowercaseStringOrEmpty(cfg.tools?.web?.fetch?.provider);
    return {
      search: (await listWebSearchProvidersAsync({ config: cfg })).map((provider) => ({
        available: true,
        configured: isWebSearchProviderConfigured({ provider, config: cfg, agentDir, authStore }),
        selected: provider.id === selectedSearchProvider,
        id: provider.id,
        envVars: provider.envVars,
      })),
      fetch: listWebFetchProviders({ config: cfg }).map((provider) => ({
        available: true,
        configured: isWebFetchProviderConfigured({ provider, config: cfg }),
        selected: provider.id === selectedFetchProvider,
        id: provider.id,
        envVars: provider.envVars,
      })),
    };
  });
}
