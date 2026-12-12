import { isUtf8 } from "node:buffer";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { promisify } from "node:util";
import { zstdCompress, zstdDecompress } from "node:zlib";
import type { CodexAppServerClient } from "./client.js";
import type { createCodexInferenceContext } from "./inference-context.js";
import { readCodexInferenceMetadata, type CodexInferenceMetadata } from "./inference-metadata.js";
import { CODEX_INFERENCE_TRANSPORT_FAILURE as FAILURE } from "./inference-transport.js";
import {
  CODEX_INFERENCE_REQUEST_TOO_LARGE,
  createUploadBody,
  createRetryableUploadBody,
  MAX_BODY_BYTES,
} from "./inference-upload.js";
import type {
  NativeModelSourceCapture,
  NativeModelSourceRequest,
} from "./native-subagent-monitor-types.js";
import { isJsonObject, type JsonObject } from "./protocol.js";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

export type CodexInferenceModelExecution = Readonly<{
  assertCurrent: () => void;
  signal?: AbortSignal;
  release: () => void;
}>;

export type CodexInferenceModelRequest = Readonly<{
  path: string;
  body: JsonObject;
  headers: IncomingHttpHeaders;
  metadata: CodexInferenceMetadata;
  transport: "http" | "websocket";
  signal: AbortSignal;
}>;

/** An ephemeral caller already holds model authority; it cannot start child/background work. */
export function createCodexBoundedInferenceModelBinding(params: {
  model: string;
  assertCurrent: () => void;
}) {
  return (request: CodexInferenceModelRequest): CodexInferenceModelExecution => {
    params.assertCurrent();
    request.signal.throwIfAborted();
    if (
      request.path !== "/responses" ||
      request.body.model !== params.model ||
      request.metadata.requestKind !== "turn" ||
      request.metadata.parentThreadId ||
      request.metadata.subagent ||
      request.metadata.subagentKind
    ) {
      throw new CodexInferenceAuthorizationError("owner");
    }
    return { assertCurrent: params.assertCurrent, release: () => {} };
  };
}

export const CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE =
  "Your operator role cannot use this model. Choose an allowed model or ask a gateway administrator to update your role's model policy.";
export const CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE =
  "Codex cannot verify the owner of this model request. Start a fresh request before retrying.";

export type CodexInferenceAuthorizationRefusal = Readonly<{
  reason: "model" | "owner";
  message: string;
  transport: "http" | "websocket";
  threadId?: string;
  turnId?: string;
}>;

export type CodexInferenceAuthorizationHooks = {
  bindModelExecution?: (
    request: CodexInferenceModelRequest,
  ) => Promise<CodexInferenceModelExecution> | CodexInferenceModelExecution;
  onAuthorizationRefusal?: (refusal: CodexInferenceAuthorizationRefusal) => void;
};

const authorizationErrorContext = new WeakMap<
  CodexInferenceAuthorizationError,
  { transport: "http" | "websocket"; threadId?: string; turnId?: string }
>();

/** Only host-owned authorization failures may cross the private transport boundary. */
export class CodexInferenceAuthorizationError extends Error {
  readonly reason: "model" | "owner";

  constructor(reason: "model" | "owner") {
    super(
      reason === "model"
        ? CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE
        : CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
    );
    this.reason = reason;
  }
}

export function readCodexInferenceAuthorizationRefusal(
  error: unknown,
  fallbackTransport: "http" | "websocket",
): CodexInferenceAuthorizationRefusal | undefined {
  if (!(error instanceof CodexInferenceAuthorizationError)) {
    return undefined;
  }
  const context = authorizationErrorContext.get(error);
  return {
    reason: error.reason,
    message: error.message,
    transport: context?.transport ?? fallbackTransport,
    ...(context?.threadId ? { threadId: context.threadId } : {}),
    ...(context?.turnId ? { turnId: context.turnId } : {}),
  };
}

export function authorizationFailure(
  error: unknown,
  onRefusal?: (refusal: CodexInferenceAuthorizationRefusal) => void,
  transport: "http" | "websocket" = "http",
): string | undefined {
  if (!(error instanceof CodexInferenceAuthorizationError)) {
    return undefined;
  }
  const refusal = readCodexInferenceAuthorizationRefusal(error, transport);
  if (refusal) {
    onRefusal?.(refusal);
  }
  return JSON.stringify({
    type: "error",
    status: 403,
    error: {
      type: "invalid_request_error",
      code: "model_permission_denied",
      message: error.message,
    },
  });
}

/**
 * A request body over the relay limit is deterministic: replaying the same history on a
 * fresh connection cannot make it fit, so it must not look like a transport failure.
 */
export class CodexInferenceRequestTooLargeError extends Error {
  constructor() {
    super(CODEX_INFERENCE_REQUEST_TOO_LARGE);
  }
}

/** Native Codex maps status 400 to a terminal invalid request; 5xx and other statuses replay. */
export function requestTooLargeFailure(error: unknown): string | undefined {
  if (!(error instanceof CodexInferenceRequestTooLargeError)) {
    return undefined;
  }
  return JSON.stringify({
    type: "error",
    status: 400,
    error: {
      type: "invalid_request_error",
      code: "request_too_large",
      message: error.message,
    },
  });
}

/** The route supplies its selected provider; native custody supplies the execution's source. */
export function createCodexInferenceModelBinding(params: {
  client: CodexAppServerClient;
  provider: string;
  modelPolicyEnforced?: boolean;
  assertCurrent: () => void;
  memoryConfigured: () => boolean;
  captureModelSource: (
    request: NativeModelSourceRequest & { client: CodexAppServerClient },
  ) => Promise<NativeModelSourceCapture | undefined>;
  resolveModelThreadId: (params: {
    client: CodexAppServerClient;
    turnId: string;
  }) => string | undefined;
}) {
  const { assertCurrent: assertClient, provider } = params;
  const refuseOwner = (error: unknown, signal: AbortSignal): never => {
    signal.throwIfAborted();
    assertClient();
    throw error instanceof CodexInferenceAuthorizationError
      ? error
      : new CodexInferenceAuthorizationError("owner");
  };
  return async ({
    path,
    body,
    metadata,
    signal,
    transport,
  }: CodexInferenceModelRequest): Promise<CodexInferenceModelExecution> => {
    assertClient();
    signal.throwIfAborted();
    if (
      typeof body.model !== "string" ||
      !body.model.trim() ||
      (transport === "websocket" &&
        (body.type !== "response.create" ||
          !["/responses", "/guardian", "/guardian-classifier"].includes(path))) ||
      ![
        "/responses",
        "/responses/compact",
        "/alpha/search",
        "/images/generations",
        "/images/edits",
        "/guardian",
        "/guardian-classifier",
      ].includes(path)
    ) {
      throw new CodexInferenceAuthorizationError("owner");
    }
    const reviewer =
      metadata.subagent === "guardian" && metadata.threadSource === "guardian_review";
    const classifier =
      metadata.subagent === "guardian" && metadata.threadSource === "guardian_classifier";
    if (
      (path === "/guardian" && !reviewer) ||
      (path === "/guardian-classifier" && !classifier) ||
      (path === "/responses/compact" && metadata.requestKind !== "compaction")
    ) {
      throw new CodexInferenceAuthorizationError("owner");
    }
    const memory =
      metadata.threadSource === "memory_consolidation" &&
      (metadata.requestKind === "memory" || metadata.subagent === "memory_consolidation");
    if (
      (path === "/responses" && metadata.requestKind === "prewarm" && body.generate === false) ||
      (memory && params.memoryConfigured() && path === "/responses")
    ) {
      return { assertCurrent: assertClient, release: () => {} };
    }
    const parentExecution = reviewer || classifier || metadata.subagent === "review";
    const imageTurnId = metadata.nativeImageTurnId;
    const threadId = imageTurnId
      ? params.resolveModelThreadId({ client: params.client, turnId: imageTurnId })
      : parentExecution
        ? classifier
          ? metadata.guardianClassifierSourceThreadId
          : metadata.parentThreadId
        : metadata.threadId;
    const turnId = imageTurnId ?? (parentExecution ? metadata.parentTurnId : metadata.turnId);
    if (!threadId || !turnId || memory) {
      throw new CodexInferenceAuthorizationError("owner");
    }
    let acquired: NativeModelSourceCapture | undefined;
    try {
      acquired = await params.captureModelSource({
        client: params.client,
        threadId,
        turnId,
        ...(parentExecution
          ? { rootTurnId: metadata.rootTurnId }
          : {
              parentThreadId: metadata.parentThreadId,
              parentTurnId: metadata.parentTurnId,
              rootTurnId: metadata.rootTurnId,
            }),
        signal,
      });
    } catch (error) {
      refuseOwner(error, signal);
    }
    if (!acquired) {
      throw new CodexInferenceAuthorizationError("owner");
    }
    const captured = acquired;
    // Native Images failures return to the still-allowed parent; its turn owns other models too.
    const cancelNativeTurn = () => {
      if (!imageTurnId) {
        captured.cancel();
      }
    };
    let model: ReturnType<NonNullable<NonNullable<typeof captured.source>["bindModelExecution"]>>;
    let releaseAbort = () => {};
    const release = () => {
      releaseAbort();
      model?.release();
      captured.release();
    };
    try {
      captured.assertCurrent();
      signal.throwIfAborted();
      assertClient();
      if (reviewer || classifier) {
        if (!captured.nativeReviewRequired) {
          throw new CodexInferenceAuthorizationError("owner");
        }
      } else if (captured.source) {
        const bind = captured.source.bindModelExecution;
        if (!bind) {
          throw new CodexInferenceAuthorizationError("owner");
        }
        try {
          const mapping = captured.modelMapping;
          const accessPrograms = body.access_programs;
          if (accessPrograms !== undefined && !isJsonObject(accessPrograms)) {
            throw new CodexInferenceAuthorizationError("model");
          }
          const cyber = isJsonObject(accessPrograms) ? accessPrograms.cyber : undefined;
          if (
            cyber !== undefined &&
            cyber !== "standard" &&
            cyber !== "daybreak_blue" &&
            cyber !== "daybreak_red"
          ) {
            throw new CodexInferenceAuthorizationError("model");
          }
          const selection =
            params.modelPolicyEnforced === false
              ? undefined
              : mapping?.nativeModel.provider === provider &&
                  mapping.nativeModel.model === body.model
                ? mapping.authorizedModel
                : { provider, model: body.model };
          model = bind(selection && { ...selection, cyberAccessProgram: cyber ?? "standard" });
        } catch {
          cancelNativeTurn();
          throw new CodexInferenceAuthorizationError("model");
        }
        if (!model) {
          throw new CodexInferenceAuthorizationError("owner");
        }
        model.signal.addEventListener("abort", cancelNativeTurn, { once: true });
        releaseAbort = () => model?.signal.removeEventListener("abort", cancelNativeTurn);
        if (model.signal.aborted) {
          cancelNativeTurn();
        }
      }
      if (!parentExecution) {
        captured.recordNativeReviewRequirement(
          metadata.autoReviewEnabled === true || metadata.nodeReplAutoReviewRequired === true,
        );
      }
      const assertExecution = () => {
        assertClient();
        try {
          captured.assertCurrent();
          model?.assertCurrent();
        } catch (error) {
          refuseOwner(error, signal);
        }
      };
      assertExecution();
      return {
        assertCurrent: assertExecution,
        signal: model?.signal ?? captured.source?.signal,
        release,
      };
    } catch (error) {
      release();
      return refuseOwner(error, signal);
    }
  };
}

/** One preparation path binds both HTTP requests and reusable WebSocket frames. */
export function createCodexInferenceDispatch(params: {
  requireAdmission?: boolean;
  context: ReturnType<typeof createCodexInferenceContext>;
  assertCurrent: () => void;
  bindModelExecution?: (
    request: CodexInferenceModelRequest,
  ) => Promise<CodexInferenceModelExecution> | CodexInferenceModelExecution;
}) {
  const { context, assertCurrent } = params;
  const prepare = async (
    bytes: Buffer,
    path: string,
    headers: IncomingHttpHeaders,
    signal: AbortSignal,
    transport: "http" | "websocket",
  ) => {
    assertCurrent();
    const sampling = path === "/responses";
    let execution: CodexInferenceModelExecution | undefined;
    let metadata: CodexInferenceMetadata | undefined;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        execution?.release();
      }
    };
    const attachAuthorizationContext = (error: unknown) => {
      if (
        error instanceof CodexInferenceAuthorizationError &&
        !authorizationErrorContext.has(error)
      ) {
        authorizationErrorContext.set(error, {
          transport,
          ...(metadata?.threadId ? { threadId: metadata.threadId } : {}),
          ...(metadata?.turnId ? { turnId: metadata.turnId } : {}),
        });
      }
    };
    try {
      const value: unknown =
        sampling || params.bindModelExecution ? JSON.parse(bytes.toString("utf8")) : undefined;
      if ((sampling || params.bindModelExecution) && !isJsonObject(value)) {
        throw new Error(FAILURE);
      }
      if (isJsonObject(value)) {
        try {
          metadata = readCodexInferenceMetadata(value, headers, transport, path);
        } catch (error) {
          if (params.bindModelExecution) {
            throw new CodexInferenceAuthorizationError("owner");
          }
          throw error;
        }
        execution = await params.bindModelExecution?.({
          path,
          body: value,
          headers,
          metadata,
          transport,
          signal,
        });
      }
      signal.throwIfAborted();
      // Instruction injection remains parent-only, independently of model authorization.
      const prepared =
        sampling && isJsonObject(value)
          ? context.prepare(value, metadata, params.requireAdmission)
          : undefined;
      const assertPrepared = () => {
        if (released) {
          throw new Error(FAILURE);
        }
        assertCurrent();
        signal.throwIfAborted();
        prepared?.assertCurrent();
        try {
          execution?.assertCurrent();
        } catch (error) {
          attachAuthorizationContext(error);
          throw error;
        }
      };
      assertPrepared();
      // Preserve native bytes when instruction preparation left valid UTF-8 unchanged.
      const rewritten =
        prepared && (prepared.body !== value || !isUtf8(bytes))
          ? Buffer.from(JSON.stringify(prepared.body))
          : bytes;
      prepared?.retain?.(rewritten.length);
      if (rewritten.length > MAX_BODY_BYTES) {
        throw new CodexInferenceRequestTooLargeError();
      }
      const requestSignal = AbortSignal.any([
        signal,
        ...(prepared?.signal ? [prepared.signal] : []),
        ...(execution?.signal ? [execution.signal] : []),
      ]);
      return {
        bytes: rewritten,
        assertCurrent: assertPrepared,
        signal: requestSignal,
        contextSignal: prepared?.signal,
        release,
      };
    } catch (error) {
      attachAuthorizationContext(error);
      release();
      throw error;
    }
  };
  const prepareHttp = async (
    req: IncomingMessage,
    path: string,
    signal: AbortSignal,
    release: () => void,
    retryable = false,
  ) => {
    const wire = await readProxyBody(
      req,
      MAX_BODY_BYTES,
      () => new CodexInferenceRequestTooLargeError(),
    );
    const encoding = req.headers["content-encoding"];
    if (encoding && encoding !== "identity" && encoding !== "zstd") {
      throw new Error(FAILURE);
    }
    const decoded =
      encoding === "zstd"
        ? await decompress(wire, { maxOutputLength: MAX_BODY_BYTES }).catch((error: unknown) => {
            throw error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE"
              ? new CodexInferenceRequestTooLargeError()
              : error;
          })
        : wire;
    signal.throwIfAborted();
    const prepared = await prepare(decoded, path, req.headers, signal, "http");
    try {
      const body =
        prepared.bytes === decoded
          ? wire
          : encoding === "zstd"
            ? await compress(prepared.bytes)
            : prepared.bytes;
      prepared.assertCurrent();
      return {
        ...(retryable
          ? createRetryableUploadBody(body, prepared.signal, release)
          : {
              ...createUploadBody(body, prepared.signal, release),
              retry: undefined,
              commit: undefined,
            }),
        assertCurrent: prepared.assertCurrent,
        signal: prepared.signal,
        releaseModelExecution: prepared.release,
      };
    } catch (error) {
      prepared.release();
      throw error;
    }
  };
  return { prepare, prepareHttp };
}

export async function readProxyBody(
  stream: IncomingMessage,
  maxBytes: number,
  oversized: () => Error = () => new Error(FAILURE),
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      throw oversized();
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

const RESPONSE_PREFIX = Buffer.from("response.");
const UNICODE_ESCAPE = Buffer.from("\\u");
const TERMINAL_SUFFIXES = new Map(
  ["completed", "failed", "incomplete"].map((suffix) => [
    suffix.charCodeAt(0),
    Buffer.from(suffix),
  ]),
);

export function isTerminalResponse(bytes: Buffer): boolean {
  // Escaped event names also need JSON parsing. Otherwise look for a literal terminal name.
  if (!bytes.includes(UNICODE_ESCAPE)) {
    let offset = 0;
    let suffix: Buffer | undefined;
    do {
      const index = bytes.indexOf(RESPONSE_PREFIX, offset);
      if (index === -1) {
        return false;
      }
      offset = index + RESPONSE_PREFIX.length;
      suffix = TERMINAL_SUFFIXES.get(bytes[offset] ?? -1);
    } while (!suffix || !bytes.subarray(offset, offset + suffix.length).equals(suffix));
  }
  try {
    const event: unknown = JSON.parse(bytes.toString("utf8"));
    return (
      isJsonObject(event) &&
      (event.type === "response.failed" ||
        event.type === "response.incomplete" ||
        (event.type === "response.completed" &&
          isJsonObject(event.response) &&
          typeof event.response.id === "string"))
    );
  } catch {
    return false;
  }
}
