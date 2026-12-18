import type { Model, StreamFn } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

function inputAudio(data: string) {
  return { type: "input_audio", input_audio: { format: "wav", data } };
}

function wavInput(
  collection: string,
  textType: string | undefined,
  audioPart: (data: string) => unknown,
  options: {
    acceptsTransport?: (transport: unknown) => boolean;
  } = {},
) {
  const key = textType ? "content" : "parts";
  return {
    ...options,
    encode(body: Uint8Array, data: string, transcript: string) {
      const payload: unknown = JSON.parse(new TextDecoder().decode(body));
      const rows = isRecord(payload) && payload[collection];
      const row: unknown = Array.isArray(rows) && rows.at(-1);
      if (!isRecord(row) || row.role !== "user") {
        return undefined;
      }
      const content = row[key];
      const parts =
        typeof content === "string" && textType ? [{ type: textType, text: content }] : content;
      if (
        !Array.isArray(parts) ||
        !parts.some(
          (part) =>
            isRecord(part) && typeof part.text === "string" && part.text.includes(transcript),
        ) ||
        !parts.every(
          (part) =>
            isRecord(part) &&
            typeof part.text === "string" &&
            (!textType || part.type === textType),
        )
      ) {
        return undefined;
      }
      row[key] = [...parts, audioPart(data)];
      return new TextEncoder().encode(JSON.stringify(payload));
    },
  };
}

const audioInputs = {
  "openai-responses": wavInput("input", "input_text", inputAudio, {
    acceptsTransport: (transport) => transport === undefined || transport === "sse",
  }),
  "openai-completions": wavInput("messages", "text", inputAudio),
  "google-generative-ai": wavInput("contents", undefined, (data) => ({
    inlineData: { mimeType: "audio/wav", data },
  })),
};

export type AudioInputApi = keyof typeof audioInputs;

export function resolveAudioInputCapability(api: AudioInputApi | undefined, model: Model) {
  return api && api === model.api && Object.hasOwn(audioInputs, api) ? audioInputs[api] : undefined;
}

type AudioInputRoute = {
  api: AudioInputApi | ((model: Model, hasTools?: boolean) => AudioInputApi);
  maxRequestBytes?: number;
};
const audioStreamsKey = Symbol.for("openclaw.ai.audioInputStreams");
const store: typeof globalThis & { [audioStreamsKey]?: WeakMap<object, AudioInputRoute> } =
  globalThis;

export function registerAudioInputStream(
  stream: StreamFn,
  api: AudioInputRoute["api"],
  maxRequestBytes?: number,
): StreamFn {
  (store[audioStreamsKey] ??= new WeakMap()).set(stream, { api, maxRequestBytes });
  return stream;
}

export function audioInputRequestLimit(stream: object | undefined) {
  return stream && store[audioStreamsKey]?.get(stream)?.maxRequestBytes;
}

export function resolveAudioInputApi(
  stream: object | undefined,
  model: Model,
  hasTools?: boolean,
): AudioInputApi | undefined {
  const api = stream && store[audioStreamsKey]?.get(stream)?.api;
  return typeof api === "function" ? api(model, hasTools) : api;
}

export function inheritAudioInputStream<T extends StreamFn>(
  wrapper: T,
  source: object | undefined,
): T {
  const streams = store[audioStreamsKey];
  const route = source && streams?.get(source);
  if (streams && route && !streams.has(wrapper)) {
    streams.set(wrapper, route);
  }
  return wrapper;
}

const REQUEST_BODY = Symbol.for("openclaw.ai.modelRequestBody");
const payloadObservers = new WeakMap<object, { wrapped?: object; isObserver?: () => boolean }>();

export function markModelPayloadObserver<T extends object>(
  observer: T,
  wrapped?: object,
  isObserver?: () => boolean,
): T {
  payloadObservers.set(observer, { wrapped, isObserver });
  return observer;
}

export function hasMutableModelPayloadHook(hook: object | undefined): boolean {
  if (hook === undefined) {
    return false;
  }
  const observer = payloadObservers.get(hook);
  return (
    !observer || observer.isObserver?.() === false || hasMutableModelPayloadHook(observer.wrapped)
  );
}

export type EncodedModelRequestBody = {
  body: Uint8Array<ArrayBuffer>;
  stream: boolean;
  // Values from these exact bytes, when the encoder already decoded them.
  serializedFields?: Readonly<Record<string, unknown>>;
};

class ModelRequestJson {
  readonly json: string;

  constructor(json: string) {
    this.json = json;
  }

  *members(): Generator<[string, ModelRequestJson]> {
    const object = this.json[0] === "{";
    if (!object && this.json[0] !== "[") {
      return;
    }
    let index = 1;
    let item = 0;
    const skipWhitespace = () => {
      while (index < this.json.length && " \t\r\n".includes(this.json.charAt(index))) {
        index++;
      }
    };
    while (index < this.json.length - 1) {
      skipWhitespace();
      if (index >= this.json.length - 1) {
        break;
      }
      let key = String(item++);
      if (object) {
        const end = this.valueEnd(index);
        const encodedKey = this.json.slice(index + 1, end - 1);
        key = encodedKey.includes("\\")
          ? (JSON.parse(this.json.slice(index, end)) as string) // SAFETY: This is a JSON.stringify object key.
          : encodedKey;
        index = end;
        skipWhitespace();
        index++;
      }
      skipWhitespace();
      const end = this.valueEnd(index);
      yield [key, new ModelRequestJson(this.json.slice(index, end))];
      index = end;
      skipWhitespace();
      index++;
    }
  }

  private valueEnd(start: number): number {
    let depth = 0;
    for (let index = start; index < this.json.length; index++) {
      const char = this.json[index];
      if (char === '"') {
        let escaped: boolean;
        do {
          index = this.json.indexOf('"', index + 1);
          if (index < 0) {
            throw new SyntaxError("Unterminated JSON string in model request body");
          }
          let slash = index - 1;
          while (this.json[slash] === "\\") {
            slash--;
          }
          escaped = (index - slash) % 2 === 0;
        } while (escaped);
        if (depth === 0) {
          return index + 1;
        }
      } else if (char === "{" || char === "[") {
        depth++;
      } else if (char === "}" || char === "]") {
        if (depth === 0) {
          return index;
        }
        depth--;
        if (depth === 0) {
          return index + 1;
        }
      } else if (depth === 0 && (char === "," || char === ":")) {
        return index;
      }
    }
    return this.json.length;
  }
}

export function readSerializedModelRequestProperty(json: string, property: string): unknown {
  let encoded: ModelRequestJson | undefined;
  for (const [key, value] of new ModelRequestJson(json.trim()).members()) {
    if (key === property) {
      encoded = value;
    }
  }
  return encoded === undefined ? undefined : JSON.parse(encoded.json);
}

type FinalizeModelRequestPayload = (payload: unknown) => unknown;

type ModelRequestBodyState = {
  enabled?: boolean;
  hasFinalPolicy?: boolean;
  requireHttp?: boolean;
  reportsBytes?: boolean;
  encode?: (
    payload: unknown,
    finalizePayload?: FinalizeModelRequestPayload,
  ) => Promise<EncodedModelRequestBody>;
  // A transport can change a request field on retry without rebuilding the payload.
  onReplayOverride?: (fields: Readonly<Record<string, unknown>>) => void;
  onBytes?: (bytes: number) => void;
};

export function modelRequestBodyState(
  options: object,
  inheritFrom?: object,
): ModelRequestBodyState {
  const value =
    Reflect.get(options, REQUEST_BODY) ?? (inheritFrom && Reflect.get(inheritFrom, REQUEST_BODY));
  // SAFETY: Only this module writes the private symbol, always with ModelRequestBodyState.
  const state = (value as ModelRequestBodyState | undefined) ?? {};
  Reflect.set(options, REQUEST_BODY, state);
  return state;
}

export function withModelRequestBodyBytes(
  options: object | undefined,
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  const state = modelRequestBodyState(options ?? {});
  state.reportsBytes = true;
  return (input, init) => {
    if (typeof init?.body === "string") {
      state.onBytes?.(Buffer.byteLength(init.body, "utf8"));
    } else if (init?.body instanceof Blob) {
      state.onBytes?.(init.body.size);
    } else if (init?.body instanceof Uint8Array) {
      state.onBytes?.(init.body.byteLength);
    }
    return fetch(input, init);
  };
}

export function serializeModelRequestBody(
  payload: unknown,
  onSerializedPayload?: (payload: unknown) => void,
): EncodedModelRequestBody & { json: ModelRequestJson | undefined } {
  const json = JSON.stringify(payload);
  const request = json === undefined ? undefined : new ModelRequestJson(json);
  let stream = false;
  if (request?.json[0] === "{") {
    for (const [key, value] of request.members()) {
      if (key === "stream") {
        stream = value.json === "true";
        break;
      }
    }
  }
  if (onSerializedPayload) {
    onSerializedPayload(json === undefined ? undefined : JSON.parse(json));
  }
  return {
    body: new TextEncoder().encode(json),
    stream,
    json: request,
  };
}

const encodedBodyStreams = new WeakMap<object, boolean>();

export function markEncodedModelRequestBody(body: Blob | Uint8Array, stream: boolean): void {
  encodedBodyStreams.set(body, stream);
}

export function encodedModelRequestBodyStream(body: unknown): boolean | undefined {
  return typeof body === "object" && body !== null ? encodedBodyStreams.get(body) : undefined;
}

export function prepareFinalModelRequestJson(
  options: object | undefined,
  finalizePayload?: FinalizeModelRequestPayload,
) {
  if (!finalizePayload && (!options || !modelRequestBodyState(options).hasFinalPolicy)) {
    return undefined;
  }
  const encode = prepareModelRequestBody(options, finalizePayload);
  return async (wireJson: string): Promise<Uint8Array<ArrayBuffer>> =>
    (await encode(JSON.parse(wireJson))).body;
}

export function prepareModelRequestBody(
  options: object | undefined,
  finalizePayload?: FinalizeModelRequestPayload,
  selectedProperty?: string,
) {
  const state = options ? modelRequestBodyState(options) : {};
  state.enabled = true;
  return async (payload: unknown) => {
    let calls = 0;
    let active = true;
    let failed = false;
    let failure: unknown;
    const finalize = finalizePayload
      ? (value: unknown) => {
          if (!active || ++calls !== 1) {
            throw new Error("Model request finalizer must run exactly once before encoding");
          }
          try {
            return finalizePayload(value);
          } catch (error) {
            failed = true;
            failure = error;
            throw error;
          }
        }
      : undefined;
    let encoded: EncodedModelRequestBody;
    let serializedValue: unknown;
    try {
      let serializedBody: string | Uint8Array;
      if (state.encode) {
        encoded = await state.encode(payload, finalize);
        serializedBody = encoded.body;
      } else {
        const serialized = serializeModelRequestBody(finalize ? finalize(payload) : payload);
        encoded = serialized;
        serializedBody = serialized.json?.json ?? "";
      }
      if (failed) {
        throw failure;
      }
      if (finalize && calls !== 1) {
        throw new Error("Model request encoder did not apply its finalizer");
      }
      if (selectedProperty) {
        serializedValue =
          encoded.serializedFields && Object.hasOwn(encoded.serializedFields, selectedProperty)
            ? encoded.serializedFields[selectedProperty]
            : readSerializedModelRequestProperty(
                typeof serializedBody === "string"
                  ? serializedBody
                  : new TextDecoder().decode(serializedBody),
                selectedProperty,
              );
      }
    } finally {
      active = false;
    }
    const body = encoded.body;
    state.onBytes?.(body.byteLength);
    markEncodedModelRequestBody(body, encoded.stream);
    return {
      body,
      headers: { "content-type": "application/json" },
      ...(selectedProperty ? { serializedValue } : {}),
    };
  };
}
