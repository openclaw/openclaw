import { createHash, randomUUID } from "node:crypto";
import { embeddedAgentLog, type AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { boundedJsonUtf8Bytes } from "openclaw/plugin-sdk/text-utility-runtime";
import { defineCodexBuildState } from "../build-state.js";
import { readCodexInferenceMetadata, type CodexInferenceMetadata } from "./inference-metadata.js";
import type { CodexInferenceInputInsertion } from "./inference-request-wire.js";
import { CodexInferenceReplayError } from "./inference-transport.js";
import { isJsonObject, type JsonObject } from "./protocol.js";

export { CODEX_INFERENCE_GENERATION_KEY } from "./inference-metadata.js";

const MAX_CONTEXT_BYTES = 256 * 1024;
const MAX_ACTIVE_ROOTS = 64;
const MAX_PREPARED_PREFIXES = 256;
const MAX_RETAINED_REQUEST_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_FIELDS = ["instructions", "tools", "input", "prompt_cache_key"] as const;
const RETAINED_FIELDS = [...SNAPSHOT_FIELDS, "inputTools"] as const;
const JSON_NULL_START = "n".charCodeAt(0);
const JSON_ARRAY_START = "[".charCodeAt(0);
export type CodexInferenceStreamParams = Parameters<
  NonNullable<AgentHarnessV2["runIsolatedCompletionV2"]>
>[0]["streamParams"];
type ContextPlacement = {
  text?: string;
  offset: number;
  index?: number;
  digest: string;
  sent: boolean;
};
type PlacementOwner = { placement?: ContextPlacement };
type PreparedPrefix = PlacementOwner & { text: string };
type CarriedBytes = Partial<Record<(typeof RETAINED_FIELDS)[number], number>>;
type RawSnapshot = Partial<Record<"input" | "tools" | "inputTools", Buffer>>;
type RequestProjection = {
  readField: (key: keyof RawSnapshot) => Buffer | undefined;
  inputCount: number;
  materialize: () => JsonObject;
};
const retained = defineCodexBuildState("openclaw.codexPreparedRequests", () => ({
  requests: new Map<
    PreparedPrefix,
    {
      body: JsonObject;
      bytes: number;
      carriedBytes?: CarriedBytes;
      raw?: RawSnapshot;
      placement?: ContextPlacement;
    }
  >(),
  bytes: 0,
}))();

function forgetRequest(prefix: PreparedPrefix | undefined) {
  if (!prefix) {
    return;
  }
  const request = retained.requests.get(prefix);
  if (request) {
    retained.bytes -= request.bytes;
    retained.requests.delete(prefix);
  }
}

function retainRequest(
  prefix: PreparedPrefix,
  body: JsonObject,
  wireBytes: number,
  projection?: RequestProjection,
  placement?: ContextPlacement,
) {
  const continuation = body.previous_response_id != null;
  const previous = continuation ? retained.requests.get(prefix) : undefined;
  forgetRequest(prefix);
  const prior = previous?.body;
  const inputTools = Array.isArray(prior?.input)
    ? prior.input.find((item) => isJsonObject(item) && item.type === "additional_tools")
    : prior?.inputTools;
  const snapshot: JsonObject = {};
  let raw: RawSnapshot | undefined;
  let carriedBytes: CarriedBytes | undefined;
  let bytes = wireBytes;
  let retainsWire = false;
  let decodedBytes = 0;
  for (const key of RETAINED_FIELDS) {
    if (continuation && key === "input") {
      continue;
    }
    const sent = key === "inputTools" ? undefined : body[key];
    if (key === "input" || key === "tools" || key === "inputTools") {
      const sentRaw = key === "inputTools" && continuation ? undefined : projection?.readField(key);
      if (sentRaw && sentRaw[0] !== JSON_NULL_START) {
        (raw ??= {})[key] = sentRaw;
        retainsWire = true;
        continue;
      }
      const inherited = sent == null ? previous?.raw?.[key] : undefined;
      if (inherited) {
        const priorSize = previous?.carriedBytes?.[key];
        const size = priorSize ?? inherited.length + key.length + 4;
        bytes += size;
        if (bytes > MAX_RETAINED_REQUEST_BYTES) {
          return;
        }
        (raw ??= {})[key] = priorSize === undefined ? Buffer.from(inherited) : inherited;
        (carriedBytes ??= {})[key] = size;
        continue;
      }
    }
    const value = sent ?? (key === "inputTools" ? inputTools : prior?.[key]);
    if (value !== undefined) {
      snapshot[key] = value;
      if (sent == null) {
        const size =
          previous?.carriedBytes?.[key] ??
          boundedJsonUtf8Bytes(value, MAX_RETAINED_REQUEST_BYTES).bytes + key.length + 4;
        (carriedBytes ??= {})[key] = size;
        bytes += size;
      } else if (projection && (key === "instructions" || key === "prompt_cache_key")) {
        decodedBytes +=
          typeof value === "string"
            ? value.length * 2
            : boundedJsonUtf8Bytes(value, MAX_RETAINED_REQUEST_BYTES).bytes;
      }
    }
  }
  if (retainsWire) {
    bytes += decodedBytes;
  }
  if (bytes > MAX_RETAINED_REQUEST_BYTES) {
    return;
  }
  while (retained.bytes + bytes > MAX_RETAINED_REQUEST_BYTES) {
    forgetRequest(retained.requests.keys().next().value);
  }
  retained.requests.set(prefix, { body: snapshot, bytes, carriedBytes, raw, placement });
  retained.bytes += bytes;
}

const contextItem = (text: string): JsonObject => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }],
});

type NativeInput = { raw: Buffer; count: number };

function readNativeInput(body: JsonObject, projection?: RequestProjection): NativeInput {
  const raw = projection
    ? projection.readField("input")
    : body.input !== undefined && Buffer.from(JSON.stringify(body.input));
  const count = projection?.inputCount ?? (Array.isArray(body.input) ? body.input.length : 0);
  return { raw: raw || Buffer.from("[]"), count };
}

const digestInput = (raw: Buffer, offset: number) =>
  createHash("sha256").update(raw.subarray(0, offset)).digest("base64url");

function endPlacement({ raw, count }: NativeInput): ContextPlacement {
  const offset = raw.length - 1;
  return { offset, index: count, digest: digestInput(raw, offset), sent: false };
}

function placeContext(
  owner: PlacementOwner,
  text: string,
  readInput: () => NativeInput,
  continuation: boolean,
): ContextPlacement | undefined {
  const placed = owner.placement;
  if (continuation && placed?.sent) {
    if (placed.text === text) {
      return undefined;
    }
    throw new CodexInferenceReplayError();
  }
  if (!text) {
    owner.placement = undefined;
    return undefined;
  }
  if (continuation) {
    owner.placement = { offset: 0, digest: "", ...placed, text, sent: true };
    return { ...owner.placement, offset: 1, index: 0 };
  }
  const input = readInput();
  if (input.raw[0] !== JSON_ARRAY_START) {
    throw new Error("Codex inference request has invalid input for parent-local context");
  }
  const kept =
    placed &&
    (placed.text ?? text) === text &&
    placed.offset < input.raw.length &&
    digestInput(input.raw, placed.offset) === placed.digest;
  owner.placement = { ...(kept ? placed : endPlacement(input)), text, sent: true };
  return owner.placement;
}

type Registration = PlacementOwner & {
  generation: string;
  text: string;
  forkPrefix?: JsonObject;
  forkIndex?: number;
  denyToolCalls: boolean;
  streamParams?: CodexInferenceStreamParams;
  controller: AbortController;
  assertCurrent: () => void;
  release: () => void;
};

export function createCodexInferenceContext(assertClientCurrent: () => void) {
  const roots = new Map<string, Registration>();
  const prefixes = new Map<string, PreparedPrefix>();
  const waiters = new Set<{ admit: () => void; cancel: (error: unknown) => void }>();
  const drain = () => {
    while (roots.size < MAX_ACTIVE_ROOTS && waiters.size > 0) {
      waiters.values().next().value?.admit();
    }
  };
  let closed = false;
  const assertOpen = () => {
    if (closed) {
      throw new Error("Codex parent-local inference transport is closed");
    }
    assertClientCurrent();
  };
  return {
    async register(params: {
      threadId: string;
      text: string;
      signal: AbortSignal;
      assertCurrent: () => void;
      retainPrefix?: boolean;
      forkPrefix?: JsonObject;
      forkIndex?: number;
      denyToolCalls?: boolean;
      streamParams?: CodexInferenceStreamParams;
    }) {
      assertOpen();
      params.signal.throwIfAborted();
      params.assertCurrent();
      if (Buffer.byteLength(params.text) > MAX_CONTEXT_BYTES) {
        throw new Error("Codex parent-local context exceeds the 256 KiB inference limit");
      }
      const admit = () => {
        assertOpen();
        params.signal.throwIfAborted();
        params.assertCurrent();
        if (
          params.retainPrefix !== false &&
          !prefixes.has(params.threadId) &&
          prefixes.size >= MAX_PREPARED_PREFIXES
        ) {
          throw new Error(
            "Codex prepared inference prefix limit reached; reconnect before retrying",
          );
        }
        const controller = new AbortController();
        const registration: Registration = {
          generation: randomUUID(),
          text: params.text,
          forkPrefix: params.forkPrefix,
          forkIndex: params.forkIndex,
          denyToolCalls: params.denyToolCalls === true,
          streamParams: params.streamParams,
          controller,
          assertCurrent: () => {
            assertOpen();
            controller.signal.throwIfAborted();
            params.signal.throwIfAborted();
            params.assertCurrent();
            if (roots.get(params.threadId) !== registration) {
              throw new Error("Codex parent-local inference generation was replaced");
            }
          },
          release: () => {
            if (roots.get(params.threadId) === registration) {
              roots.delete(params.threadId);
              drain();
            }
            registration.text = "";
            controller.abort();
            params.signal.removeEventListener("abort", registration.release);
          },
        };
        const previous = roots.get(params.threadId);
        roots.set(params.threadId, registration);
        previous?.release();
        if (params.retainPrefix !== false) {
          const prefix = prefixes.get(params.threadId);
          if (prefix) {
            prefix.text = params.text;
          } else {
            prefixes.set(params.threadId, { text: params.text });
          }
        }
        params.signal.addEventListener("abort", registration.release, { once: true });
        return { generation: registration.generation, release: registration.release };
      };
      if (roots.has(params.threadId) || roots.size < MAX_ACTIVE_ROOTS) {
        return admit();
      }
      embeddedAgentLog.debug("codex parent-local inference waiting for an active root", {
        limit: MAX_ACTIVE_ROOTS,
        waiting: waiters.size + 1,
      });
      return new Promise<ReturnType<typeof admit>>((resolve, reject) => {
        const remove = () => {
          waiters.delete(waiter);
          params.signal.removeEventListener("abort", onAbort);
        };
        const waiter = {
          admit: () => {
            remove();
            try {
              resolve(admit());
            } catch (error) {
              reject(toErrorObject(error, "Codex inference root admission failed"));
            }
          },
          cancel: (error: unknown) => {
            remove();
            reject(toErrorObject(error, "Codex inference root admission cancelled"));
          },
        };
        const onAbort = () => waiter.cancel(params.signal.reason);
        waiters.add(waiter);
        params.signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    async fork(params: {
      sourceThreadId: string;
      threadId: string;
      signal: AbortSignal;
      assertCurrent: () => void;
    }) {
      assertOpen();
      const prefix = prefixes.get(params.sourceThreadId);
      if (!prefix) {
        throw new Error("Cache-parity fork has no prepared parent inference context.");
      }
      const request = retained.requests.get(prefix);
      let forkPrefix: JsonObject | undefined;
      if (request) {
        retained.requests.delete(prefix);
        retained.requests.set(prefix, request);
        forkPrefix = { ...request.body };
        for (const [key, bytes] of Object.entries(request.raw ?? {})) {
          if (key !== "inputTools" || !request.raw?.input) {
            forkPrefix[key] = JSON.parse(bytes.toString("utf8"));
          }
        }
      }
      return this.register({
        threadId: params.threadId,
        text: request ? (request.placement?.text ?? "") : prefix.text,
        forkPrefix,
        forkIndex: request?.placement?.index,
        retainPrefix: false,
        denyToolCalls: true,
        signal: params.signal,
        assertCurrent: params.assertCurrent,
      });
    },
    forget(threadId: string) {
      forgetRequest(prefixes.get(threadId));
      prefixes.delete(threadId);
      roots.get(threadId)?.release();
    },
    prepare(
      envelope: JsonObject,
      preparedMetadata?: CodexInferenceMetadata,
      requireAdmission = false,
      projection?: RequestProjection,
    ) {
      assertOpen();
      const metadata = preparedMetadata ?? readCodexInferenceMetadata(envelope);
      const child = Boolean(metadata.parentThreadId || metadata.subagentKind || metadata.subagent);
      const kind = metadata.requestKind;
      const registration = metadata.threadId ? roots.get(metadata.threadId) : undefined;
      const owner = (metadata.threadId && prefixes.get(metadata.threadId)) || registration;
      let continuation = envelope.previous_response_id != null;
      if (!requireAdmission && (child || kind === "compaction" || kind === "memory")) {
        if (continuation && owner?.placement?.sent) {
          throw new CodexInferenceReplayError();
        }
        return { body: envelope, assertCurrent: assertOpen, signal: undefined };
      }
      if (
        child ||
        (kind !== "turn" && kind !== "prewarm" && !(requireAdmission && kind === "compaction"))
      ) {
        throw new Error("Codex inference request has an unsupported native purpose");
      }
      const generation = metadata.generation;
      if (
        !requireAdmission &&
        kind === "prewarm" &&
        envelope.generate === false &&
        generation == null
      ) {
        if (owner) {
          owner.placement = endPlacement(readNativeInput(envelope, projection));
        }
        return { body: envelope, assertCurrent: assertOpen, signal: undefined };
      }
      if (!registration || generation !== registration.generation) {
        throw new Error("Codex inference has no current admitted parent generation");
      }
      registration.assertCurrent();
      const prefix = kind === "turn" ? registration.forkPrefix : undefined;
      const body = (prefix && projection?.materialize()) || envelope;
      let preparedBody = body;
      if (
        kind !== "compaction" &&
        body.instructions !== undefined &&
        typeof body.instructions !== "string"
      ) {
        throw new Error("Codex inference request has invalid top-level instructions");
      }
      if (kind === "turn") {
        const inputTools = Array.isArray(prefix?.input)
          ? prefix.input.find((item) => isJsonObject(item) && item.type === "additional_tools")
          : prefix?.inputTools;
        const input =
          prefix && Array.isArray(body.input)
            ? body.input.map((item) =>
                isJsonObject(inputTools) && isJsonObject(item) && item.type === "additional_tools"
                  ? inputTools
                  : item,
              )
            : undefined;
        if (
          prefix &&
          Array.isArray(prefix.input) &&
          input &&
          prefix.input.length <= input.length &&
          prefix.input.every((item, index) => JSON.stringify(item) === JSON.stringify(input[index]))
        ) {
          preparedBody = { ...body };
          delete preparedBody.previous_response_id;
          continuation = false;
          for (const key of ["instructions", "tools", "input"]) {
            delete preparedBody[key];
          }
          for (const key of SNAPSHOT_FIELDS) {
            const value = prefix[key];
            if (value !== undefined) {
              preparedBody[key] = value;
            }
          }
          preparedBody.input = [...prefix.input, ...input.slice(prefix.input.length)];
        } else if (prefix) {
          preparedBody = {
            ...preparedBody,
            ...(prefix.tools !== undefined ? { tools: prefix.tools } : {}),
            ...(input ? { input } : {}),
          };
          delete preparedBody.instructions;
          if (prefix.instructions !== undefined) {
            preparedBody.instructions = prefix.instructions;
          }
        }
        if (registration.denyToolCalls) {
          preparedBody = { ...preparedBody, tool_choice: "none" };
        }
        const { maxTokens } = registration.streamParams ?? {};
        const { reasoning } = preparedBody;
        const temperature =
          !isJsonObject(reasoning) || reasoning.effort === "none"
            ? registration.streamParams?.temperature
            : undefined;
        if (maxTokens !== undefined || temperature !== undefined) {
          preparedBody = {
            ...preparedBody,
            ...(maxTokens !== undefined ? { max_output_tokens: maxTokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
          };
        }
      }
      const retainedBody = preparedBody;
      let insertion: CodexInferenceInputInsertion | undefined;
      if (kind !== "compaction") {
        const rawProjection = prefix ? undefined : projection;
        const placement = placeContext(
          owner ?? registration,
          registration.text,
          () => readNativeInput(retainedBody, rawProjection),
          continuation,
        );
        if (placement) {
          const item = contextItem(registration.text);
          const { offset, index } = placement;
          if (rawProjection?.readField("input")) {
            const before = index ? "," : "";
            const after = !index && rawProjection.inputCount > 0 ? "," : "";
            insertion = { offset, value: before + JSON.stringify(item) + after };
          } else {
            const input = Array.isArray(retainedBody.input) ? retainedBody.input : [];
            const at = continuation ? 0 : (registration.forkIndex ?? index ?? input.length);
            preparedBody = { ...retainedBody, input: input.toSpliced(at, 0, item) };
          }
        }
      }
      const retainedPrefix =
        kind === "turn" && metadata.threadId ? prefixes.get(metadata.threadId) : undefined;
      return {
        body: preparedBody,
        insertion,
        assertCurrent: registration.assertCurrent,
        signal: registration.controller.signal,
        retain: retainedPrefix
          ? (bytes: number) =>
              retainRequest(
                retainedPrefix,
                retainedBody,
                bytes,
                prefix ? undefined : projection,
                owner?.placement,
              )
          : undefined,
      };
    },
    close() {
      closed = true;
      for (const waiter of waiters) {
        waiter.cancel(new Error("Codex parent-local inference transport is closed"));
      }
      for (const prefix of prefixes.values()) {
        forgetRequest(prefix);
      }
      prefixes.clear();
      for (const registration of roots.values()) {
        registration.release();
      }
    },
  };
}
