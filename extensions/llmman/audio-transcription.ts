import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { resolveFfmpegBin } from "openclaw/plugin-sdk/media-ffmpeg";
import type {
  AudioTranscriptionConfigContext,
  AudioTranscriptionRequest,
  MediaUnderstandingProvider,
} from "openclaw/plugin-sdk/media-understanding";
import { runCommandBuffered } from "openclaw/plugin-sdk/process-runtime";
import {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
  isProviderAuthError,
  requireApiKey,
  resolveApiKeyForProvider,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  buildAudioTranscriptionFormData,
  formatProviderHttpErrorMessage,
  postTranscriptionRequest,
  ProviderHttpError,
  providerOperationRetryConfig,
  readProviderJsonObjectResponse,
  readProviderResponseErrorText,
  requireTranscriptionText,
  resolveProviderHttpRequestConfig,
  truncateErrorDetail,
} from "openclaw/plugin-sdk/provider-http";
import { parseRetryAfterHeaderSeconds } from "openclaw/plugin-sdk/retry-runtime";
import {
  isBlockedHostnameOrIp,
  isLoopbackHost,
  SsrFBlockedError,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir, tempWorkspace } from "openclaw/plugin-sdk/temp-path";

const PROVIDER_ID = "llmman";

export const LLMMAN_DEFAULT_BASE_URL = "http://127.0.0.1:17434/v1";

const LOCAL_PLACEHOLDER_KEY = "llmman-local";

const SPEECH_SAMPLE_RATE_HZ = 16_000;
const MAX_UPLOAD_BYTES = 112 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 45_000;

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function isLocalPlaceholderKey(apiKey: string): boolean {
  return apiKey.trim().toLowerCase() === LOCAL_PLACEHOLDER_KEY;
}

function isRefusedByNetworkPolicy(baseUrl: string, allowPrivateNetwork: boolean): boolean {
  if (allowPrivateNetwork) {
    return false;
  }
  try {
    return isBlockedHostnameOrIp(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function resolveAllowPrivateNetwork(request: { allowPrivateNetwork?: boolean } | undefined) {
  return request?.allowPrivateNetwork ?? true;
}

export function isSpeechReadyWav(buffer: Buffer): boolean {
  if (
    buffer.length < 44 ||
    buffer.toString("latin1", 0, 4) !== "RIFF" ||
    buffer.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  let offset = 12;
  let formatOk = false;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("latin1", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt " && size >= 16 && offset + 24 <= buffer.length) {
      formatOk =
        buffer.readUInt16LE(offset + 8) === 1 &&
        buffer.readUInt16LE(offset + 10) === 1 &&
        buffer.readUInt32LE(offset + 12) === SPEECH_SAMPLE_RATE_HZ &&
        buffer.readUInt16LE(offset + 22) === 16;
    } else if (id === "data") {
      return formatOk;
    }
    offset += 8 + size + (size % 2);
  }
  return false;
}

async function convertToSpeechWav(
  req: Pick<AudioTranscriptionRequest, "buffer" | "signal" | "timeoutMs">,
): Promise<Buffer> {
  await using workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "llmman-stt-",
  });
  const outputPath = workspace.path("speech.wav");
  let result: Awaited<ReturnType<typeof runCommandBuffered>>;
  try {
    result = await runCommandBuffered(
      [
        resolveFfmpegBin(),
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "cache,pipe",
        "-read_ahead_limit",
        "-1",
        "-i",
        "cache:pipe:0",
        "-vn",
        "-sn",
        "-dn",
        "-c:a",
        "pcm_s16le",
        "-ar",
        String(SPEECH_SAMPLE_RATE_HZ),
        "-ac",
        "1",
        "-fs",
        String(MAX_UPLOAD_BYTES),
        "-f",
        "wav",
        outputPath,
      ],
      {
        input: req.buffer,
        maxOutputBytes: 64 * 1024,
        signal: req.signal,
        terminateOnOutputError: true,
        timeoutMs: Math.min(req.timeoutMs, FFMPEG_TIMEOUT_MS),
      },
    );
  } catch (error) {
    throw new Error(
      `llmman speech to text converts audio to 16 kHz WAV with ffmpeg: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (result.termination !== "exit" || result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim();
    throw new Error(
      `llmman speech to text could not convert the audio to 16 kHz WAV: ffmpeg ${result.termination}${detail ? `: ${detail}` : ""}`,
      { cause: result.error },
    );
  }
  const wav = await workspace.read("speech.wav");
  if (wav.length >= MAX_UPLOAD_BYTES) {
    throw new Error("llmman speech to text accepts at most about 58 minutes of audio");
  }
  return wav;
}

const MISSING_MODEL_MESSAGE =
  "llmman speech to text needs a model: set the model on the tools.media.models entry (or pass --model llmman/<model>) to a speech model pulled with `llmman pull`";

const SAFE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{2,40}$/;
const RESOLVED_BLOCK_PREFIX = "Blocked: resolves to private";

type LlmmanRequest = { model: string; baseUrl: string; apiKey?: string };

function describeDestination(address: string): string {
  const [, scheme = "", host = "", port] = SPEECH_ORIGIN.exec(address) ?? [];
  return (scheme && checkedOrigin(scheme, host, port)) || "the configured address";
}

const SAFE_PATH_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._~-]+$/;
const ERROR_BODY_MAX_BYTES = 16 * 1024;
const ERROR_DETAIL_MAX_CHARS = 500;
const SAFE_ERROR_LABEL = /^[A-Za-z0-9_.:-]{1,64}$/;

const PATH_RULE = "its path may only hold letters, digits, '.', '_', '~' and '-'";
const HOST_RULE = "its host or port is not written in a plain form";
const HOST_PATTERN = "(?:[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*|\\[[0-9A-Fa-f:]+\\])";
const PORT_PATTERN = "[1-9][0-9]{0,4}";
const SPEECH_ORIGIN = new RegExp(
  `^(https?)://(${HOST_PATTERN})(?::(${PORT_PATTERN}))?(?=[/?#]|$)`,
  "i",
);
const SPEECH_ADDRESS = new RegExp(
  `^(https?)://(${HOST_PATTERN})(?::(${PORT_PATTERN}))?((?:/[A-Za-z0-9._~-]+)*)/?$`,
  "i",
);
const DEFAULT_PORTS: Record<string, string> = { http: "80", https: "443" };

function isEdgeCharacter(char: string | undefined): boolean {
  if (char === undefined) {
    return false;
  }
  const code = char.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || /\s/.test(char);
}

function explainRefusedAddress(raw: string): string {
  if (isEdgeCharacter(raw[0]) || isEdgeCharacter(raw.at(-1))) {
    return "it has spaces or control characters around it";
  }
  if (!/^https?:/i.test(raw)) {
    return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
      ? "it is not an http or https address"
      : "it is not a URL";
  }
  const authored = /^https?:\/\/([^/?#]*)([^?#]*)/i.exec(raw);
  if (!authored) {
    return "it is not written as http(s)://host[:port][/path]";
  }
  const [, authority = "", path = ""] = authored;
  if (!authority) {
    return "it has no host";
  }
  if (authority.includes("@")) {
    return "it contains a user name or password";
  }
  if (/[?#]/.test(raw)) {
    return "it contains a query or fragment";
  }
  if (!new RegExp(`^${HOST_PATTERN}(?::${PORT_PATTERN})?$`).test(authority)) {
    return HOST_RULE;
  }
  return path ? PATH_RULE : HOST_RULE;
}

function checkedOrigin(scheme: string, host: string, port: string | undefined): string | undefined {
  const lowerScheme = scheme.toLowerCase();
  let url: URL;
  try {
    url = new URL(`${lowerScheme}://${host}${port === undefined ? "" : `:${port}`}`);
  } catch {
    return undefined;
  }
  const expectedPort = port === undefined || port === DEFAULT_PORTS[lowerScheme] ? "" : port;
  return url.hostname === host.toLowerCase() && url.port === expectedPort ? url.origin : undefined;
}

function parseSpeechEndpoint(
  raw: string,
): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  const match = SPEECH_ADDRESS.exec(raw);
  if (!match) {
    return { ok: false, reason: explainRefusedAddress(raw) };
  }
  const [, scheme = "", host = "", port, path = ""] = match;
  if (
    path
      .split("/")
      .slice(1)
      .some((segment) => !SAFE_PATH_SEGMENT.test(segment))
  ) {
    return { ok: false, reason: PATH_RULE };
  }
  const origin = checkedOrigin(scheme, host, port);
  if (!origin) {
    return { ok: false, reason: HOST_RULE };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: HOST_RULE };
  }
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) {
    return { ok: false, reason: HOST_RULE };
  }
  if (url.pathname.replace(/\/$/, "") !== path) {
    return { ok: false, reason: PATH_RULE };
  }
  return { ok: true, baseUrl: `${origin}${path}` };
}

function readLlmmanErrorDetail(
  body: string,
  request: LlmmanRequest,
): { detail?: string; code?: string } {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return {};
  }
  const error = asOptionalRecord(payload)?.error;
  const record = asOptionalRecord(error);
  const text = typeof error === "string" ? error : record?.message;
  const segments = new URL(request.baseUrl).pathname.split("/").filter(Boolean);
  const echoesPath = (value: string) => {
    const lower = value.toLowerCase();
    return segments.some((segment) => lower.includes(segment.toLowerCase()));
  };
  const detail =
    typeof text === "string"
      ? // oxlint-disable-next-line no-control-regex -- A daemon message must not carry terminal control codes.
        text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
      : "";
  const code = typeof record?.code === "string" ? record.code : "";
  return {
    ...(detail && !echoesPath(detail)
      ? { detail: truncateErrorDetail(detail, ERROR_DETAIL_MAX_CHARS) }
      : {}),
    ...(SAFE_ERROR_LABEL.test(code) && !echoesPath(code) ? { code } : {}),
  };
}

async function createLlmmanHttpError(
  response: Response,
  request: LlmmanRequest,
  headers: Headers,
  signal: AbortSignal | undefined,
): Promise<ProviderHttpError> {
  const body = await readProviderResponseErrorText(
    response,
    ERROR_BODY_MAX_BYTES,
    headers,
    signal,
  ).catch(() => {
    signal?.throwIfAborted();
    return "";
  });
  const { detail, code } = readLlmmanErrorDetail(body, request);
  const retryAfterSeconds = parseRetryAfterHeaderSeconds(response.headers.get("retry-after"));
  return new ProviderHttpError(
    formatProviderHttpErrorMessage({
      label: "Audio transcription failed",
      status: response.status,
      statusPrefix: "HTTP ",
      detail:
        detail ??
        `${describeDestination(request.baseUrl)} sent no llmman error message; check that baseUrl reaches \`llmman serve\``,
    }),
    {
      status: response.status,
      code,
      retryAfterMs:
        retryAfterSeconds === undefined ? undefined : Math.ceil(retryAfterSeconds * 1000),
    },
  );
}

async function resolveLlmmanRequest(
  context: AudioTranscriptionConfigContext & { signal?: AbortSignal },
): Promise<{ ok: true; value: LlmmanRequest } | { ok: false; error: Error }> {
  const model = context.model?.trim();
  if (!model) {
    return { ok: false, error: new Error(MISSING_MODEL_MESSAGE) };
  }
  const configuredBaseUrl = context.baseUrl?.trim() ? context.baseUrl : LLMMAN_DEFAULT_BASE_URL;
  const endpoint = parseSpeechEndpoint(configuredBaseUrl);
  if (!endpoint.ok) {
    return {
      ok: false,
      error: new Error(
        `llmman speech to text cannot use the baseUrl for ${describeDestination(configuredBaseUrl)}: ${endpoint.reason}. Use http(s)://host[:port][/path] in models.providers.llmman.baseUrl (or the baseUrl of the tools.media entry) and set the key with models.providers.llmman.apiKey`,
      ),
    };
  }
  const baseUrl = endpoint.baseUrl;
  let apiKey: string | undefined;
  try {
    const auth = await resolveApiKeyForProvider({
      provider: PROVIDER_ID,
      cfg: context.cfg,
      agentDir: context.agentDir,
      workspaceDir: context.workspaceDir,
      profileId: context.profile,
      preferredProfile: context.preferredProfile,
      lockedProfile: Boolean(context.profile),
      capability: "audio-transcription",
      signal: context.signal,
    });
    apiKey = requireApiKey(auth, PROVIDER_ID);
  } catch (error) {
    if (
      !isProviderAuthError(error, "missing-provider-auth") &&
      !isProviderAuthError(error, "missing-api-key")
    ) {
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
  const loopback = isLoopbackBaseUrl(baseUrl);
  if (apiKey && !loopback && isLocalPlaceholderKey(apiKey)) {
    apiKey = undefined;
  }
  if (!apiKey && !loopback) {
    return {
      ok: false,
      error: new Error(
        `llmman speech to text will not send audio to ${describeDestination(baseUrl)} without an API key: set models.providers.llmman.apiKey (or LLMMAN_API_KEY) to a key from the daemon's LLMMAN_API_KEYS, or use a loopback baseUrl`,
      ),
    };
  }
  const allowPrivateNetwork = resolveAllowPrivateNetwork(context.request);
  if (isRefusedByNetworkPolicy(baseUrl, allowPrivateNetwork)) {
    return {
      ok: false,
      error: new Error(
        `Blocked hostname or private/internal/special-use IP address: ${describeDestination(baseUrl)} (request.allowPrivateNetwork is false; set it to true to use a local or LAN llmman daemon)`,
      ),
    };
  }
  if (!allowPrivateNetwork && context.request?.proxy) {
    return {
      ok: false,
      error: new Error(
        "llmman speech to text cannot use request.proxy while request.allowPrivateNetwork is false, because the upload must connect directly to the address it checked. Remove request.proxy or set request.allowPrivateNetwork to true",
      ),
    };
  }
  return { ok: true, value: { model, baseUrl, apiKey } };
}

async function uploadToLlmman(
  context: Parameters<NonNullable<MediaUnderstandingProvider["transcribeAudioWithContext"]>>[0],
  request: LlmmanRequest,
  wav: Buffer,
  apiKey: string | undefined,
) {
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: request.baseUrl,
      defaultBaseUrl: LLMMAN_DEFAULT_BASE_URL,
      headers: context.headers,
      request: {
        ...context.request,
        allowPrivateNetwork: resolveAllowPrivateNetwork(context.request),
      },
      defaultHeaders: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined,
      api: "openai-audio-transcriptions",
      capability: "audio",
      transport: "media-understanding",
    });
  const form = buildAudioTranscriptionFormData({
    buffer: wav,
    fileName: "speech.wav",
    mime: "audio/wav",
    fields: {
      model: request.model,
      language: context.language,
      prompt: context.prompt,
      response_format: "json",
    },
  });
  try {
    const { response, release } = await postTranscriptionRequest({
      url: `${baseUrl}/audio/transcriptions`,
      headers,
      body: form,
      timeoutMs: context.timeoutMs,
      ...(context.signal ? { signal: context.signal } : {}),
      fetchFn: allowPrivateNetwork ? (context.fetchFn ?? fetch) : fetch,
      ...(allowPrivateNetwork ? { pinDns: false } : { mode: "strict" as const }),
      allowPrivateNetwork,
      dispatcherPolicy,
    });
    try {
      if (!response.ok) {
        throw await createLlmmanHttpError(response, request, headers, context.signal);
      }
      const payload = await readProviderJsonObjectResponse(response, "Audio transcription failed", {
        requestHeaders: headers,
      });
      const text = requireTranscriptionText(
        payload.text,
        "Audio transcription response missing text",
      );
      return { text, model: request.model };
    } finally {
      await release();
    }
  } catch (error) {
    if (error instanceof TypeError) {
      const code = extractErrorCode(error.cause) ?? extractErrorCode(error);
      // oxlint-disable-next-line preserve-caught-error -- The transport error text can repeat the configured URL with its credentials.
      throw new Error(
        `llmman is not reachable at ${describeDestination(request.baseUrl)}${code && SAFE_ERROR_CODE.test(code) ? ` (${code})` : ""}: start it with \`llmman serve\` or fix models.providers.llmman.baseUrl`,
      );
    }
    if (error instanceof SsrFBlockedError && error.message.startsWith(RESOLVED_BLOCK_PREFIX)) {
      throw new Error(
        `Blocked: ${describeDestination(request.baseUrl)} resolves to a private/internal/special-use IP address (request.allowPrivateNetwork is false; set it to true to use a local or LAN llmman daemon)`,
        { cause: error },
      );
    }
    throw error;
  }
}

const transcribeAudioWithContext: NonNullable<
  MediaUnderstandingProvider["transcribeAudioWithContext"]
> = async (context) => {
  const resolved = await resolveLlmmanRequest(context);
  if (!resolved.ok) {
    return resolved;
  }
  const request = resolved.value;
  const wav = isSpeechReadyWav(context.buffer) ? context.buffer : await convertToSpeechWav(context);
  const value = request.apiKey
    ? await executeWithApiKeyRotation({
        provider: PROVIDER_ID,
        apiKeys: context.profile
          ? [request.apiKey]
          : collectProviderApiKeysForExecution({
              provider: PROVIDER_ID,
              primaryApiKey: request.apiKey,
            }).filter((key) => isLoopbackBaseUrl(request.baseUrl) || !isLocalPlaceholderKey(key)),
        transientRetry: providerOperationRetryConfig("read"),
        execute: (apiKey) => uploadToLlmman(context, request, wav, apiKey),
      })
    : await uploadToLlmman(context, request, wav, undefined);
  return { ok: true, value };
};

export const llmmanMediaUnderstandingProvider: MediaUnderstandingProvider = {
  id: PROVIDER_ID,
  capabilities: ["audio"],
  inheritConfiguredImageCapability: true,
  sharedEntryCapabilities: ["image"],
  explicitSelectionOnly: ["audio"],
  isAudioConfigured: async (context) => (await resolveLlmmanRequest(context)).ok,
  transcribeAudioWithContext,
};
