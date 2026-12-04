import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { hasErrnoCode } from "../../infra/errno.js";
import { readRequestBodyWithLimit } from "../../infra/http-body.js";
import { createHttpRequestAbortSignal } from "../../infra/http-request-lifecycle.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { safeEqualSecret } from "../../security/secret-equal.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import {
  isNativeHookRelayBridgeStaleRegistrationError,
  NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR,
} from "./native-hook-relay-client.js";
import {
  normalizeCodexHookMetadata,
  normalizeNativeHookToolName,
  readNativeHookRelayApprovalMode,
} from "./native-hook-relay-codec.js";
import type {
  ActiveNativeHookRelayRegistration,
  NativeHookRelayBridgeRegistration,
} from "./native-hook-relay-contexts.js";
import { nativeHookRelayState } from "./native-hook-relay-state.js";
import {
  deleteNativeHookRelayBridgeRecordIfOwned,
  pruneNativeHookRelayBridgeRecords,
  readNativeHookRelayBridgeRecord as readNativeHookRelayBridgeRecordFromStore,
  renewOrRestoreNativeHookRelayBridgeRecord,
  writeNativeHookRelayBridgeRecord,
  type NativeHookRelayBridgeRecord,
} from "./native-hook-relay-store.js";
import {
  isNativeHookRelayTransportFailedError,
  NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR,
} from "./native-hook-relay-transport-error.js";
import {
  isNativeHookRelayAwaitingApproval,
  NATIVE_HOOK_RELAY_BRIDGE_INVOCATION_DEADLINE_MS,
  recordNativeHookRelayTransportFailure,
} from "./native-hook-relay-transport-failure.js";
import type {
  InvokeNativeHookRelayParams,
  NativeHookRelayEvent,
  NativeHookRelayInvocationHooks,
  NativeHookRelayProcessResponse,
  NativeHookRelayProvider,
  NativeHookRelayTransportFailureCause,
} from "./native-hook-relay-types.js";
import {
  isJsonObject,
  isJsonValue,
  normalizePositiveInteger,
  readNativeHookRelayEvent,
  readNonEmptyString,
  readOptionalNonEmptyString,
} from "./native-hook-relay-utils.js";

const MAX_NATIVE_HOOK_BRIDGE_BODY_BYTES = 5_000_000;
const log = createSubsystemLogger("agents/harness/native-hook-relay");

export {
  NATIVE_HOOK_BRIDGE_REPLACEMENT_RECORD_GRACE_MS,
  NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR,
} from "./native-hook-relay-client.js";

const { relays, relayBridges, pendingOperations } = nativeHookRelayState;

type InvokeNativeHookRelay = (
  params: InvokeNativeHookRelayParams,
  signal?: AbortSignal,
  hooks?: NativeHookRelayInvocationHooks,
) => Promise<NativeHookRelayProcessResponse>;

type NativeHookRelayBridgeRenewalResult = "renewed" | "unavailable" | "ownership-changed";

type NativeHookRelayBridgeRequestAuth = {
  provider: NativeHookRelayProvider;
  relayId: string;
  token: string;
  registration: ActiveNativeHookRelayRegistration;
  bridge: NativeHookRelayBridgeRegistration;
  invokeRelay: InvokeNativeHookRelay;
  remote?: boolean;
};

export function registerNativeHookRelayBridge(
  registration: ActiveNativeHookRelayRegistration,
  stateDbPath: string,
  invokeRelay: InvokeNativeHookRelay,
): NativeHookRelayBridgeRegistration {
  const token = randomUUID();
  const server = createServer();
  const listening = createDeferredCore();
  server.once("listening", listening.resolve);
  server.once("error", listening.reject);
  const bridge: NativeHookRelayBridgeRegistration = {
    relayId: registration.relayId,
    stateDbPath,
    token,
    server,
    ready: listening.promise,
    pending: listening.promise,
    cancelStartup: () =>
      listening.reject(new Error(NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR)),
    remoteToolUses: new Set(),
  };
  server.on("request", (req, res) => {
    void handleNativeHookRelayBridgeRequest(req, res, {
      provider: registration.provider,
      relayId: registration.relayId,
      token,
      registration,
      bridge,
      invokeRelay,
    });
  });
  relayBridges.set(registration.relayId, bridge);
  server.on("error", (error) => {
    log.debug("native hook relay bridge server error", { error, relayId: registration.relayId });
  });
  bridge.ready = listening.promise.then(async () => {
    assertNativeHookRelayBridgeCurrent(registration, bridge);
    await pruneNativeHookRelayBridges(stateDbPath);
    assertNativeHookRelayBridgeCurrent(registration, bridge);
    const record = resolveNativeHookRelayBridgeRecord(registration, bridge);
    if (!record) {
      throw new Error("native hook relay bridge server address unavailable");
    }
    await writeNativeHookRelayBridgeRecord({
      record,
      stateDbPath,
      assertCurrent: () => assertNativeHookRelayBridgeCurrent(registration, bridge),
    });
  });
  bridge.pending = bridge.ready;
  retainNativeHookRelayOperation(bridge.relayId, bridge.ready);
  server.listen(0, "127.0.0.1");
  server.unref();
  return bridge;
}

export function retainNativeHookRelayOperation(relayId: string, operation: Promise<void>): void {
  pendingOperations.add(operation);
  void operation.then(
    () => pendingOperations.delete(operation),
    (error: unknown) => {
      pendingOperations.delete(operation);
      log.debug("native hook relay operation failed", { error, relayId });
    },
  );
}

export async function drainNativeHookRelayBridge(bridge: NativeHookRelayBridgeRegistration) {
  let pending: Promise<void>;
  let failure: { error: unknown } | undefined;
  do {
    pending = bridge.pending;
    try {
      await pending;
    } catch (error) {
      failure ??= { error };
    }
  } while (pending !== bridge.pending);
  if (failure) {
    throw failure.error;
  }
}

function assertNativeHookRelayBridgeCurrent(
  registration: ActiveNativeHookRelayRegistration,
  bridge: NativeHookRelayBridgeRegistration,
): void {
  if (
    relays.get(registration.relayId) !== registration ||
    relayBridges.get(registration.relayId) !== bridge ||
    bridge.closing
  ) {
    throw new Error(NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR);
  }
}

async function pruneNativeHookRelayBridges(stateDbPath: string): Promise<void> {
  // Liveness checks stay outside the transaction; deletion checks the token
  // owner and current expiry so renewal or replacement wins the race.
  try {
    await pruneNativeHookRelayBridgeRecords({
      currentPid: process.pid,
      isPidDead: isPidDefinitelyDead,
      stateDbPath,
    });
  } catch (error) {
    log.debug("native hook relay bridge record prune skipped", { error });
  }
}

function resolveNativeHookRelayBridgeRecord(
  registration: ActiveNativeHookRelayRegistration,
  bridge: NativeHookRelayBridgeRegistration,
  expiresAtMs = registration.expiresAtMs,
): NativeHookRelayBridgeRecord | undefined {
  const address = bridge.server.address();
  if (!address || typeof address === "string") {
    log.debug("native hook relay bridge server address unavailable", {
      relayId: registration.relayId,
    });
    return undefined;
  }
  return {
    relayId: registration.relayId,
    pid: process.pid,
    hostname: "127.0.0.1",
    port: address.port,
    token: bridge.token,
    expiresAtMs,
  };
}

export async function renewNativeHookRelayBridgeRecord(
  registration: ActiveNativeHookRelayRegistration,
  bridge: NativeHookRelayBridgeRegistration,
  expiresAtMs: number,
): Promise<NativeHookRelayBridgeRenewalResult> {
  // Keep each rejection observable without poisoning a later eligible renewal.
  const renewal = bridge.pending
    .catch(() => undefined)
    .then<NativeHookRelayBridgeRenewalResult>(async () => {
      assertNativeHookRelayBridgeCurrent(registration, bridge);
      const record = resolveNativeHookRelayBridgeRecord(registration, bridge, expiresAtMs);
      if (!record) {
        return "unavailable";
      }
      return (await renewOrRestoreNativeHookRelayBridgeRecord({
        record,
        stateDbPath: bridge.stateDbPath,
        assertCurrent: () => assertNativeHookRelayBridgeCurrent(registration, bridge),
      }))
        ? "renewed"
        : "ownership-changed";
    });
  bridge.pending = renewal.then(() => undefined);
  retainNativeHookRelayOperation(bridge.relayId, bridge.pending);
  return await renewal;
}

export function unregisterNativeHookRelayBridge(
  relayId: string,
  options?: {
    deferListenerCloseMs?: number;
    expectedBridge?: NativeHookRelayBridgeRegistration;
  },
): Promise<void> | undefined {
  const bridge = options?.expectedBridge ?? relayBridges.get(relayId);
  if (!bridge) {
    return undefined;
  }
  if (bridge.closing) {
    return bridge.closing;
  }
  if (relayBridges.get(relayId) === bridge) {
    relayBridges.delete(relayId);
  }
  if (!bridge.server.listening) {
    bridge.cancelStartup();
  }
  // Stop advertising the retired endpoint before its listener can close.
  // Token-scoped removal cannot delete an already-published successor.
  bridge.closing = bridge.pending
    .catch(() => undefined)
    .then(async () => {
      try {
        await deleteNativeHookRelayBridgeRecordIfOwned({ ...bridge, pid: process.pid });
      } finally {
        const deferListenerCloseMs = normalizePositiveInteger(options?.deferListenerCloseMs, 0);
        if (deferListenerCloseMs > 0) {
          // Captured old locators keep receiving stale-owner rejection during replacement.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, deferListenerCloseMs).unref();
          });
        }
        await new Promise<void>((resolve, reject) => {
          bridge.server.close((error?: Error) => {
            if (error && !hasErrnoCode(error, "ERR_SERVER_NOT_RUNNING")) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      }
    });
  bridge.pending = bridge.closing;
  retainNativeHookRelayOperation(bridge.relayId, bridge.closing);
  return bridge.closing;
}

/**
 * Accounts for one bridge request so a client that walks away, or an invocation
 * that outlives the server deadline, is not a non-event.
 *
 * Disconnect cancellation and remote outcome logs belong to the existing request
 * owner. This tracker adds a server-side ceiling and attributes transport failure
 * only after the invocation owner accepts the callback for this run.
 */
type NativeHookRelayBridgeRequestTracker = {
  signal: AbortSignal;
  observe: (payload: InvokeNativeHookRelayParams) => void;
  admit: () => void;
  charged: () => boolean;
  dispose: () => void;
};

function trackNativeHookRelayBridgeRequest(
  requestAbort: AbortSignal,
  auth: NativeHookRelayBridgeRequestAuth,
): NativeHookRelayBridgeRequestTracker {
  const startedAt = Date.now();
  const controller = new AbortController();
  let event: NativeHookRelayEvent | undefined;
  let toolName: string | undefined;
  let toolCallId: string | undefined;
  let admitted = false;
  let charged = false;
  const fail = (cause: NativeHookRelayTransportFailureCause, message: string) => {
    if (controller.signal.aborted) {
      return;
    }
    if (!isCurrentNativeHookRelayBridgeRequest(auth)) {
      // Settle the retired invocation without charging its same-ID successor.
      controller.abort(new Error(NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR));
      return;
    }
    if (!admitted) {
      // A current locator token is not invocation ownership. Do not charge an
      // incomplete body or stale generation/thread/turn to the current run.
      log.debug("native hook relay bridge request ended before admission", {
        relayId: auth.relayId,
        cause,
        ...(event ? { event } : {}),
        elapsedMs: Date.now() - startedAt,
      });
      controller.abort(new Error("native hook relay bridge invocation abandoned"));
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    log.warn(message, {
      relayId: auth.relayId,
      ...(event ? { event } : {}),
      elapsedMs,
    });
    recordNativeHookRelayTransportFailure({
      relayId: auth.relayId,
      cause,
      ...(event ? { event } : {}),
      elapsedMs,
      ...(toolName ? { toolName } : {}),
      ...(toolCallId ? { toolCallId } : {}),
    });
    charged = true;
    controller.abort(new Error(NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR));
  };
  const onClientDisconnected = () => {
    fail("client-disconnected", "native hook relay bridge client disconnected");
  };
  // Re-arm rather than fire while the parent is holding an approval prompt open:
  // Codex's hookTimeoutSec has no upper bound and the approval owns its own
  // budget, so this ceiling only bounds a parent that stopped making progress.
  // The pending approval is removed on decision, expiry, or relay teardown, so
  // the window after that is the one that trips.
  // A relay that admitted a longer command budget (workspace readiness waits
  // inside the pre-tool hook) is still making progress until that budget is spent.
  const deadlineMs = Math.min(
    Math.max(
      NATIVE_HOOK_RELAY_BRIDGE_INVOCATION_DEADLINE_MS,
      auth.registration.commandTimeoutMs ?? 0,
    ),
    MAX_TIMER_TIMEOUT_MS,
  );
  let deadline: ReturnType<typeof setTimeout>;
  const armDeadline = () => {
    deadline = setTimeout(() => {
      if (isNativeHookRelayAwaitingApproval(auth.relayId)) {
        armDeadline();
        return;
      }
      fail("server-deadline", "native hook relay bridge invocation deadline exceeded");
    }, deadlineMs);
    deadline.unref();
  };
  armDeadline();
  requestAbort.addEventListener("abort", onClientDisconnected, { once: true });
  if (requestAbort.aborted) {
    onClientDisconnected();
  }
  return {
    signal: controller.signal,
    observe: (payload) => {
      try {
        event = readNativeHookRelayEvent(payload.event);
      } catch {
        // An unreadable event only costs the log a field; the request still fails below.
      }
      if (!isJsonValue(payload.rawPayload)) {
        return;
      }
      try {
        const metadata = normalizeCodexHookMetadata(payload.rawPayload);
        // Report-mode callbacks observe policy without deciding execution. Keep
        // transport health accounting, but do not fabricate a failed tool call.
        toolCallId =
          readNativeHookRelayApprovalMode(payload.rawPayload) === "report"
            ? undefined
            : metadata.toolUseId;
        toolName = normalizeNativeHookToolName(metadata.toolName);
      } catch {
        // Metadata is only used to attribute the failure to a tool call.
      }
    },
    admit: () => {
      admitted = true;
    },
    charged: () => charged,
    dispose: () => {
      clearTimeout(deadline);
      requestAbort.removeEventListener("abort", onClientDisconnected);
    },
  };
}

export async function handleNativeHookRelayBridgeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  auth: NativeHookRelayBridgeRequestAuth,
): Promise<void> {
  const requestAbort = createHttpRequestAbortSignal(req, res);
  let tracker: NativeHookRelayBridgeRequestTracker | undefined;
  const fail = (statusCode: number, error: string) =>
    writeNativeHookRelayBridgeJson(res, statusCode, { ok: false, error });
  let event: unknown;
  let toolUseId: string | undefined;
  try {
    if (req.method !== "POST" || (!auth.remote && req.url !== "/invoke")) {
      fail(404, "not found");
      return;
    }
    if (!safeEqualSecret(req.headers.authorization, `Bearer ${auth.token}`)) {
      fail(403, "forbidden");
      return;
    }
    if (!isCurrentNativeHookRelayBridgeRequest(auth)) {
      fail(410, NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR);
      return;
    }
    // Only an authenticated, current request may charge its disconnect to the relay.
    const tracked = trackNativeHookRelayBridgeRequest(requestAbort.signal, auth);
    tracker = tracked;
    const body = auth.remote
      ? await readRequestBodyWithLimit(req, {
          maxBytes: MAX_NATIVE_HOOK_BRIDGE_BODY_BYTES,
          timeoutMs: 5_000,
        })
      : // Preserve the native iterator's request/socket closure on overflow.
        (
          await readByteStreamWithLimit(req[Symbol.asyncIterator](), {
            maxBytes: MAX_NATIVE_HOOK_BRIDGE_BODY_BYTES,
            onOverflow: () => new Error("native hook relay bridge payload too large"),
          })
        ).toString("utf8");
    const payload = readNativeHookRelayBridgePayload(JSON.parse(body));
    tracked.observe(payload);
    event = payload.event;
    if (payload.provider !== auth.provider || payload.relayId !== auth.relayId) {
      fail(403, "native hook relay bridge target mismatch");
      return;
    }
    // Remote credentials never use the local canonical-fork generation grace.
    if (
      !isCurrentNativeHookRelayBridgeRequest(auth) ||
      (auth.remote && payload.generation !== auth.registration.generation)
    ) {
      fail(410, NATIVE_HOOK_RELAY_BRIDGE_STALE_REGISTRATION_ERROR);
      return;
    }
    if (auth.remote && (event === "pre_tool_use" || event === "post_tool_use")) {
      // Codex runs each tool hook once per tool use and the remote client never
      // retries, so a second callback for the same tool use is a replay.
      toolUseId = isJsonObject(payload.rawPayload)
        ? readOptionalNonEmptyString(payload.rawPayload.tool_use_id)
        : undefined;
      const key = `${event}:${toolUseId}`;
      if (!toolUseId || auth.bridge.remoteToolUses.has(key)) {
        fail(409, "Native hook callback already received");
        return;
      }
      auth.bridge.remoteToolUses.add(key);
    }
    const result = await runInDetachedAsyncContext(() =>
      auth.invokeRelay({ ...payload, requireGeneration: true }, tracked.signal, {
        onAdmitted: tracked.admit,
      }),
    );
    writeNativeHookRelayBridgeJson(res, 200, { ok: true, result });
  } catch (error) {
    if (requestAbort.signal.aborted) {
      return;
    }
    // Only an admitted callback can charge transport failure to this run. An
    // unadmitted request stays a recoverable refusal, not a terminal marker. The
    // latched terminal refusal crosses a remote callback as the same fixed marker.
    const message =
      tracker?.charged() || (auth.remote && isNativeHookRelayTransportFailedError(error))
        ? NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR
        : auth.remote
          ? "Native hook callback failed"
          : error instanceof Error
            ? error.message
            : String(error);
    fail(isNativeHookRelayBridgeStaleRegistrationError(error) ? 410 : 500, message);
  } finally {
    tracker?.dispose();
    requestAbort.cleanup();
    if (auth.remote) {
      // Remote callbacks cross a network boundary: record every outcome.
      const fields = {
        relayId: auth.relayId,
        event: typeof event === "string" ? event : undefined,
        toolUseId,
        status: requestAbort.signal.aborted ? "aborted" : res.statusCode,
      };
      if (fields.status === 200) {
        log.info("native hook remote callback", { consoleMessage: false, ...fields });
      } else {
        log.warn("native hook remote callback refused", fields);
      }
    }
  }
}

function isCurrentNativeHookRelayBridgeRequest(auth: NativeHookRelayBridgeRequestAuth): boolean {
  return (
    relays.get(auth.relayId) === auth.registration &&
    relayBridges.get(auth.relayId) === auth.bridge &&
    !auth.bridge.closing
  );
}

function readNativeHookRelayBridgePayload(value: unknown): InvokeNativeHookRelayParams {
  if (!isJsonObject(value)) {
    throw new Error("native hook relay bridge payload must be an object");
  }
  return {
    provider: value.provider,
    relayId: value.relayId,
    generation: readNonEmptyString(value.generation, "generation"),
    event: value.event,
    rawPayload: value.rawPayload,
  };
}

function writeNativeHookRelayBridgeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function readNativeHookRelayBridgeRecordIfExists(
  relayId: string,
  stateDbPath?: string,
): Promise<NativeHookRelayBridgeRecord | undefined> {
  try {
    return await readNativeHookRelayBridgeRecordFromStore({ relayId, stateDbPath });
  } catch (error) {
    log.debug("failed to read native hook relay bridge record", { error, relayId });
  }
  return undefined;
}

export async function clearNativeHookRelayBridgesForTests(): Promise<void> {
  for (const relayId of relayBridges.keys()) {
    void unregisterNativeHookRelayBridge(relayId);
  }
  while (pendingOperations.size > 0) {
    await Promise.allSettled(pendingOperations);
  }
}
