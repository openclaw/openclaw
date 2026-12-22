import {
  isRealtimeVoiceAgentConsultToolPolicy,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES,
  type RealtimeVoiceAgentConsultToolPolicy,
} from "openclaw/plugin-sdk/realtime-voice";
import { isSecretRef, type SecretInput } from "openclaw/plugin-sdk/secret-input-runtime";
import {
  asBoolean,
  asRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";

type ProducedFaceTimeConfig = ReturnType<typeof resolveFaceTimeConfig>;
type OptionalRealtimeFields = "provider" | "model" | "voice" | "instructions";
export type FaceTimeVideoConfig = ProducedFaceTimeConfig["video"];
export type FaceTimeConfig = Omit<ProducedFaceTimeConfig, "realtime"> & {
  realtime: Omit<ProducedFaceTimeConfig["realtime"], OptionalRealtimeFields> &
    Partial<Pick<ProducedFaceTimeConfig["realtime"], OptionalRealtimeFields>>;
};

const DEFAULT_INSTRUCTIONS = [
  "You are the realtime voice surface for the configured OpenClaw agent during a private 1:1 FaceTime call.",
  "Keep replies concise, natural, and useful for a hands-free voice conversation.",
].join(" ");

function resolveInteger(
  value: unknown,
  fallback: number,
  bounds: { min: number; max: number },
  path: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    throw new Error(`${path} must be an integer from ${bounds.min} through ${bounds.max}`);
  }
  return value;
}

function resolveObsUrl(value: unknown): string {
  let parsed: URL;
  try {
    parsed = new URL(normalizeOptionalString(value) ?? "ws://127.0.0.1:4455");
  } catch {
    throw new Error("video.obs.url must be a valid WebSocket URL");
  }
  if (parsed.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    throw new Error("video.obs.url must use ws:// on loopback");
  }
  return parsed.toString();
}

function resolveObsPassword(value: unknown): SecretInput | undefined {
  if (value === undefined) {
    return undefined;
  }
  const literal = normalizeOptionalString(value);
  if (literal) {
    return literal;
  }
  if (isSecretRef(value)) {
    return value;
  }
  throw new Error("video.obs.password must be a string or SecretRef");
}

function resolveVideoConfig(value: unknown) {
  const raw = asRecord(value);
  const obs = asRecord(raw.obs);
  return {
    enabled: asBoolean(raw.enabled) ?? false,
    provider: normalizeOptionalString(raw.provider) ?? "lobster",
    width: resolveInteger(raw.width, 1_280, { min: 320, max: 3_840 }, "video.width"),
    height: resolveInteger(raw.height, 720, { min: 240, max: 2_160 }, "video.height"),
    frameRate: resolveInteger(raw.frameRate, 30, { min: 1, max: 60 }, "video.frameRate"),
    obs: {
      url: resolveObsUrl(obs.url),
      password: resolveObsPassword(obs.password),
      sceneName: normalizeOptionalString(obs.sceneName) ?? "OpenClaw FaceTime Video",
      sourceName: normalizeOptionalString(obs.sourceName) ?? "OpenClaw Live Visual",
      autoStartVirtualCamera: asBoolean(obs.autoStartVirtualCamera) ?? true,
    },
  };
}

function resolveRealtimeVoiceAgentConsultToolPolicy(
  value: unknown,
): RealtimeVoiceAgentConsultToolPolicy {
  if (value === undefined) {
    return "owner";
  }
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!isRealtimeVoiceAgentConsultToolPolicy(normalized)) {
    throw new Error(
      `realtime.toolPolicy must be one of ${REALTIME_VOICE_AGENT_CONSULT_TOOL_POLICIES.join(", ")}`,
    );
  }
  return normalized;
}

function resolveProviders(value: unknown): Record<string, Record<string, unknown>> {
  const raw = asRecord(value);
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [key, providerConfig] of Object.entries(raw)) {
    const id = normalizeOptionalString(key);
    if (id) {
      providers[id] = asRecord(providerConfig);
    }
  }
  return providers;
}

export function resolveFaceTimeConfig(input: unknown) {
  const raw = asRecord(input);
  const realtime = asRecord(raw.realtime);
  if (typeof realtime.instructions === "string" && realtime.instructions.length > 4000) {
    throw new Error("realtime.instructions must not exceed 4000 characters");
  }
  return {
    enabled: asBoolean(raw.enabled) ?? true,
    allowedCallers: normalizeTrimmedStringList(raw.allowedCallers),
    video: resolveVideoConfig(raw.video),
    realtime: {
      provider: normalizeOptionalString(realtime.provider),
      model: normalizeOptionalString(realtime.model),
      voice: normalizeOptionalString(realtime.voice),
      sessionKey: normalizeOptionalString(realtime.sessionKey) ?? "main",
      toolPolicy: resolveRealtimeVoiceAgentConsultToolPolicy(realtime.toolPolicy),
      instructions: normalizeOptionalString(realtime.instructions) ?? DEFAULT_INSTRUCTIONS,
      providers: resolveProviders(realtime.providers),
    },
  };
}

export function validateFaceTimeConfig(config: FaceTimeConfig): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!config.allowedCallers.length) {
    errors.push("allowedCallers must contain at least one FaceTime handle");
  }
  if (process.platform !== "darwin") {
    errors.push("facetime requires macOS");
  }
  return { valid: errors.length === 0, errors };
}
