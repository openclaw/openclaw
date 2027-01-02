import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { detectMime, normalizeMimeType } from "@openclaw/media-core/mime";
import { normalizeAgentIdSelectorStrict } from "@openclaw/normalization-core/agent-id";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import {
  normalizeOptionalString,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { listAgentIds } from "../../agents/agent-roster.js";
import { collectTextContentBlocks } from "../../agents/content-blocks.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { normalizeThinkLevel, THINKING_LEVELS_HELP } from "../../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { cliGatewayTraceOptions } from "../../gateway/cli-trace.js";
import { MODEL_RUN_OUTPUT } from "../../gateway/events.js";
import { ADMIN_SCOPE } from "../../gateway/operator-scopes.js";
import { resolveFilesystemPath } from "../../infra/home-dir.js";
import { decodeUtf8Input } from "../../infra/utf8-input.js";
import { defaultRuntime } from "../../runtime.js";
import {
  AsyncWorkScope,
  captureAsyncWorkTracker,
  getAsyncWorkSignal,
} from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { collectOption } from "../program/helpers.js";
import { formatEnvelopeForText, providerSummaryText } from "./output.js";
import { registerLocalProvidersCommand, runCapabilityCommand } from "./providers-command.js";
import type { CapabilityEnvelope } from "./result-types.js";

const LOCAL_MODEL_RUN_SYSTEM_PROMPT = "You are a personal assistant running inside OpenClaw.";
const HEIC_MODEL_RUN_MIMES = new Set([
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
]);

async function resolveRemoteOnlyAgentId(cfg: OpenClawConfig, agent: string | undefined) {
  if (!agent) {
    return undefined;
  }
  const selector = normalizeAgentIdSelectorStrict(agent.trim());
  if (!selector.ok || listAgentIds(cfg).includes(selector.value)) {
    return undefined;
  }
  const { isImplicitLocalGatewayTarget } = await import("../../gateway/call.js");
  return (await isImplicitLocalGatewayTarget({ config: cfg })) ? undefined : selector.value;
}

async function loadModelCatalogForInspection(cfg: OpenClawConfig, rawAgentId?: string) {
  const { resolveCapabilityProviderAgentId } = await import("./shared.js");
  const { readPreparedModelCatalog } = await import("../../agents/prepared-model-catalog.js");
  const agentId =
    rawAgentId === undefined ? undefined : resolveCapabilityProviderAgentId(cfg, rawAgentId);
  const prepared = await readPreparedModelCatalog({ config: cfg, agentId, readOnly: true });
  return prepared.toSorted(
    (a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id),
  );
}

async function buildModelProviders(cfg: OpenClawConfig, agentId: string) {
  const { providerHasGenericConfig } = await import("./shared.js");
  const { resolveModelRefOverride } = await import("../../shared/model-ref-override.js");
  const { resolveAgentEffectiveModelPrimary } = await import("../../agents/agent-scope.js");
  const { getProviderEnvVarsCore } = await import("../../secrets/provider-env-vars.js");
  const catalog = await loadModelCatalogForInspection(cfg, agentId);
  const selectedProvider = resolveModelRefOverride(
    resolveAgentEffectiveModelPrimary(cfg, agentId),
  ).provider;
  const grouped = new Map<
    string,
    {
      provider: string;
      count: number;
      defaults: string[];
      available: boolean;
      configured: boolean;
      selected: boolean;
    }
  >();
  for (const entry of catalog) {
    const current = grouped.get(entry.provider) ?? {
      provider: entry.provider,
      count: 0,
      defaults: [],
      available: true,
      configured: providerHasGenericConfig({
        cfg,
        providerId: entry.provider,
        agentId,
        envVars: getProviderEnvVarsCore(entry.provider),
      }),
      selected: selectedProvider === entry.provider,
    };
    current.count += 1;
    if (current.defaults.length < 3) {
      current.defaults.push(entry.id);
    }
    grouped.set(entry.provider, current);
  }
  return [...grouped.values()].toSorted((a, b) => a.provider.localeCompare(b.provider));
}

async function expandConfiguredModelAlias(
  raw: string | undefined,
  cfg: OpenClawConfig,
  agentId: string,
): Promise<string | undefined> {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return raw;
  }
  const { model, profile } = splitTrailingAuthProfile(trimmed);
  if (!model || model.includes("/")) {
    return raw;
  }
  const { resolveModelRefWithConfiguredAliases } =
    await import("../../agents/model-selection-shared.js");
  const resolved = resolveModelRefWithConfiguredAliases({
    cfg,
    agentId,
    raw: model,
    defaultProvider: DEFAULT_PROVIDER,
  });
  if (!resolved?.alias) {
    return raw;
  }
  const { provider, model: target } = resolved.ref;
  if (!profile) {
    return `${provider}/${target}`;
  }
  return `${provider}/${splitTrailingAuthProfile(target).model}@${profile}`;
}

export function registerModelCapabilityCommands(capability: Command): void {
  const model = capability
    .command("model")
    .description("Text inference and model catalog commands")
    .option("--agent <id>", "Agent whose model and auth state should be used");

  model
    .command("run")
    .description("Run a one-shot model turn")
    .option("--prompt <text>", "Prompt text")
    .option("--prompt-file <path>", "Prompt file relative to the current directory (max 1 MiB)")
    .option("--prompt-stdin", "Read a UTF-8 prompt from stdin (max 1 MiB)")
    .option("--file <path>", "Image file", collectOption, [])
    .option("--model <provider/model>", "Model override")
    .option("--thinking <level>", "Thinking level override")
    .option("--local", "Force local execution", false)
    .option("--gateway", "Force gateway execution", false)
    .option(
      "--agent <id>",
      "Agent whose model and credentials own the run (default: agents.defaults.systemAgent.agentId, then the sole agent)",
    )
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, formatEnvelopeForText, async () => {
        const signal = getAsyncWorkSignal();
        const { resolveCapabilityAgentOption, resolveTransport } = await import("./shared.js");
        if (
          [opts.prompt, opts.promptFile, opts.promptStdin].filter((value) => value !== undefined)
            .length !== 1
        ) {
          throwExpectedCliError("Use exactly one of --prompt, --prompt-file, or --prompt-stdin.");
        }
        let prompt = opts.prompt;
        if (opts.promptFile !== undefined) {
          const { root } = await import("../../infra/fs-safe.js");
          const promptRoot = await root(process.cwd());
          prompt = decodeUtf8Input(
            await promptRoot.readBytes(opts.promptFile, { maxBytes: 1_048_576 }),
            "--prompt-file",
          );
        }
        if (opts.promptStdin) {
          const { readByteStreamWithLimit } =
            await import("@openclaw/media-core/read-byte-stream-with-limit");
          prompt = decodeUtf8Input(
            await readByteStreamWithLimit(process.stdin, { maxBytes: 1_048_576 }),
            "--prompt-stdin",
          );
        }
        if (normalizeOptionalString(prompt) === undefined) {
          throwExpectedCliError("--prompt cannot be empty or whitespace-only.");
        }
        const thinking = normalizeThinkLevel(opts.thinking);
        if (opts.thinking !== undefined && !thinking) {
          throwExpectedCliError(`Invalid thinking level. Use one of: ${THINKING_LEVELS_HELP}.`);
        }
        const transport = resolveTransport({
          local: Boolean(opts.local),
          gateway: Boolean(opts.gateway),
          defaultTransport: "local",
        });
        const agent = resolveCapabilityAgentOption(command, opts.agent);
        const run = async (
          gateway?: <R>(
            params: Record<string, unknown>,
            modelOverride: boolean,
            bareRemoteAlias?: boolean,
          ) => Promise<R>,
          localGatewayAbsent?: true,
        ): Promise<CapabilityEnvelope> => {
          const files = opts.file as string[] | undefined;
          const requestedModel = opts.model as string | undefined;
          const {
            requireProviderModelOverride,
            resolveCapabilityProviderAgentId,
            resolveLocalCapabilityRuntimeConfig,
          } = await import("./shared.js");
          const { getModelsCommandSecretTargetIds } = await import("../model-secret-targets.js");
          const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
          const { canonicalizeCaseOnlyCatalogModelRef } =
            await import("../../agents/model-selection.js");
          const { hasObservedModelUsage, normalizeUsage } = await import("../../agents/usage.js");
          const cfg = !gateway
            ? await resolveLocalCapabilityRuntimeConfig({
                commandName: "infer model run",
                targetIds: getModelsCommandSecretTargetIds(),
                ...(localGatewayAbsent ? { localGatewayAbsent } : {}),
              })
            : await captureRuntimeConfigAsyncReader()();
          const remoteOnlyAgentId =
            transport === "gateway" ? await resolveRemoteOnlyAgentId(cfg, agent) : undefined;
          const agentId =
            remoteOnlyAgentId ?? resolveCapabilityProviderAgentId(cfg, agent, "infer model run");
          let remoteModelOverride: { provider?: string; model: string } | undefined;
          let modelRef: string | undefined;
          let hasExplicitProviderModelOverride = false;
          if (remoteOnlyAgentId) {
            const trimmedModel = requestedModel?.trim();
            if (trimmedModel) {
              const { model: bareModel } = splitTrailingAuthProfile(trimmedModel);
              if (!bareModel) {
                throwExpectedCliError("Model overrides must use the form <provider/model>.");
              }
              remoteModelOverride = bareModel.includes("/")
                ? requireProviderModelOverride(trimmedModel)
                : { model: trimmedModel };
              hasExplicitProviderModelOverride = Boolean(remoteModelOverride);
            }
          } else {
            const requestedModelRef = await expandConfiguredModelAlias(
              requestedModel,
              cfg,
              agentId,
            );
            const explicitModelOverride = requireProviderModelOverride(requestedModelRef);
            modelRef = await canonicalizeCaseOnlyCatalogModelRef({
              raw: requestedModelRef,
              cfg,
              defaultProvider: DEFAULT_PROVIDER,
              loadCatalog: () => loadModelCatalogForInspection(cfg, agentId),
              preserveAuthProfile: !gateway,
            });
            hasExplicitProviderModelOverride = Boolean(explicitModelOverride);
          }
          const imageFiles = await Promise.all(
            (files ?? []).map(async (filePath) => {
              const resolvedPath = resolveFilesystemPath(filePath);
              const buffer = await fs.readFile(resolvedPath);
              const mimeType = normalizeMimeType(
                await detectMime({
                  buffer,
                  filePath: resolvedPath,
                }),
              );
              if (!mimeType?.startsWith("image/")) {
                throw new Error(
                  `Unsupported --file for model run: ${resolvedPath}. Only image files are supported; use infer audio transcribe for audio files.`,
                );
              }
              const isHeic = HEIC_MODEL_RUN_MIMES.has(mimeType);
              const imageBuffer = isHeic
                ? await (await import("../../media/media-services.js")).convertHeicToJpeg(buffer)
                : buffer;
              return {
                path: resolvedPath,
                fileName: path.basename(resolvedPath),
                mimeType: isHeic ? "image/jpeg" : mimeType,
                data: imageBuffer.toString("base64"),
              };
            }),
          );
          const inputs =
            imageFiles.length > 0
              ? {
                  inputs: imageFiles.map((image) => ({
                    path: image.path,
                    mimeType: image.mimeType,
                  })),
                }
              : {};
          const messageContent =
            imageFiles.length > 0
              ? [
                  { type: "text" as const, text: prompt },
                  ...imageFiles.map((image) => ({
                    type: "image" as const,
                    data: image.data,
                    mimeType: image.mimeType,
                  })),
                ]
              : prompt;
          if (!gateway) {
            const {
              acquireSimpleCompletionModelForAgent,
              completeWithPreparedSimpleCompletionModel,
            } = await import("../../agents/simple-completion-runtime.js");
            const callerResult = createDeferredCore<CapabilityEnvelope>();
            const trackOwner = captureAsyncWorkTracker();
            void trackOwner(async () => {
              const { prepareLocalCapabilityAccountSecrets } =
                await import("./local-account-secrets.js");
              await prepareLocalCapabilityAccountSecrets({ cfg, agentId });
              const prepared = await acquireSimpleCompletionModelForAgent({
                cfg,
                agentId,
                modelRef,
                allowMissingApiKeyModes: ["aws-sdk"],
                ...(hasExplicitProviderModelOverride
                  ? { allowBundledStaticCatalogFallback: true }
                  : {}),
                skipAgentDiscovery: true,
              });
              if ("error" in prepared) {
                throw new Error(prepared.error);
              }
              const work = new AsyncWorkScope();
              try {
                callerResult.resolve(
                  await work.track(async () => {
                    if (prepared.selection.provider === "codex") {
                      throw new Error(
                        'The codex provider is served by the Codex app-server agent runtime, not the local simple-completion transport. Use an openai/<model> ref with provider/model agentRuntime.id: "codex", run through the gateway, or use /codex commands.',
                      );
                    }
                    if (imageFiles.length > 0 && !prepared.model.input.includes("image")) {
                      throw new Error(
                        `Model "${prepared.selection.provider}/${prepared.selection.modelId}" does not accept image input, so --file cannot be sent to it. Use an image-capable model, run openclaw infer image describe, or add --gateway to describe images for text-only models.`,
                      );
                    }
                    const localModelRunSystemPrompt =
                      prepared.model.api === "openai-chatgpt-responses"
                        ? LOCAL_MODEL_RUN_SYSTEM_PROMPT
                        : undefined;
                    const result = await completeWithPreparedSimpleCompletionModel({
                      model: prepared.model,
                      auth: prepared.auth,
                      cfg,
                      agentId,
                      context: {
                        ...(localModelRunSystemPrompt
                          ? { systemPrompt: localModelRunSystemPrompt }
                          : {}),
                        messages: [
                          {
                            role: "user",
                            content: messageContent,
                            timestamp: Date.now(),
                          },
                        ],
                      },
                      options: {
                        maxTokens:
                          typeof prepared.model.maxTokens === "number" &&
                          Number.isFinite(prepared.model.maxTokens)
                            ? prepared.model.maxTokens
                            : undefined,
                        ...(thinking ? { reasoning: thinking } : {}),
                        signal,
                      },
                    });
                    const text = collectTextContentBlocks(result.content).join("").trim();
                    const detail = result.errorMessage?.trim();
                    const ending = detail && /[.!?]$/u.test(detail) ? "" : ".";
                    let target = `for provider "${prepared.selection.provider}" model "${prepared.selection.modelId}"${detail ? `: ${detail}` : ""}${ending}`;
                    if (result.stopReason === "error") {
                      const { classifyAssistantFailoverReason } =
                        await import("../../agents/embedded-agent-helpers/assistant-message-failures.js");
                      const { getModelProviderRuntimePluginHandle } =
                        await import("../../plugins/provider-hook-runtime.js");
                      const reason = classifyAssistantFailoverReason(result, {
                        provider: prepared.model.provider,
                        providerOwner:
                          getModelProviderRuntimePluginHandle(prepared.model)?.plugin ?? null,
                      });
                      if (reason === "billing") {
                        target +=
                          " Check the provider's billing and available quota before retrying.";
                      } else if (reason === "rate_limit") {
                        target += " Retry after the provider's rate limit resets.";
                      }
                    }
                    if (!text) {
                      const {
                        hasOnlyAssistantReasoningContent,
                        isReasoningOnlyLengthAssistantTurn,
                      } = await import("@openclaw/ai/internal/shared");
                      const completedWithoutError =
                        (result.stopReason === "stop" || result.stopReason === "length") && !detail;
                      if (completedWithoutError && hasOnlyAssistantReasoningContent(result)) {
                        const limitHint = isReasoningOnlyLengthAssistantTurn(result)
                          ? " It stopped at the output token limit while reasoning; a lower --thinking level may leave room for text."
                          : "";
                        throw new Error(
                          `Model returned reasoning but no text output ${target}${limitHint}`,
                        );
                      }
                      throw new Error(`No text output returned ${target}`);
                    }
                    if (result.stopReason === "error" || result.stopReason === "aborted") {
                      throw new Error(
                        `Model run ${result.stopReason === "aborted" ? "aborted" : "failed"} ${target}`,
                      );
                    }
                    const normalizedUsage = normalizeUsage(result.usage);
                    const usage = hasObservedModelUsage(normalizedUsage)
                      ? normalizedUsage
                      : undefined;
                    return {
                      ok: true,
                      capability: "model.run",
                      transport: "local" as const,
                      provider: prepared.selection.provider,
                      model: prepared.selection.modelId,
                      usage,
                      lastCallUsage: usage,
                      attempts: [],
                      ...inputs,
                      outputs: [
                        {
                          text,
                          mediaUrl: null,
                        },
                      ],
                    } satisfies CapabilityEnvelope;
                  }),
                );
              } catch (error) {
                callerResult.reject(error);
              } finally {
                await work.drain();
                await prepared[Symbol.asyncDispose]();
              }
            }).catch((error: unknown) => callerResult.reject(error));
            return await callerResult.promise;
          }

          const { buildExplicitSessionIdSessionKey } =
            await import("../../agents/command/session.js");
          const { randomIdempotencyKey } = await import("../../gateway/call.js");
          const { provider, model: gatewayModel } =
            remoteModelOverride ?? requireProviderModelOverride(modelRef) ?? {};
          const sessionId = `model-run-${randomUUID()}`;
          const sessionKey = buildExplicitSessionIdSessionKey({ agentId, sessionId });
          const response: {
            status?: string;
            summary?: string;
            result?: EmbeddedAgentRunResult;
          } = await gateway(
            {
              agentId,
              sessionId,
              sessionKey,
              message: prompt,
              attachments:
                imageFiles.length > 0
                  ? imageFiles.map((image) => ({
                      type: "image",
                      fileName: image.fileName,
                      mimeType: image.mimeType,
                      content: image.data,
                    }))
                  : undefined,
              provider,
              model: gatewayModel,
              ...(thinking ? { thinking } : {}),
              modelRun: true,
              promptMode: "none",
              cleanupBundleMcpOnRunEnd: true,
              idempotencyKey: randomIdempotencyKey(),
            },
            Boolean(provider || gatewayModel),
            Boolean(remoteModelOverride && !remoteModelOverride.provider),
          );
          if (response.status && response.status !== "ok" && response.status !== "completed") {
            throw new Error(
              response.result?.meta?.error?.message ||
                response.summary ||
                `Gateway model run ${response.status}.`,
            );
          }
          const agentMeta = response.result?.meta?.agentMeta;
          const pinnedProfile = gatewayModel && splitTrailingAuthProfile(gatewayModel).profile;
          const modelAttempts = agentMeta?.fallbackAttempts ?? [];
          const accountAttempts = response.result?.meta?.executionTrace?.attempts?.slice(
            modelAttempts.length,
          );
          return {
            ok: true,
            capability: "model.run",
            transport: "gateway" as const,
            provider: agentMeta?.provider,
            model: agentMeta?.model,
            requestedAuthProfileIdHash:
              (pinnedProfile ? redactIdentifier(pinnedProfile) : undefined) ??
              agentMeta?.requestedAuthProfileIdHash,
            authProfileIdHash: agentMeta?.authProfileIdHash,
            usage:
              agentMeta?.usage?.costStatus !== undefined || hasObservedModelUsage(agentMeta?.usage)
                ? agentMeta?.usage
                : undefined,
            lastCallUsage: hasObservedModelUsage(agentMeta?.lastCallUsage)
              ? agentMeta.lastCallUsage
              : undefined,
            attempts: [
              ...modelAttempts,
              ...(accountAttempts ?? []).filter((attempt) => attempt.result !== "success"),
            ],
            outputs: (response?.result?.payloads ?? []).map((payload) => ({
              text: payload.text,
              mediaUrl: payload.mediaUrl,
              mediaUrls: payload.mediaUrls,
            })),
            ...inputs,
          } satisfies CapabilityEnvelope;
        };
        if (transport === "gateway") {
          const { callGateway } = await import("../../gateway/call.js");
          return await run((params, modelOverride, bareRemoteAlias) =>
            callGateway({
              ...cliGatewayTraceOptions(),
              method: "agent",
              params,
              expectFinal: true,
              caps: [
                MODEL_RUN_OUTPUT,
                GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
                ...(bareRemoteAlias ? [GATEWAY_CLIENT_CAPS.MODEL_RUN_BARE_ALIAS_ONLY] : []),
              ],
              ...(bareRemoteAlias
                ? { requiredCapabilities: [GATEWAY_CLIENT_CAPS.MODEL_RUN_BARE_ALIAS_ONLY] }
                : {}),
              signal,
              timeoutMs: 120_000,
              clientName: modelOverride
                ? GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT
                : GATEWAY_CLIENT_NAMES.CLI,
              mode: modelOverride ? GATEWAY_CLIENT_MODES.BACKEND : GATEWAY_CLIENT_MODES.CLI,
              ...(modelOverride ? { scopes: [ADMIN_SCOPE] } : {}),
            }),
          );
        }
        const { runWithLocalStateOwner } = await import("../local-state-owner.js");
        return await runWithLocalStateOwner({
          method: "infer model run",
          params: {},
          target: "agent model credentials",
          timeoutMs: 120_000,
          requireLocalBackendSharedAuth: true,
          onlineAlternative: "Omit --local to run it through the Gateway.",
          onForeignOwner: opts.local
            ? "refuse"
            : ({ requestOwner }) =>
                run((params) => requestOwner("agent", params, { expectFinal: true })),
          runLocal: ({ localGatewayAbsent }) => run(undefined, localGatewayAbsent),
        });
      }),
    );

  model
    .command("list")
    .description("List known models")
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, providerSummaryText, async () => {
        const { resolveCapabilityAgentOption } = await import("./shared.js");
        const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
        return loadModelCatalogForInspection(
          await captureRuntimeConfigAsyncReader()(),
          resolveCapabilityAgentOption(command, opts.agent),
        );
      }),
    );

  model
    .command("inspect")
    .description("Inspect one model catalog entry")
    .requiredOption("--model <provider/model>", "Model id")
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, undefined, async () => {
        const { resolveCapabilityAgentOption } = await import("./shared.js");
        const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
        const target = normalizeStringifiedOptionalString(opts.model) ?? "";
        const catalog = await loadModelCatalogForInspection(
          await captureRuntimeConfigAsyncReader()(),
          resolveCapabilityAgentOption(command, opts.agent),
        );
        const entry =
          catalog.find((candidate) => `${candidate.provider}/${candidate.id}` === target) ??
          catalog.find((candidate) => candidate.id === target);
        if (!entry) {
          throw new Error(`Model not found: ${target}`);
        }
        return entry;
      }),
    );

  registerLocalProvidersCommand(
    model,
    "List model providers from the catalog",
    buildModelProviders,
    providerSummaryText,
  );

  const modelAuth = model
    .command("auth")
    .description("Provider auth helpers")
    .option("--agent <id>", "Agent id (default: configured default agent)");

  const resolveModelAuthAgent = async (command: Command, rawAgentId: unknown, surface: string) => {
    const { resolveCapabilityProviderAgentId, resolveCapabilityAgentOption } =
      await import("./shared.js");
    const { captureRuntimeConfigAsyncReader } = await import("../../config/config.js");
    return resolveCapabilityProviderAgentId(
      await captureRuntimeConfigAsyncReader()(),
      resolveCapabilityAgentOption(command, rawAgentId),
      surface,
    );
  };

  modelAuth
    .command("login")
    .description("Run provider auth login")
    .requiredOption("--provider <id>", "Provider id")
    .option("--method <id>", "Provider auth method id")
    .option("--agent <id>", "Agent id (default: configured default agent)")
    .action(async (opts, command) => {
      const { runAuthModelCommand } = await import("../models-cli.js");
      await runAuthModelCommand(
        command,
        (agent) => ({ provider: String(opts.provider), method: opts.method, agent }),
        async () => (await import("../../commands/models/auth.js")).modelsAuthLoginCommand,
      );
    });

  modelAuth
    .command("logout")
    .description("Remove saved auth profiles for one provider")
    .requiredOption("--provider <id>", "Provider id")
    .option(
      "--agent <id>",
      "Agent id (default: agents.defaults.systemAgent.agentId, then the sole agent)",
    )
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, undefined, async () => {
        const { runWithLocalStateOwner } = await import("../local-state-owner.js");
        return await runWithLocalStateOwner({
          method: "models.auth",
          params: {},
          target: "system/agent credentials",
          onForeignOwner: "refuse",
          runLocal: async ({ config }) => {
            const provider = String(opts.provider);
            const [shared, { resolveAgentDir }, authProfiles, { removeModelAuthCredentials }] =
              await Promise.all([
                import("./shared.js"),
                import("../../agents/agent-scope.js"),
                import("../../agents/auth-profiles.js"),
                import("../../commands/models/auth-logout.js"),
              ]);
            const agentDir = resolveAgentDir(
              config,
              shared.resolveCapabilityProviderAgentId(
                config,
                shared.resolveCapabilityAgentOption(command, opts.agent),
                "infer model auth logout",
              ),
            );
            const store =
              await authProfiles.ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
            const removedProfiles = authProfiles.listProfilesForProvider(store, provider);
            const warning = await removeModelAuthCredentials({
              cfg: config,
              agentDir,
              profileIds: removedProfiles,
              provider,
            });
            return { provider, removedProfiles, ...(warning ? { warning } : {}) };
          },
        });
      }),
    );

  modelAuth
    .command("status")
    .description("Show configured auth state")
    .option("--agent <id>", "Agent id (default: configured default agent)")
    .option("--json", "Output JSON", false)
    .action((opts, command) =>
      runCapabilityCommand(opts.json, undefined, async () => {
        const agent = await resolveModelAuthAgent(command, opts.agent, "infer model auth status");
        const captured: string[] = [];
        const { modelsStatusCommand } =
          await import("../../commands/models/list.status-command.js");
        await modelsStatusCommand(
          { json: true, agent },
          {
            log: (...args) => captured.push(args.join(" ")),
            error: defaultRuntime.error,
            exit: (code) => {
              throw new Error(`exit ${code}`);
            },
          },
        );
        const raw = captured.find((line) => line.trim().startsWith("{"));
        return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      }),
    );
}
