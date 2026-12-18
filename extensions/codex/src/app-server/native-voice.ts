import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAppServerClient } from "./client.js";
import { listAllCodexAppServerModels } from "./models.js";
import type { CodexGetAccountResponse, CodexTurnStartParams, CodexUserInput } from "./protocol.js";
import type { CodexAppServerScopedRequest } from "./request.js";

const maxBytes = 3 * 1024 * 1024;
const unavailable = "Codex cannot send this recording. Send text instead.";

export function voiceUnavailable() {
  return new AgentHarnessPreflightError(unavailable, { userMessage: unavailable });
}

export async function nativeVoiceInput(
  params: Pick<
    CodexRunAttemptParams,
    | "sessionKey"
    | "messageChannel"
    | "messageProvider"
    | "trigger"
    | "skipPreparedUserTurnMessage"
    | "senderIsOwner"
  > & {
    userTurnTranscriptRecorder?: {
      message?: unknown;
      getPersistedMessage?: () => unknown;
      isBlocked: () => boolean;
    };
  },
  route: {
    provider: string | null | undefined;
    model: string | null | undefined;
    auth: string | undefined;
    local: boolean;
    supportsAudio: () => Promise<boolean>;
  },
): Promise<CodexUserInput | undefined> {
  const recorder = params.userTurnTranscriptRecorder;
  const message = recorder?.getPersistedMessage?.();
  const mediaOf = (value: unknown) => {
    const media = asOptionalRecord(asOptionalRecord(value)?.["__openclaw"])?.media;
    return Array.isArray(media)
      ? media.map(asOptionalRecord).filter((item) => item?.nativeAudio === true)
      : [];
  };
  const recordings = mediaOf(message);
  if (!recordings.length && !mediaOf(recorder?.message).length) {
    return;
  }
  const fact = recordings[0];
  const match =
    typeof fact?.url === "string" &&
    /^media:\/\/inbound\/((?:[\w.-]+---)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.wav)$/i.exec(
      fact.url,
    );
  if (
    (params.messageChannel ?? params.messageProvider) !== "webchat" ||
    params.trigger !== "user" ||
    params.skipPreparedUserTurnMessage ||
    recorder?.isBlocked() ||
    params.senderIsOwner !== true ||
    isIncognitoSessionKey(params.sessionKey) ||
    !route.local ||
    asOptionalRecord(asOptionalRecord(message)?.provenance)?.kind !== "external_user" ||
    recordings.length !== 1 ||
    !match ||
    !match[1] ||
    typeof fact?.sizeBytes !== "number" ||
    !Number.isSafeInteger(fact.sizeBytes) ||
    fact.sizeBytes <= 0 ||
    fact.sizeBytes > maxBytes ||
    fact?.path !== undefined ||
    fact?.source === "quote" ||
    fact.contentType !== "audio/wav" ||
    route.provider !== "openai" ||
    !route.model ||
    (route.auth !== "chatgptAuthTokens" && route.auth !== "host-oauth")
  ) {
    throw voiceUnavailable();
  }
  try {
    if (!(await route.supportsAudio())) {
      throw voiceUnavailable();
    }
    const { readMediaBuffer } = await import("openclaw/plugin-sdk/media-store");
    const { buffer } = await readMediaBuffer(match[1], "inbound", maxBytes);
    if (buffer.length !== fact?.sizeBytes) {
      throw voiceUnavailable();
    }
    if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WAVE") {
      throw voiceUnavailable();
    }
    return { type: "audio", url: "data:audio/wav;base64," + buffer.toString("base64") };
  } catch {
    throw voiceUnavailable();
  }
}

export function withNativeVoice(
  turn: CodexTurnStartParams,
  voice: CodexUserInput | undefined,
): CodexTurnStartParams {
  return voice ? { ...turn, input: [...turn.input, voice] } : turn;
}

export async function supportsNativeVoice(
  client: Pick<CodexAppServerClient, "request">,
  model: string | null | undefined,
  assertCurrent: () => void,
) {
  assertCurrent();
  const account = await client.request<CodexGetAccountResponse>(
    "account/read",
    { refreshToken: false },
    { assertCurrent, timeoutMs: 5000 },
  );
  if (account.account?.type !== "chatgpt") {
    return false;
  }
  const listed = await listAllCodexAppServerModels({
    request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
      client.request<T>(method, requestParams, { assertCurrent, timeoutMs: 5000 }),
    includeHidden: true,
  });
  assertCurrent();
  return listed.models.some(
    (entry) => entry.model === model && entry.inputModalities.includes("audio"),
  );
}
