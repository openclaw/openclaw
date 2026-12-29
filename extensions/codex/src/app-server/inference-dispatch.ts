import { isUtf8 } from "node:buffer";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { promisify } from "node:util";
import { zstdCompress, zstdDecompress } from "node:zlib";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerClient } from "./client.js";
import type { createCodexInferenceContext } from "./inference-context.js";
import {
  CODEX_INFERENCE_IMAGE_BUDGET,
  fitCodexInferenceImageBudget,
  isCodexInferenceImageBudgetPath,
  type CodexInferenceImageBudget,
} from "./inference-image-budget.js";
import { readCodexInferenceMetadata, type CodexInferenceMetadata } from "./inference-metadata.js";
import {
  projectCodexInferenceRequest,
  readCodexInferenceRawField,
  rewriteCodexInferenceRequest,
} from "./inference-request-wire.js";
import { CODEX_INFERENCE_TRANSPORT_FAILURE as FAILURE } from "./inference-transport.js";
import {
  CODEX_INFERENCE_REQUEST_TOO_LARGE,
  createUploadBody,
  createRetryableUploadBody,
  MAX_BODY_BYTES,
  MAX_INBOUND_BODY_BYTES,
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
  body: Partial<Pick<JsonObject, "model" | "type" | "generate" | "access_programs">>;
  headers: IncomingHttpHeaders;
  metadata: CodexInferenceMetadata;
  transport: "http" | "websocket";
  signal: AbortSignal;
}>;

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

export class CodexInferenceAuthorizationError extends Error {
  constructor(reason: "model" | "owner") {
    super(
      reason === "model"
        ? "Your operator role cannot use this model. Choose an allowed model or ask a gateway administrator to update your role's model policy."
        : "Codex cannot verify the owner of this model request. Start a fresh request before retrying.",
    );
  }
}

export function authorizationFailure(error: unknown): string | undefined {
  if (!(error instanceof CodexInferenceAuthorizationError)) {
    return undefined;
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

export class CodexInferenceRequestTooLargeError extends Error {
  constructor() {
    super(CODEX_INFERENCE_REQUEST_TOO_LARGE);
  }
}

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

export function createCodexInferenceDispatch(params: {
  requireAdmission?: boolean;
  context: ReturnType<typeof createCodexInferenceContext>;
  assertCurrent: () => void;
  bindModelExecution?: (
    request: CodexInferenceModelRequest,
  ) => Promise<CodexInferenceModelExecution> | CodexInferenceModelExecution;
  imageBudget?: CodexInferenceImageBudget;
}) {
  const { context, assertCurrent } = params;
  const imageBudget = params.imageBudget ?? CODEX_INFERENCE_IMAGE_BUDGET;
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
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        execution?.release();
      }
    };
    try {
      const needsEnvelope = sampling || params.bindModelExecution !== undefined;
      const validUtf8 = !needsEnvelope || isUtf8(bytes);
      const projected =
        needsEnvelope && validUtf8 ? projectCodexInferenceRequest(bytes) : undefined;
      const readBody = () => {
        const value: unknown = JSON.parse(bytes.toString("utf8"));
        if (!isJsonObject(value)) {
          throw new Error(FAILURE);
        }
        return value;
      };
      const value = projected?.body ?? (needsEnvelope ? readBody() : undefined);
      let metadata: CodexInferenceMetadata | undefined;
      if (value) {
        try {
          metadata = readCodexInferenceMetadata(value, headers, transport, path);
        } catch (error) {
          if (params.bindModelExecution) {
            throw new CodexInferenceAuthorizationError("owner");
          }
          throw error;
        }
        const { model, type, generate, access_programs } = value;
        execution = await params.bindModelExecution?.({
          path,
          body: { model, type, generate, access_programs },
          headers,
          metadata,
          transport,
          signal,
        });
      }
      signal.throwIfAborted();
      let materialized = false;
      const prepared =
        sampling && value
          ? context.prepare(
              value,
              metadata,
              params.requireAdmission,
              projected && {
                readField: (key) => readCodexInferenceRawField(bytes, projected.wire, key),
                materialize: () => {
                  materialized = true;
                  return readBody();
                },
              },
            )
          : undefined;
      const assertContext = prepared?.assertCurrent;
      const assertPrepared = () => {
        if (released) {
          throw new Error(FAILURE);
        }
        assertCurrent();
        signal.throwIfAborted();
        assertContext?.();
        execution?.assertCurrent();
      };
      assertPrepared();
      let rewritten =
        prepared && projected && !materialized
          ? rewriteCodexInferenceRequest(bytes, projected.wire, projected.body, prepared.body)
          : prepared && (prepared.body !== value || !validUtf8)
            ? Buffer.from(JSON.stringify(prepared.body))
            : bytes;
      // A projected body only holds envelope fields. The image budget needs the full
      // request, so leave this unset and let it decode the bytes when it applies.
      let fullBody = projected && !materialized ? undefined : (prepared?.body ?? value);
      if (prepared && projected && !materialized && rewritten.length > MAX_BODY_BYTES) {
        fullBody = { ...readBody(), ...prepared.body };
        rewritten = Buffer.from(JSON.stringify(fullBody));
      }
      prepared?.retain?.(projected ? Math.max(bytes.length, rewritten.length) : rewritten.length);
      const outgoing = fitImageBudget(rewritten, fullBody, path, imageBudget);
      // The relay body limit stays the backstop after any request-local reduction.
      if (outgoing.length > MAX_BODY_BYTES) {
        throw new CodexInferenceRequestTooLargeError();
      }
      const requestSignal = AbortSignal.any([
        signal,
        ...(prepared?.signal ? [prepared.signal] : []),
        ...(execution?.signal ? [execution.signal] : []),
      ]);
      return {
        bytes: outgoing,
        assertCurrent: assertPrepared,
        signal: requestSignal,
        contextSignal: prepared?.signal,
        release,
      };
    } catch (error) {
      release();
      // A body over the relay limit could never be forwarded. Keep the terminal size
      // refusal it had before the image budget raised the inbound read limit.
      if (bytes.length > MAX_BODY_BYTES && !signal.aborted) {
        throw new CodexInferenceRequestTooLargeError();
      }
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
    // Accept bodies above the relay limit so the image budget can reduce them;
    // prepare() still refuses anything that does not fit MAX_BODY_BYTES afterwards.
    const wire = await readProxyBody(
      req,
      MAX_INBOUND_BODY_BYTES,
      () => new CodexInferenceRequestTooLargeError(),
    );
    const encoding = req.headers["content-encoding"];
    if (encoding && encoding !== "identity" && encoding !== "zstd") {
      throw new Error(FAILURE);
    }
    const decoded =
      encoding === "zstd"
        ? await decompress(wire, { maxOutputLength: MAX_INBOUND_BODY_BYTES }).catch(
            (error: unknown) => {
              throw error instanceof Error &&
                "code" in error &&
                error.code === "ERR_BUFFER_TOO_LARGE"
                ? new CodexInferenceRequestTooLargeError()
                : error;
            },
          )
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

/**
 * Applies the request-local image budget to a decoded full-history body. Returns the
 * input bytes unchanged when the body is within budget or cannot be reduced.
 */
function fitImageBudget(
  bytes: Buffer,
  parsed: JsonObject | undefined,
  path: string,
  budget: CodexInferenceImageBudget,
): Buffer {
  if (bytes.length <= budget.highWatermarkBytes || !isCodexInferenceImageBudgetPath(path)) {
    return bytes;
  }
  let body = parsed;
  if (!body) {
    try {
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      body = isJsonObject(value) ? value : undefined;
    } catch {
      return bytes;
    }
  }
  const fitted = body && fitCodexInferenceImageBudget(body, bytes.length, budget);
  if (!fitted) {
    return bytes;
  }
  const reduced = Buffer.from(JSON.stringify(fitted.body));
  embeddedAgentLog.info("codex inference request reduced to fit the image budget", {
    path,
    retiredImages: fitted.retiredImages,
    decodedBytes: bytes.length,
    reducedBytes: reduced.length,
  });
  return reduced;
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

const RESPONSE_PREFIX = Buffer.from('"response.');
const DOT = ".".charCodeAt(0);
const UNICODE_ESCAPE = Buffer.from("\\u");
const TERMINAL_TYPES_BY_SECOND_BYTE = new Map(
  ["completed", "failed", "incomplete"].map((suffix) => [
    suffix.charCodeAt(1),
    Buffer.from(`"response.${suffix}"`),
  ]),
);

export function isTerminalResponse(bytes: Buffer): boolean {
  if (!bytes.includes(UNICODE_ESCAPE)) {
    let dot = bytes.indexOf(DOT);
    if (dot === -1) {
      return false;
    }
    for (;;) {
      const type = TERMINAL_TYPES_BY_SECOND_BYTE.get(bytes[dot + 2] ?? -1);
      const start = dot + 1 - RESPONSE_PREFIX.length;
      if (
        type &&
        start >= 0 &&
        start + type.length <= bytes.length &&
        type.compare(bytes, start, start + type.length) === 0
      ) {
        break;
      }
      const index = bytes.indexOf(RESPONSE_PREFIX, dot + 1);
      if (index === -1) {
        return false;
      }
      dot = index + RESPONSE_PREFIX.length - 1;
    }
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
