import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Model } from "openclaw/plugin-sdk/llm";
import type {
  AnyAgentTool,
  OpenClawConfig,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord, truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import {
  FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS,
  FOUNDRY_LOCAL_PROVIDER_ID,
  parseFoundryModelRef,
} from "./defaults.js";

export const FOUNDRY_LOCAL_TOOL_NAME = "foundry_local_complete";
const MAX_PROMPT_CHARS = 32_000;
const MAX_SYSTEM_CHARS = 8_000;
const MAX_RESULT_CHARS = 16_000;
const DEFAULT_MAX_TOKENS = 512;
/** End-to-end ceiling for one call: preflight, queue, model load, and generation. */
export const FOUNDRY_LOCAL_TOOL_TIMEOUT_MS = 180_000;

type UtilityModel = string | { primary?: string } | undefined;

/** Mirrors core utility precedence: an agent's own field wins, an empty string disables. */
function configuredUtilityRef(
  cfg: OpenClawConfig,
  agentId: string | undefined,
): string | undefined {
  const primary = (value: UtilityModel) => (typeof value === "string" ? value : value?.primary);
  const agent = agentId ? cfg.agents?.entries?.[agentId]?.utilityModel : undefined;
  return (primary(agent) ?? primary(cfg.agents?.defaults?.utilityModel))?.trim() || undefined;
}

function readArgs(args: unknown) {
  if (!isRecord(args) || typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error("foundry_local_complete requires a non-empty prompt.");
  }
  if (args.prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`foundry_local_complete prompt exceeds ${MAX_PROMPT_CHARS} characters.`);
  }
  if (
    args.system !== undefined &&
    (typeof args.system !== "string" || args.system.length > MAX_SYSTEM_CHARS)
  ) {
    throw new Error(
      `foundry_local_complete system must be a string of at most ${MAX_SYSTEM_CHARS} characters.`,
    );
  }
  if (args.model !== undefined && typeof args.model !== "string") {
    throw new Error("foundry_local_complete model must be a foundry-local/<id> string.");
  }
  const maxTokens = args.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (
    typeof maxTokens !== "number" ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS
  ) {
    throw new Error(
      `foundry_local_complete maxTokens must be an integer from 1 to ${FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS}.`,
    );
  }
  return { prompt: args.prompt, system: args.system, model: args.model, maxTokens };
}

/**
 * One bounded text turn on an on-device Foundry Local model. The model sees no tools, so any
 * tool syntax it writes stays inert text. Failures surface as errors; nothing falls back to the
 * primary or a cloud model.
 */
export function createFoundryLocalTool(params: {
  ctx: OpenClawPluginToolContext;
  fallbackConfig: OpenClawConfig;
  stream: StreamFn;
}): AnyAgentTool | null {
  const getConfig = () =>
    params.ctx.getRuntimeConfig?.() ??
    params.ctx.runtimeConfig ??
    params.ctx.config ??
    params.fallbackConfig;
  if (process.platform !== "win32" || !getConfig().models?.providers?.[FOUNDRY_LOCAL_PROVIDER_ID]) {
    return null;
  }
  return {
    name: FOUNDRY_LOCAL_TOOL_NAME,
    label: "Foundry Local",
    description:
      "Run one short text-only prompt on the on-device Foundry Local model (defaults to your Foundry Local Utility model). It cannot call tools or browse. No cloud fallback.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_CHARS },
        system: { type: "string", maxLength: MAX_SYSTEM_CHARS },
        model: {
          type: "string",
          description: "foundry-local/<id>. Defaults to the configured Utility model.",
        },
        maxTokens: {
          type: "integer",
          minimum: 1,
          maximum: FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS,
          default: DEFAULT_MAX_TOKENS,
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    async execute(_toolCallId, rawArgs, signal) {
      signal?.throwIfAborted();
      const args = readArgs(rawArgs);
      const cfg = getConfig();
      const ref = args.model ?? configuredUtilityRef(cfg, params.ctx.agentId);
      const id = parseFoundryModelRef(ref);
      if (!id) {
        throw new Error(
          ref
            ? `foundry_local_complete only runs foundry-local/<id> models, not ${ref}. Pass model or select a Foundry Local Utility model.`
            : "No Foundry Local model selected. Pass model or run openclaw onboard and choose Foundry Local as the Utility model.",
        );
      }
      const provider = cfg.models?.providers?.[FOUNDRY_LOCAL_PROVIDER_ID];
      const entry = provider?.models.find((candidate) => candidate.id === id);
      if (!provider || !entry) {
        throw new Error(
          `${FOUNDRY_LOCAL_PROVIDER_ID}/${id} is not configured. Run Foundry Local setup again to add it.`,
        );
      }
      const model = {
        ...entry,
        api: provider.api ?? "openai-completions",
        provider: FOUNDRY_LOCAL_PROVIDER_ID,
        baseUrl: provider.baseUrl,
      } as Model;
      // The deadline aborts queued work at once; native load and generation drain in the worker.
      const deadline = AbortSignal.timeout(FOUNDRY_LOCAL_TOOL_TIMEOUT_MS);
      const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const failure = (detail: string, cause?: unknown) =>
        new Error(
          deadline.aborted && !signal?.aborted
            ? `Foundry Local ${id} timed out after ${FOUNDRY_LOCAL_TOOL_TIMEOUT_MS / 1000} s. Nothing was retried or sent to another model.`
            : `Foundry Local ${id} failed: ${detail}`,
          { cause },
        );
      const message = await (async () => {
        const stream = await params.stream(
          model,
          {
            systemPrompt: args.system,
            messages: [{ role: "user", content: args.prompt, timestamp: Date.now() }],
          },
          { maxTokens: args.maxTokens, signal: callSignal },
        );
        return await stream.result();
      })().catch((error: unknown) => {
        throw failure(error instanceof Error ? error.message : String(error), error);
      });
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw failure(message.errorMessage ?? message.stopReason);
      }
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      const truncated = text.length > MAX_RESULT_CHARS;
      const body = truncated ? truncateUtf16Safe(text, MAX_RESULT_CHARS) : text;
      const notes = [
        message.stopReason === "length" ? "[stopped at maxTokens]" : "",
        truncated ? `[truncated to ${MAX_RESULT_CHARS} characters]` : "",
      ].filter(Boolean);
      return textResult([body, ...notes].join("\n"), {
        model: `${FOUNDRY_LOCAL_PROVIDER_ID}/${id}`,
        stopReason: message.stopReason,
        truncated,
      });
    },
  };
}
