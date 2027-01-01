import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { ProviderErrorProjection } from "../utils/provider-error.js";
import {
  isNonValidationStatus,
  linkProviderFailure,
  recordSelectedMessagesRequest,
} from "../utils/provider-failure.js";

const REQUEST_BODY = Symbol("modelRequestBody");
const payloadObservers = new WeakMap<object, { wrapped?: object; isObserver?: () => boolean }>();

const messagesRetryGuard = Symbol.for("openclaw.ai.messagesRetryGuard");
type MessagesRetryGuard = (dispatchKey: string, effort: unknown) => Error | undefined;

export function setModelRequestMessagesRetryGuard(
  options: object,
  check: MessagesRetryGuard | undefined,
): void {
  if (check) {
    Object.defineProperty(options, messagesRetryGuard, {
      value: check,
      enumerable: true,
      configurable: true,
    });
  } else {
    Reflect.deleteProperty(options, messagesRetryGuard);
  }
}

function readModelRequestMessagesRetryGuard(
  options: object | undefined,
): MessagesRetryGuard | undefined {
  const check: unknown =
    options && Object.getOwnPropertyDescriptor(options, messagesRetryGuard)?.value;
  // SAFETY: setModelRequestMessagesRetryGuard installs the checks for this invocation.
  return typeof check === "function" ? (check as MessagesRetryGuard) : undefined;
}

export function inheritModelRequestMessagesRetryGuard(
  options: object,
  source: object | undefined,
): void {
  const check = readModelRequestMessagesRetryGuard(source);
  if (check) {
    setModelRequestMessagesRetryGuard(options, check);
  }
}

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

export function preservesCanonicalMessagesPayload(hook: object | undefined): boolean {
  if (hook === undefined) {
    return true;
  }
  const observer = payloadObservers.get(hook);
  return observer?.isObserver?.() === true && preservesCanonicalMessagesPayload(observer.wrapped);
}

export type EncodedModelRequestBody = {
  body: Uint8Array<ArrayBuffer>;
  digest?: string;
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
  reportsBytes?: boolean;
  encode?: (
    payload: unknown,
    finalizePayload?: FinalizeModelRequestPayload,
  ) => Promise<EncodedModelRequestBody>;
  // A transport can change a request field on retry without rebuilding the payload.
  onReplayOverride?: (fields: Readonly<Record<string, unknown>>) => void;
  onBytes?: (bytes: number) => void;
  onRequestDigest?: (digest?: string) => void;
};

// When two attempts encode the same rejected request, the transport must
// surface the same bounded diagnostic. The next offer can depend on its field.
export function rejectedModelRequestError(
  message: string,
  failure: Pick<ProviderErrorProjection, "errorCode" | "errorType" | "errorBody">,
  foregroundMessagesRetry?: true,
): Error {
  const { errorCode, errorType, errorBody } = failure;
  const error = Object.assign(new Error(message), { errorCode, errorType, errorBody });
  return linkProviderFailure(error, failure, foregroundMessagesRetry);
}

function readModelRequestBodyState(options: object): ModelRequestBodyState | undefined {
  // SAFETY: Only this module writes ModelRequestBodyState under the private symbol.
  return Reflect.get(options, REQUEST_BODY) as ModelRequestBodyState | undefined;
}

export function modelRequestBodyState(
  options: object,
  inheritFrom?: object,
): ModelRequestBodyState {
  const state =
    readModelRequestBodyState(options) ??
    (inheritFrom && readModelRequestBodyState(inheritFrom)) ??
    {};
  Reflect.set(options, REQUEST_BODY, state);
  return state;
}

const modelResponseRequestBodyContinuity = new WeakMap<
  Response,
  false | { vertexPrediction: boolean; endpointKey?: string }
>();

export function recordModelResponseRequestBodyContinuity(
  response: Response,
  finalUrl: string | undefined,
): void {
  modelResponseRequestBodyContinuity.set(
    response,
    finalUrl === undefined
      ? false
      : {
          vertexPrediction: isVertexMessagesPrediction(finalUrl),
          endpointKey: modelEndpointKey(URL.parse(finalUrl)),
        },
  );
}

function modelFetchUrl(input: RequestInfo | URL): URL | null {
  return URL.parse(input instanceof Request ? input.url : input.toString());
}

function modelEndpointKey(url: URL | null): string | undefined {
  if (url === null) {
    return undefined;
  }
  url.hash = "";
  return sha256Hex(url.href);
}

function messagesDispatchKey(endpointKey: string, model: string | null): string {
  return sha256Hex(JSON.stringify([endpointKey, model]));
}

function isVertexMessagesPrediction(url: string): boolean {
  const pathname = URL.parse(url)?.pathname;
  return (
    pathname !== undefined &&
    /\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/(?!count-tokens:)[^/]+:(?:streamRawPredict|rawPredict)$/u.test(
      pathname,
    )
  );
}

function readSerializedMessagesThinking(
  body: BodyInit | null | undefined,
  modelInUrl: boolean,
): { model: string | null; thinking: unknown; effort: unknown } | undefined {
  try {
    const json =
      typeof body === "string"
        ? body
        : body instanceof Uint8Array
          ? new TextDecoder().decode(body)
          : undefined;
    if (json === undefined) {
      return undefined;
    }
    const request = new ModelRequestJson(json.trim());
    if (request.json[0] !== "{") {
      return undefined;
    }
    let model: string | null | undefined = modelInUrl ? null : undefined;
    let messages = false;
    let thinking: ModelRequestJson | undefined;
    let output: ModelRequestJson | undefined;
    for (const [key, value] of request.members()) {
      if (key === "model") {
        const name: unknown = value.json[0] === '"' ? JSON.parse(value.json) : undefined;
        model = typeof name === "string" ? name : undefined;
      } else if (key === "messages") {
        messages = value.json[0] === "[";
      } else if (key === "thinking") {
        thinking = value;
      } else if (key === "output_config") {
        output = value;
      }
    }
    if (model === undefined || !messages) {
      return undefined;
    }
    const type = thinking && readSerializedModelRequestProperty(thinking.json, "type");
    if (thinking && type === undefined) {
      return undefined;
    }
    return {
      model,
      thinking: type,
      effort:
        type === "adaptive" && output
          ? readSerializedModelRequestProperty(output.json, "effort")
          : undefined,
    };
  } catch {
    return undefined;
  }
}

export function withModelRequestBodyBytes(
  options: object | undefined,
  fetch: typeof globalThis.fetch,
  observeMessages?: { canonicalProjection: boolean; allowVertexModelInUrl?: boolean },
): typeof globalThis.fetch {
  const state = modelRequestBodyState(options ?? {});
  state.reportsBytes = true;
  const usesNativeFetch = observeMessages && fetch === globalThis.fetch;
  const checkMessagesRetry = observeMessages
    ? readModelRequestMessagesRetryGuard(options)
    : undefined;
  const attemptSignal: unknown =
    checkMessagesRetry && options ? Reflect.get(options, "signal") : undefined;
  return (input, init) => {
    if (typeof init?.body === "string") {
      state.onBytes?.(Buffer.byteLength(init.body, "utf8"));
    } else if (init?.body instanceof Blob) {
      state.onBytes?.(init.body.size);
    } else if (init?.body instanceof Uint8Array) {
      state.onBytes?.(init.body.byteLength);
    }
    if (!observeMessages) {
      return fetch(input, init);
    }
    const body = init?.body;
    const method = init?.method ?? (input instanceof Request ? input.method : undefined);
    const isPost = method?.toUpperCase() === "POST";
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (
      checkMessagesRetry &&
      isPost &&
      !signal?.aborted &&
      !(attemptSignal instanceof AbortSignal && attemptSignal.aborted)
    ) {
      const url = modelFetchUrl(input);
      const endpoint = modelEndpointKey(url);
      const request =
        endpoint &&
        readSerializedMessagesThinking(
          body,
          Boolean(
            observeMessages.allowVertexModelInUrl && url && isVertexMessagesPrediction(url.href),
          ),
        );
      if (endpoint && request && request.effort !== undefined) {
        const duplicate = checkMessagesRetry(
          messagesDispatchKey(endpoint, request.model),
          request.effort,
        );
        if (duplicate) {
          return Promise.reject(duplicate);
        }
      }
    }
    return fetch(input, init).then((response) => {
      if (isNonValidationStatus(response.status)) {
        return response;
      }
      const continuity =
        modelResponseRequestBodyContinuity.get(response) ??
        (usesNativeFetch && !response.redirected && modelFetchUrl(input)?.href === response.url
          ? {
              vertexPrediction: isVertexMessagesPrediction(response.url),
              endpointKey: modelEndpointKey(URL.parse(response.url)),
            }
          : false);
      if (continuity && isPost) {
        const request = readSerializedMessagesThinking(
          body,
          observeMessages.allowVertexModelInUrl === true && continuity.vertexPrediction,
        );
        if (request) {
          const endpoint = continuity.endpointKey;
          recordSelectedMessagesRequest(
            response.headers,
            request.thinking,
            request.effort,
            observeMessages.canonicalProjection,
            endpoint && endpoint === modelEndpointKey(modelFetchUrl(input))
              ? messagesDispatchKey(endpoint, request.model)
              : undefined,
          );
        }
      }
      return response;
    });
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
    state.onRequestDigest?.();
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
    state.onRequestDigest?.(encoded.digest ?? sha256Hex(body));
    state.onBytes?.(body.byteLength);
    markEncodedModelRequestBody(body, encoded.stream);
    return {
      body,
      headers: { "content-type": "application/json" },
      ...(selectedProperty ? { serializedValue } : {}),
    };
  };
}
