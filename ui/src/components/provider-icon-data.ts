import BUNDLED_PROVIDER_NAMES from "../../../src/shared/provider-names.generated.ts";
import { takeGraphemes } from "../lib/graphemes.ts";

const PROVIDER_ICON_NAMES = new Set([
  "abacus",
  "abliteration",
  "alibaba",
  "amp",
  "antigravity",
  "arcee",
  "augment",
  "baseten",
  "bedrock",
  "byteplus",
  "cerebras",
  "chutes",
  "claude",
  "clawrouter",
  "cloudflare",
  "codebuff",
  "codex",
  "cohere",
  "comfy",
  "commandcode",
  "copilot",
  "crof",
  "crossmodel",
  "cursor",
  "deepgram",
  "deepinfra",
  "deepseek",
  "devin",
  "doubao",
  "elevenlabs",
  "factory",
  "fal",
  "featherless",
  "fireworks",
  "gemini",
  "grok",
  "groq",
  "huggingface",
  "jetbrains",
  "kilo",
  "kimi",
  "kiro",
  "litellm",
  "llama",
  "llamacpp",
  "llmman",
  "llmproxy",
  "lmstudio",
  "longcat",
  "manus",
  "meta",
  "microsoft",
  "mimo",
  "minimax",
  "mistral",
  "nodecode",
  "novita",
  "nvidia",
  "ollama",
  "opencode",
  "opencodego",
  "openrouter",
  "particle",
  "perplexity",
  "pi",
  "pixverse",
  "poe",
  "qianfan",
  "qoder",
  "requesty",
  "runway",
  "sakana",
  "stencil",
  "stepfun",
  "synthetic",
  "t3chat",
  "tencent",
  "together",
  "venice",
  "vercel",
  "vertexai",
  "vllm",
  "volcengine",
  "warp",
  "windsurf",
  "zai",
  "zed",
]);

const PROVIDER_ICON_ALIASES: Readonly<Record<string, string>> = {
  anthropic: "claude",
  "amazon-bedrock": "bedrock",
  "aws-bedrock": "bedrock",
  "claude-cli": "claude",
  "cloudflare-ai-gateway": "cloudflare",
  "copilot-proxy": "copilot",
  google: "gemini",
  "google-gemini-cli": "gemini",
  "github-copilot": "copilot",
  kilocode: "kilo",
  "kimi-coding": "kimi",
  "llama-app": "llama",
  "llama-cpp": "llamacpp",
  "microsoft-foundry": "microsoft",
  "minimax-portal": "minimax",
  "ollama-cloud": "ollama",
  openai: "codex",
  moonshot: "kimi",
  "opencode-go": "opencodego",
  "opencode-zen": "opencode",
  qwen: "alibaba",
  "qwen-token-plan": "alibaba",
  "stepfun-plan": "stepfun",
  "tencent-tokenhub": "tencent",
  "tencent-tokenplan": "tencent",
  xai: "grok",
  xiaomi: "mimo",
  "xiaomi-token-plan": "mimo",
  "vercel-ai-gateway": "vercel",
  "vertex-ai": "vertexai",
  vibe: "mistral",
  "z-ai": "zai",
};

const ACP_HARNESS_LABELS: Readonly<Record<string, string>> = {
  "acp-copilot": "GitHub Copilot CLI",
  "acp-kilocode": "Kilo Code (ACP)",
  "acp-opencode": "OpenCode (ACP)",
  "acp-qwen": "Qwen Code (ACP)",
};

const ACP_HARNESS_PROVIDER = /^acp-(.+)$/u;

export function formatRawProviderLabel(provider: string): string {
  return provider
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

export type ProviderPresentation = {
  providerName?: string;
  providerIcon?: { source: "builtin"; name: string } | { source: "asset"; url: string };
};

export function providerDisplayLabel(
  provider: string,
  presentation?: Pick<ProviderPresentation, "providerName">,
): string {
  if (presentation?.providerName) {
    return presentation.providerName;
  }
  const names: Readonly<Record<string, string>> = BUNDLED_PROVIDER_NAMES;
  for (const table of [names, ACP_HARNESS_LABELS]) {
    if (Object.hasOwn(table, provider)) {
      return table[provider]!;
    }
  }
  const acpAgent = ACP_HARNESS_PROVIDER.exec(provider)?.[1];
  if (acpAgent) {
    const name = providerDisplayLabel(acpAgent);
    return `${name === acpAgent ? formatRawProviderLabel(acpAgent) : name} (ACP)`;
  }
  return provider;
}

export function providerIdFromModelRef(modelRef: string): string | null {
  const separator = modelRef.indexOf("/");
  const provider = separator > 0 ? modelRef.slice(0, separator).trim().toLowerCase() : "";
  return provider || null;
}

export function resolveProviderIconName(provider: string): string | null {
  const normalized = provider.trim().toLowerCase();
  const icon = PROVIDER_ICON_ALIASES[normalized] ?? normalized;
  if (PROVIDER_ICON_NAMES.has(icon)) {
    return icon;
  }
  const acpAgent = ACP_HARNESS_PROVIDER.exec(normalized)?.[1];
  return acpAgent ? resolveProviderIconName(acpAgent) : null;
}

// The maker of a model, read from well-known model id prefixes. Only an icon hint for a model whose provider has no
// icon and whose catalog row has no family: it never becomes model metadata. The API type is no evidence (many vendors
// speak Anthropic- or OpenAI-compatible APIs), so unknown ids stay without a maker.
const MODEL_ID_MAKERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude-/u, "anthropic"],
  [/^(?:gpt-|o\d)/u, "openai"],
  [/^gemini-/u, "google"],
  [/^grok-/u, "xai"],
  [/^muse-/u, "meta"],
];

/** The maker whose icon stands in for a model: its catalog family, else a guess from its id. */
export function modelMakerIconHint(
  model: { id?: string; family?: string } | undefined,
): string | undefined {
  if (!model) {
    return undefined;
  }
  if (model.family) {
    return model.family;
  }
  const id = model.id?.trim().toLowerCase() ?? "";
  return MODEL_ID_MAKERS.find(([pattern]) => pattern.test(id))?.[1];
}

export function hasProviderBrandIcon(provider: string): boolean {
  return resolveProviderIconName(provider) !== null;
}

export function providerFallbackLetter(label: string): string {
  return takeGraphemes(label.trim().toUpperCase(), 1) || "?";
}
