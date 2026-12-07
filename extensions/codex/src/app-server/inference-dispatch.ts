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

/** Only host-owned authorization failures may cross the private transport boundary. */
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
      const value: unknown =
        sampling || params.bindModelExecution ? JSON.parse(bytes.toString("utf8")) : undefined;
      if ((sampling || params.bindModelExecution) && !isJsonObject(value)) {
        throw new Error(FAILURE);
      }
      let metadata: CodexInferenceMetadata | undefined;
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
        execution?.assertCurrent();
      };
      assertPrepared();
      // Preserve native bytes when instruction preparation left valid UTF-8 unchanged.
      const rewritten =
        prepared && (prepared.body !== value || !isUtf8(bytes))
          ? Buffer.from(JSON.stringify(prepared.body))
          : bytes;
      const outgoing = fitImageBudget(
        rewritten,
        prepared?.body ?? (isJsonObject(value) ? value : undefined),
        path,
        imageBudget,
      );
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

const TERMINAL_RESPONSE_CANDIDATE = /response\.(?:completed|failed|incomplete)|\\u/u;

export function isTerminalResponse(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  // Ordinary deltas cannot settle a response. Escaped names and all possible
  // terminal matches still use JSON parsing, including duplicate/malformed keys.
  if (!TERMINAL_RESPONSE_CANDIDATE.test(text)) {
    return false;
  }
  try {
    const event: unknown = JSON.parse(text);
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
