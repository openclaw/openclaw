import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { collectOption } from "../program/helpers.js";
import { formatEnvelopeForText, providerSummaryText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

function stripProviderScopedMemoryDefaults(cfg: OpenClawConfig): OpenClawConfig {
  const search = cfg.memory?.search;
  if (!search) {
    return cfg;
  }
  const {
    provider: _provider,
    remote: _remote,
    fallback: _fallback,
    model: _model,
    inputFormat: _inputFormat,
    inputType: _inputType,
    queryInputType: _queryInputType,
    queryInstruction: _queryInstruction,
    documentInputType: _documentInputType,
    outputDimensionality: _outputDimensionality,
    local: _local,
    multimodal: _multimodal,
    ...shared
  } = search;
  return { ...cfg, memory: { ...cfg.memory, search: shared } };
}

export function registerEmbeddingCapabilityCommands(capability: Command): void {
  const embeddingCommand = capability
    .command("embedding")
    .description("Embedding providers")
    .option("--agent <id>", "Agent whose model and auth state should be used");

  embeddingCommand
    .command("create")
    .description("Create embeddings")
    .requiredOption("--text <text>", "Input text", collectOption)
    .option("--provider <id>", "Provider id")
    .option("--model <provider/model>", "Model override")
    .option(
      "--agent <id>",
      "Agent whose saved provider auth is used (default: agents.defaults.systemAgent.agentId, then the sole agent)",
    )
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, formatEnvelopeForText, async () => {
        const {
          requireProviderModelOverride,
          resolveLocalCapabilityAgent,
          resolveCapabilityAgentOption,
        } = await import("./shared.js");
        const texts = opts.text as string[];
        const agent = resolveCapabilityAgentOption(command, opts.agent);
        const { getMemoryEmbeddingCommandSecretTargetIds } =
          await import("../command-secret-targets.js");
        const { createEmbeddingProvider } =
          await import("../../plugin-sdk/memory-core-bundled-runtime.js");
        const modelRef = requireProviderModelOverride(opts.model as string | undefined);
        const { cfg, agentId, agentDir } = await resolveLocalCapabilityAgent({
          commandName: "infer embedding create",
          targetIds: getMemoryEmbeddingCommandSecretTargetIds(),
          agent,
        });
        const flagProvider = normalizeOptionalString(opts.provider);
        if (
          flagProvider &&
          modelRef &&
          flagProvider.toLowerCase() !== modelRef.provider.toLowerCase()
        ) {
          throwExpectedCliError(
            `Embedding --provider "${flagProvider}" must match the provider "${modelRef.provider}" in --model. Model ids that contain a slash need the provider prefix, for example --model ${flagProvider}/<model id>.`,
          );
        }
        const explicitProvider = flagProvider ?? modelRef?.provider;
        let memorySearch: typeof import("../../agents/memory-search.js") | undefined;
        let memoryConfig = cfg;
        if (!modelRef && !flagProvider) {
          memorySearch = await import("../../agents/memory-search.js");
        } else if (!modelRef && flagProvider) {
          const [{ getMemoryEmbeddingProvider }, { OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID }] =
            await Promise.all([
              import("../../plugins/memory-embedding-provider-runtime.js"),
              import("../../plugins/embedding-provider-config.js"),
            ]);
          const normalizeProviderRoute = (provider: string) => provider.trim().toLowerCase();
          const sameEmbeddingRoute = (left: string, right: string) => {
            if (normalizeProviderRoute(left) === normalizeProviderRoute(right)) {
              return true;
            }
            const leftAdapter = getMemoryEmbeddingProvider(left, cfg);
            const rightAdapter = getMemoryEmbeddingProvider(right, cfg);
            if (
              leftAdapter?.id === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID &&
              rightAdapter?.id === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID
            ) {
              return false;
            }
            return Boolean(leftAdapter && rightAdapter && leftAdapter.id === rightAdapter.id);
          };
          const resolvedProvider = flagProvider.toLowerCase() === "auto" ? "openai" : flagProvider;
          const requestedAdapter = getMemoryEmbeddingProvider(resolvedProvider, cfg);
          if (
            requestedAdapter?.id === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID &&
            !requestedAdapter.defaultModel
          ) {
            const candidate = await import("../../agents/memory-search.js");
            const { resolveAgentConfig } = await import("../../agents/agent-scope.js");
            const overrides = resolveAgentConfig(cfg, agentId)?.memory?.search;
            const selectedProvider = candidate.resolveMemorySearchProviderId(
              overrides?.provider ?? cfg.memory?.search?.provider,
            );
            if (
              selectedProvider !== "none" &&
              normalizeProviderRoute(selectedProvider) === normalizeProviderRoute(flagProvider)
            ) {
              memorySearch = candidate;
              const defaultProvider = candidate.resolveMemorySearchProviderId(
                cfg.memory?.search?.provider,
              );
              if (overrides?.provider && !sameEmbeddingRoute(selectedProvider, defaultProvider)) {
                memoryConfig = stripProviderScopedMemoryDefaults(cfg);
              }
            }
          }
        }
        const memory = memorySearch?.resolveMemorySearchConfig(memoryConfig, agentId);
        const configuredMemory = memory?.provider === "none" ? undefined : memory;
        const result = await createEmbeddingProvider({
          config: cfg,
          agentDir,
          provider: explicitProvider ?? configuredMemory?.provider ?? "auto",
          fallback: "none",
          model: modelRef?.model ?? configuredMemory?.model ?? "",
          ...(configuredMemory
            ? {
                remote: configuredMemory.remote,
                local: configuredMemory.local,
                outputDimensionality: configuredMemory.outputDimensionality,
              }
            : {}),
        });
        if (!result.provider) {
          throw new Error(result.providerUnavailableReason ?? "No embedding provider available.");
        }
        const provider = result.provider;
        const signal = getAsyncWorkSignal();
        let embeddings: number[][];
        try {
          embeddings = await provider.embedBatch(texts, { inputType: "document", signal });
        } catch (err) {
          await Promise.resolve()
            .then(() => provider.close?.())
            .catch(() => {});
          throw err;
        }
        await provider.close?.();
        return {
          ok: true,
          capability: "embedding.create",
          transport: "local" as const,
          provider: provider.id,
          model: provider.model,
          attempts: result.fallbackFrom
            ? [{ provider: result.fallbackFrom, outcome: "failed", error: result.fallbackReason }]
            : [],
          outputs: embeddings.map((embedding, index) => ({
            text: texts[index],
            embedding,
            dimensions: embedding.length,
          })),
        } satisfies CapabilityEnvelope;
      }),
    );

  registerLocalProvidersCommand(
    embeddingCommand,
    "List embedding providers",
    async (cfg, agentId) => {
      const { providerHasGenericConfig } = await import("./shared.js");
      const { resolveMemorySearchConfig } = await import("../../agents/memory-search.js");
      const { listEmbeddingProviders } =
        await import("../../plugins/embedding-provider-runtime.js");
      const { listRegisteredMemoryEmbeddingProviderAdapters } =
        await import("../../plugins/memory-embedding-provider-runtime.js");
      const resolvedMemory = resolveMemorySearchConfig(cfg, agentId);
      const selectedProvider =
        resolvedMemory?.provider === "none" ? undefined : resolvedMemory?.provider;
      const providers = new Map(
        listRegisteredMemoryEmbeddingProviderAdapters().map((provider) => [
          provider.id,
          {
            id: provider.id,
            defaultModel: provider.defaultModel,
            transport: provider.transport,
            autoSelectPriority: provider.autoSelectPriority,
          },
        ]),
      );
      for (const provider of listEmbeddingProviders(cfg)) {
        if (providers.has(provider.id)) {
          continue;
        }
        providers.set(provider.id, {
          id: provider.id,
          defaultModel: provider.defaultModel,
          transport: provider.transport,
          autoSelectPriority: undefined,
        });
      }
      if (selectedProvider && !providers.has(selectedProvider)) {
        providers.set(selectedProvider, {
          id: selectedProvider,
          defaultModel: resolvedMemory?.model || undefined,
          transport: providerHasGenericConfig({ cfg, providerId: selectedProvider, agentId })
            ? "remote"
            : undefined,
          autoSelectPriority: undefined,
        });
      }
      return Array.from(providers.values()).map((provider) => ({
        available: true,
        configured:
          provider.id === selectedProvider ||
          providerHasGenericConfig({
            cfg,
            providerId: provider.id,
            agentId,
          }),
        selected: provider.id === selectedProvider,
        id: provider.id,
        defaultModel: provider.defaultModel,
        transport: provider.transport,
        autoSelectPriority: provider.autoSelectPriority,
      }));
    },
    providerSummaryText,
  );
}
