// Trajectory runtime records bounded session events into SQLite-backed storage.
import { hash } from "node:crypto";
import type { DiagnosticProjectionPolicy } from "@openclaw/ai/diagnostics";
import { projectPreparedDiagnosticValue } from "@openclaw/ai/internal/shared";
import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { parseByteSize } from "../cli/parse-bytes.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { memoizeFrozenPlainDataProjection } from "../shared/immutable-data.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { safeJsonStringify } from "../utils/safe-json.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import {
  TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES,
  TRAJECTORY_RUNTIME_DATA_STRING_MAX_CHARS,
  TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
} from "./paths.js";
import { fragmentTrajectorySnapshot } from "./runtime-snapshot.js";
import { createSqliteTrajectoryRuntimeSink } from "./runtime-store-writer.js";
import type { TrajectoryEvent, TrajectoryToolDefinition } from "./types.js";

type TrajectoryRuntimeInit = {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  maxRuntimeFileBytes?: number;
  runId?: string;
  sessionId: string;
  sessionKey?: string;
  sessionFile?: string;
  sessionTarget?: SessionTranscriptRuntimeTarget;
  assertCommitAllowed?: () => void;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
};

let warnedSharedArchiveStore = false;

const TRAJECTORY_RUNTIME_DATA_ARRAY_MAX_ITEMS = 64;
const TRAJECTORY_RUNTIME_DATA_OBJECT_MAX_KEYS = 64;
const TRAJECTORY_RUNTIME_DATA_MAX_DEPTH = 6;
const TRAJECTORY_RUNTIME_FINAL_PROMPT_MAX_BYTES = 4 * 1024;
const TRAJECTORY_TOOL_CACHE_MAX_CHARS = 16_384;
const TRAJECTORY_TOOL_CACHE_MAX_ENTRIES = 256;
const toolParameterProjections = new Map<string, string>();
const TRAJECTORY_PAYLOAD_PROJECTION = {
  // Every JSON object needs at least two bytes. Avoid a second, smaller budget
  // corrupting payloads that fit the event limit, including explicit bound markers.
  maxNodes: TRAJECTORY_RUNTIME_EVENT_MAX_BYTES / 2,
  maxKeys: TRAJECTORY_RUNTIME_DATA_OBJECT_MAX_KEYS + 2,
  redactCredentials: false,
  propertyScope: "enumerable",
  projectBinary: (binary) => ({
    redacted: "<redacted>",
    bytes: binary.byteLength,
    sha256: sha256Hex(binary),
  }),
  projectMedia: (key, media) => ({
    [key]: "<redacted>",
    ...(media.source === undefined ? {} : { bytes: media.bytes, sha256: sha256Hex(media.source) }),
  }),
} satisfies DiagnosticProjectionPolicy;

// Oversized events first shed repeated conversation state while keeping the
// rest of their schema-v1 payload. The compact fallback then preserves keys
// that remain useful even when every nonessential field must be dropped.
// sanitizeTrajectoryPayload bounds prompt strings before this limiter runs.
const TRAJECTORY_RUNTIME_OVERSIZE_DROP_FIRST_DATA_KEYS = [
  "messagesSnapshot",
  "messages",
  "systemPrompt",
] as const;
const OVERSIZE_PRESERVED_DATA_KEYS = [
  "threadId",
  "turnId",
  "itemId",
  "toolCallId",
  "name",
  "status",
  "success",
  "isError",
  "timedOut",
  "yieldDetected",
  "aborted",
  "promptError",
  "stopReason",
  "usage",
  "promptCache",
  "prompt",
] as const;

// Prepared fields have no JSON hooks and remain unchanged during reduction.
// Reuse their encodings instead of constructing discarded full-event strings.
function prepareTrajectoryEventJson(event: TrajectoryEvent) {
  const prefix = `${JSON.stringify({ ...event, data: undefined }).slice(0, -1)},"data":{`;
  const prefixBytes = Buffer.byteLength(prefix) + 2;
  const encodeField = (key: string, value: unknown) => {
    const json = JSON.stringify(value);
    const keyJson = JSON.stringify(key);
    return {
      value,
      json,
      keyJson,
      bytes: json === undefined ? 0 : Buffer.byteLength(keyJson) + 1 + Buffer.byteLength(json),
    };
  };
  const fields = new Map(
    Object.entries(event.data!).map(([key, value]) => [key, encodeField(key, value)]),
  );
  let bytes = prefixBytes;
  let count = 0;
  for (const field of fields.values()) {
    if (field.json !== undefined) {
      bytes += field.bytes + (count++ ? 1 : 0);
    }
  }
  return {
    bytes,
    stringify: (next: TrajectoryEvent): string | undefined => {
      const parts: string[] = [];
      let size = prefixBytes;
      for (const [key, value] of Object.entries(next.data!)) {
        const prepared = fields.get(key);
        const field = prepared && prepared.value === value ? prepared : encodeField(key, value);
        if (field.json !== undefined) {
          size += field.bytes + (parts.length ? 1 : 0);
          if (parts.length) {
            parts.push(",");
          }
          parts.push(field.keyJson, ":", field.json);
        }
      }
      return size <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES
        ? `${prefix}${parts.join("")}}}`
        : undefined;
    },
  };
}

function serializeBoundedTrajectoryEvent(
  event: TrajectoryEvent,
  stringify: (event: TrajectoryEvent) => string | null | undefined,
  maxCaptureBytes: number | undefined,
  measuredBytes?: number,
): Array<{ event: TrajectoryEvent; line: string }> | undefined {
  const line = measuredBytes === undefined ? stringify(event) : undefined;
  if (measuredBytes === undefined && !line) {
    return undefined;
  }
  const bytes = measuredBytes ?? Buffer.byteLength(line!, "utf8");
  if (bytes <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES) {
    const serialized = line ?? stringify(event);
    return serialized ? [{ event, line: serialized }] : undefined;
  }

  const fragments =
    maxCaptureBytes === undefined
      ? undefined
      : fragmentTrajectorySnapshot(event, bytes, maxCaptureBytes);
  if (fragments) {
    return fragments;
  }

  const originalData = event.data ?? {};
  const originalDataKeys = Object.keys(originalData);
  const preservedDataKeys = new Set<string>();
  const baseData = {
    truncated: true,
    originalBytes: bytes,
    limitBytes: TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
    reason: "trajectory-event-size-limit",
  };
  const reducedData = { ...originalData };
  const reducedDroppedFields: string[] = [];
  for (const key of TRAJECTORY_RUNTIME_OVERSIZE_DROP_FIRST_DATA_KEYS) {
    if (!Object.hasOwn(reducedData, key)) {
      continue;
    }
    delete reducedData[key];
    reducedDroppedFields.push(key);
    const reduced = stringify({
      ...event,
      data: {
        ...reducedData,
        ...baseData,
        droppedFields: reducedDroppedFields,
      },
    });
    if (reduced && Buffer.byteLength(reduced, "utf8") <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES) {
      return [{ event, line: reduced }];
    }
  }

  const buildTruncatedEventLine = (includeDroppedFields: boolean): string | undefined => {
    const data: Record<string, unknown> = { ...baseData };
    for (const key of OVERSIZE_PRESERVED_DATA_KEYS) {
      if (preservedDataKeys.has(key)) {
        data[key] = originalData[key];
      }
    }
    if (includeDroppedFields) {
      const droppedFields = originalDataKeys.filter((key) => !preservedDataKeys.has(key));
      if (droppedFields.length > 0) {
        data.droppedFields = droppedFields;
      }
    }
    const truncated = stringify({ ...event, data });
    if (truncated && Buffer.byteLength(truncated, "utf8") <= TRAJECTORY_RUNTIME_EVENT_MAX_BYTES) {
      return truncated;
    }
    return undefined;
  };

  let best = buildTruncatedEventLine(true) ?? buildTruncatedEventLine(false);
  if (!best) {
    return undefined;
  }

  for (const key of OVERSIZE_PRESERVED_DATA_KEYS) {
    if (!Object.hasOwn(originalData, key)) {
      continue;
    }
    preservedDataKeys.add(key);
    const next = buildTruncatedEventLine(true) ?? buildTruncatedEventLine(false);
    if (next) {
      best = next;
      continue;
    }
    preservedDataKeys.delete(key);
  }
  return best ? [{ event, line: best }] : undefined;
}

function truncatedTrajectoryValue(reason: string, details: Record<string, unknown> = {}): unknown {
  return Object.assign({ truncated: true, reason }, details);
}

function limitTrajectoryPayloadValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  serialization?: { needsSafeJson?: boolean; jsonCacheable?: boolean; stringChars?: number },
): unknown {
  if (typeof value === "string") {
    if (value.length > TRAJECTORY_RUNTIME_DATA_STRING_MAX_CHARS) {
      return truncatedTrajectoryValue("trajectory-field-size-limit", {
        originalChars: value.length,
        limitChars: TRAJECTORY_RUNTIME_DATA_STRING_MAX_CHARS,
      });
    }
    if (serialization?.stringChars !== undefined) {
      serialization.stringChars += value.length;
    }
    return value;
  }
  if (typeof value !== "object" || value === null) {
    if (serialization && (typeof value === "bigint" || typeof value === "function")) {
      serialization.needsSafeJson = true;
    }
    if (
      serialization?.jsonCacheable &&
      value !== null &&
      typeof value !== "boolean" &&
      (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    ) {
      serialization.jsonCacheable = false;
    }
    return value;
  }
  if (seen.has(value)) {
    return truncatedTrajectoryValue("trajectory-circular-reference");
  }
  if (depth >= TRAJECTORY_RUNTIME_DATA_MAX_DEPTH) {
    return truncatedTrajectoryValue("trajectory-depth-limit", {
      limitDepth: TRAJECTORY_RUNTIME_DATA_MAX_DEPTH,
    });
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const limited: unknown[] = [];
    const count = Math.min(value.length, TRAJECTORY_RUNTIME_DATA_ARRAY_MAX_ITEMS);
    for (let index = 0; index < count; index += 1) {
      limited.push(limitTrajectoryPayloadValue(value[index], depth + 1, seen, serialization));
    }
    if (value.length > TRAJECTORY_RUNTIME_DATA_ARRAY_MAX_ITEMS) {
      const originalLength = value.length;
      // A proxy's length enters the marker without passing through leaf classification.
      if (
        serialization?.jsonCacheable &&
        (!Number.isFinite(originalLength) || Object.is(originalLength, -0))
      ) {
        serialization.jsonCacheable = false;
      }
      limited.push(
        truncatedTrajectoryValue("trajectory-array-size-limit", {
          originalLength,
          limitItems: TRAJECTORY_RUNTIME_DATA_ARRAY_MAX_ITEMS,
        }),
      );
    }
    seen.delete(value);
    return limited;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const limited: Record<string, unknown> = {};
  const count = Math.min(keys.length, TRAJECTORY_RUNTIME_DATA_OBJECT_MAX_KEYS);
  for (let index = 0; index < count; index++) {
    const key = keys[index]!;
    // Replay is transcript-owned and omitted from capture; never copy its contents.
    if (key === "providerReplay") {
      continue;
    }
    limited[key] = limitTrajectoryPayloadValue(record[key], depth + 1, seen, serialization);
    if (serialization?.jsonCacheable && key === "__proto__") {
      serialization.jsonCacheable = false;
    }
  }
  if (keys.length > TRAJECTORY_RUNTIME_DATA_OBJECT_MAX_KEYS) {
    limited["_truncated"] = truncatedTrajectoryValue("trajectory-object-size-limit", {
      originalKeys: keys.length,
      limitKeys: TRAJECTORY_RUNTIME_DATA_OBJECT_MAX_KEYS,
    });
  }
  seen.delete(value);
  return limited;
}

function sanitizeTrajectoryPayload(
  data: Record<string, unknown>,
  serialization: { needsSafeJson: boolean },
): Record<string, unknown> {
  const finalPromptText = data.finalPromptText;
  let boundedData = data;
  if (
    typeof finalPromptText === "string" &&
    Buffer.byteLength(finalPromptText, "utf8") > TRAJECTORY_RUNTIME_FINAL_PROMPT_MAX_BYTES
  ) {
    boundedData = { ...data };
    boundedData.finalPromptText = truncateUtf8Prefix(
      finalPromptText,
      TRAJECTORY_RUNTIME_FINAL_PROMPT_MAX_BYTES,
    );
    boundedData.finalPromptTextOriginalLength = finalPromptText.length;
  }
  return projectPreparedDiagnosticValue(
    limitTrajectoryPayloadValue(boundedData, 0, new WeakSet(), serialization),
    TRAJECTORY_PAYLOAD_PROJECTION,
  ) as Record<string, unknown>;
}

function projectTrajectoryToolParameters(parameters: unknown): unknown {
  const published = getPublishedRuntimeToolInputSchema(parameters);
  // Publication owns immutable JSON; mutable or opaque inputs still need current bounds.
  // The bounds pass creates plain data and records leaves that cannot round-trip through JSON.
  const serialization = { jsonCacheable: true };
  const bounded = published
    ? undefined
    : limitTrajectoryPayloadValue(parameters, 0, new WeakSet(), serialization);
  if (!published && !serialization.jsonCacheable) {
    return projectPreparedDiagnosticValue(bounded, TRAJECTORY_PAYLOAD_PROJECTION);
  }
  const content = published?.json ?? JSON.stringify(bounded);
  const project = () =>
    projectPreparedDiagnosticValue(
      published ? limitTrajectoryPayloadValue(parameters) : bounded,
      TRAJECTORY_PAYLOAD_PROJECTION,
    );
  if (!published && content.length > TRAJECTORY_TOOL_CACHE_MAX_CHARS) {
    return project();
  }
  // Raw and already-bounded JSON can differ at truncation boundaries.
  const key = published ? `published:${published.fingerprint}` : hash("sha256", content);
  const cached = toolParameterProjections.get(key);
  if (cached !== undefined) {
    return JSON.parse(cached);
  }
  const projected = project();
  const serialized = JSON.stringify(projected);
  if (serialized.length <= TRAJECTORY_TOOL_CACHE_MAX_CHARS) {
    if (toolParameterProjections.size >= TRAJECTORY_TOOL_CACHE_MAX_ENTRIES) {
      toolParameterProjections.delete(toolParameterProjections.keys().next().value!);
    }
    toolParameterProjections.set(key, serialized);
  }
  return projected;
}

const projectTrajectoryToolObjectParameters = memoizeFrozenPlainDataProjection(
  projectTrajectoryToolParameters,
);

export function toTrajectoryToolDefinitions(
  tools: ReadonlyArray<{ name?: string; description?: string; parameters?: unknown }>,
): TrajectoryToolDefinition[] {
  return tools
    .flatMap((tool) => {
      const name = tool.name?.trim();
      if (!name) {
        return [];
      }
      const { description, parameters } = tool;
      return [
        {
          name,
          description,
          parameters:
            parameters !== null && typeof parameters === "object"
              ? projectTrajectoryToolObjectParameters(parameters)
              : projectTrajectoryToolParameters(parameters),
        },
      ];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export async function createTrajectoryRuntimeRecorder(input: TrajectoryRuntimeInit) {
  const params = {
    ...input,
    env: { ...(input.env ?? process.env) },
    sessionTarget: input.sessionTarget && { ...input.sessionTarget },
  };
  const env = params.env;
  // Trajectory capture is now default-on. The env var remains as an explicit
  // override so operators can still disable recording with OPENCLAW_TRAJECTORY=0.
  const enabled = parseBooleanValue(env.OPENCLAW_TRAJECTORY) ?? true;
  if (!enabled) {
    return null;
  }

  const maxRuntimeFileBytes = Math.max(
    1,
    Math.floor(params.maxRuntimeFileBytes ?? TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES),
  );
  const sessionConfig = (params.cfg ?? getRuntimeConfigSnapshot())?.session;
  const maintenance = sessionConfig?.maintenance;
  const trajectoryMaxBytes = maintenance?.trajectoryMaxBytes;
  let trajectoryArchiveGuard = maintenance?.trajectoryArchiveGuard;
  if (
    trajectoryArchiveGuard &&
    sessionConfig?.store &&
    !sessionConfig.store.includes("{agentId}")
  ) {
    const storePath = resolveSessionStorePathCore(sessionConfig.store, { env });
    if (resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).shared) {
      trajectoryArchiveGuard = false;
      if (!warnedSharedArchiveStore) {
        warnedSharedArchiveStore = true;
        createSubsystemLogger("trajectory").warn(
          "Trajectory archive guard requires per-agent SQLite stores. The shared store keeps ordinary trajectory retention.",
        );
      }
    }
  }
  const sink = await createSqliteTrajectoryRuntimeSink({
    env,
    maxRuntimeFileBytes,
    trajectoryArchiveGuard,
    maxGlobalRuntimeBytes:
      trajectoryMaxBytes === undefined ? undefined : parseByteSize(String(trajectoryMaxBytes)),
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sessionTarget: params.sessionTarget,
    assertCommitAllowed: params.assertCommitAllowed,
  });
  params.assertCommitAllowed?.();
  if (!sink) {
    return null;
  }
  let seq = 0;

  return {
    enabled: true as const,
    recordEvent: (type: string, data?: Record<string, unknown>) => {
      const nextSeq = seq + 1;
      const serialization = { needsSafeJson: false, stringChars: 0 };
      const event: TrajectoryEvent = {
        traceSchema: "openclaw-trajectory",
        schemaVersion: 1,
        traceId: params.sessionId,
        source: "runtime",
        type,
        ts: new Date().toISOString(),
        seq: nextSeq,
        sourceSeq: nextSeq,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        runId: params.runId,
        workspaceDir: params.workspaceDir,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.modelApi,
        data: data ? sanitizeTrajectoryPayload(data, serialization) : undefined,
      };
      // Limiting already creates plain records. Only bigint/function leaves need
      // the replacer; functions include toJSON hooks that can return arbitrary values.
      const prepared =
        !serialization.needsSafeJson &&
        serialization.stringChars > TRAJECTORY_RUNTIME_EVENT_MAX_BYTES &&
        TRAJECTORY_RUNTIME_OVERSIZE_DROP_FIRST_DATA_KEYS.some((key) =>
          Object.hasOwn(event.data!, key),
        )
          ? prepareTrajectoryEventJson(event)
          : undefined;
      const boundedLine = serializeBoundedTrajectoryEvent(
        event,
        prepared?.stringify ?? (serialization.needsSafeJson ? safeJsonStringify : JSON.stringify),
        serialization.needsSafeJson ? undefined : maxRuntimeFileBytes,
        prepared?.bytes,
      );
      if (!boundedLine) {
        return;
      }
      seq = boundedLine.at(-1)!.event.seq;
      for (const record of boundedLine) {
        sink.write(record.event, record.line);
      }
    },
    flush: sink.flush,
    describeFlushState: sink.describeFlushState,
  };
}
