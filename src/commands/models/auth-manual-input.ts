import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveExpiresAtMsFromDurationMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import { decodeUtf8Input } from "../../infra/utf8-input.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";

const MODELS_AUTH_STDIN_MAX_BYTES = 1024 * 1024;

export function resolvePasteTokenAgentFlag(rawAgent: string | undefined): string {
  if (rawAgent === undefined) {
    return "";
  }
  const selector = normalizeAgentIdSelectorStrict(rawAgent);
  if (!selector.ok) {
    throw new Error(
      `--agent "${sanitizeTerminalText(rawAgent)}" is not a usable agent id. Run ${formatCliCommand("openclaw agents list")} to pick a configured agent, then retry.`,
    );
  }
  return ` --agent ${selector.value}`;
}

export async function readPipedStdin(
  stream: AsyncIterable<unknown> = process.stdin,
): Promise<string> {
  const bytes = await readByteStreamWithLimit(stream, {
    maxBytes: MODELS_AUTH_STDIN_MAX_BYTES,
    onOverflow: ({ maxBytes }) => new Error(`Piped auth input exceeds ${maxBytes} bytes.`),
  });
  return decodeUtf8Input(bytes, "Piped auth input");
}

export function resolveManualTokenExpiryMs(expiresIn: string | undefined): number | undefined {
  const normalizedExpiresIn = normalizeStringifiedOptionalString(expiresIn);
  if (!normalizedExpiresIn) {
    return undefined;
  }
  const durationMs = parseDurationMs(normalizedExpiresIn, { defaultUnit: "d" });
  const expires = resolveExpiresAtMsFromDurationMs(durationMs);
  if (expires === undefined) {
    throw new Error("Invalid expiry duration: resulting token expiry is outside Date range.");
  }
  return expires;
}

export function normalizeManualAuthProvider(provider: string): string {
  const normalized = normalizeProviderId(provider);
  if (normalized === "openai-codex" || normalized === "codex-cli") {
    throw new Error(`"${normalized}" is a legacy provider ID; use --provider openai.`);
  }
  return normalized === "openai" || normalized === "codex" ? "openai" : normalized;
}

export function looksLikeOpenAIApiKey(value: string): boolean {
  return /^sk-[A-Za-z0-9_-]{8,}$/.test(value.trim());
}

export type TokenPasteSurface = "cli" | "cli-via-gateway" | "gateway-rpc";

export function validateOpenAICodexApiKeyInput(
  value: string,
  agentFlag = "",
  options: { tokenPasteSurface?: TokenPasteSurface } = {},
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return "Required";
  }
  if (looksLikeOpenAIApiKey(trimmed)) {
    return undefined;
  }
  const tokenParts = trimmed
    .replace(/^Bearer\s+/i, "")
    .trim()
    .split(".");
  if (
    (tokenParts.length === 3 && tokenParts.every((part) => /^[A-Za-z0-9_-]{8,}$/.test(part))) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[")
  ) {
    const remedy =
      options.tokenPasteSurface === "gateway-rpc"
        ? "Use an OpenAI API key instead, or connect OpenAI with Codex login or Sign in with ChatGPT in Settings → Models."
        : options.tokenPasteSurface === "cli-via-gateway"
          ? `Stop the Gateway through its service owner first, then run ${formatCliCommand(`openclaw models auth paste-token --provider openai${agentFlag}`)} for token auth material.`
          : `Use ${formatCliCommand(`openclaw models auth paste-token --provider openai${agentFlag}`)} for token auth material.`;
    return `That looks like token or OAuth material, not an OpenAI API key. ${remedy}`;
  }
  return "That does not look like an OpenAI API key.";
}
