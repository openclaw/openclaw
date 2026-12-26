import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveExpiresAtMsFromDurationMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../../cli/command-format.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import { decodeUtf8Input } from "../../infra/utf8-input.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";

const MODELS_AUTH_STDIN_MAX_BYTES = 1024 * 1024;
const EXPORT_LINE =
  /^[^!-~\u00a1-\u00ff]*export\s+[A-Za-z_]\w*(?:=(?:"([^"\\$`]*)"|'([^']*)'|([\w@%+=:,./-]*))(?:[ \t\r\n;&|]|\s*$)|\s*=)/;
const KEY_PLACEHOLDER = /[<>]|\.\.\.|^(?:your|example)[-_]/i;

export async function readPipedStdin(
  stream: AsyncIterable<unknown> = process.stdin,
): Promise<string> {
  const bytes = await readByteStreamWithLimit(stream, {
    maxBytes: MODELS_AUTH_STDIN_MAX_BYTES,
    onOverflow: ({ maxBytes }) => new Error(`Piped auth input exceeds ${maxBytes} bytes.`),
  });
  return decodeUtf8Input(bytes, "Piped auth input");
}

export function normalizePastedApiKey(pasted: string): string | undefined {
  const exported = EXPORT_LINE.exec(pasted);
  if (!exported) {
    return normalizeSecretInput(pasted);
  }
  const key = normalizeSecretInput(exported.slice(1).find(Boolean)?.replace("\u2026", "..."));
  return key && !KEY_PLACEHOLDER.test(key) ? key : undefined;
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

export function validateOpenAICodexApiKeyInput(value: string): string | undefined {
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
    return `That looks like token or OAuth material, not an OpenAI API key. Use ${formatCliCommand("openclaw models auth paste-token --provider openai")} for token auth material.`;
  }
  return "That does not look like an OpenAI API key.";
}
