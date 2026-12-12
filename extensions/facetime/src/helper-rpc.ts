import { createHmac, randomUUID } from "node:crypto";
import net from "node:net";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DIAL_BUNDLES,
  FaceTimeHelperAmbiguousError,
  FaceTimeHelperUnavailableError,
  type FaceTimeHelperPeer,
  type HelperActionResult,
} from "./helper-results.js";
import type { FaceTimeDialRequest } from "./outbound-call.js";

export type { FaceTimeHelperPeer } from "./helper-results.js";

type HelperSocketServerParams = {
  host: string;
  port: number;
  logger: RuntimeLogger;
  ipcKey: string;
  buildId: string;
  // The runtime owns async settlement; IPC keeps reading replies while an event awaits them.
  onMessage: (message: unknown, peer: FaceTimeHelperPeer) => void | Promise<void>;
  onConnect?: (bundleIdentifier: string) => void;
  onDisconnect?: (bundleIdentifier: string) => void;
  onStale?: (bundleIdentifier: string, processId: number) => void;
};

// An already injected Phone helper reconnects until Phone exits. Admit even an
// older build so upgrades do not create a reconnect loop; it remains inert.
const LEGACY_PHONE_BUNDLES = new Set(["com.apple.mobilephone", "com.apple.TelephonyUtilities"]);
const FACETIME_HELPER_BUNDLES = new Set([...DIAL_BUNDLES, ...LEGACY_PHONE_BUNDLES]);
const isCallHelper = (bundleIdentifier: string) => DIAL_BUNDLES.has(bundleIdentifier);
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_CONNECTIONS = 8;
const MAX_PENDING_ACTIONS = 32;
const AUTH_DEADLINE_MS = 3_000;

function helperHmac(ipcKey: string, message: string): string {
  return createHmac("sha256", ipcKey).update(message).digest("hex");
}

type PendingRpc = {
  resolve: (result: HelperActionResult) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type PendingHelperHandshake = {
  bundleIdentifier: string;
  processId: number;
  processStartedAtMs: number;
  connectionEpoch: string;
  connectionKey: string;
};

type HelperAuthSession = PendingHelperHandshake & {
  incomingSequence: number;
  outgoingSequence: number;
};

function helperProcessKey(peer: FaceTimeHelperPeer): string {
  return `${peer.processId}\n${peer.processStartedAtMs}`;
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

export class FaceTimeHelperSocketServer {
  readonly #server: net.Server;
  readonly #sockets = new Set<net.Socket>();
  readonly #socketPeers = new Map<net.Socket, FaceTimeHelperPeer>();
  readonly #pendingHandshakes = new Map<net.Socket, PendingHelperHandshake>();
  readonly #socketAuthSessions = new Map<net.Socket, HelperAuthSession>();
  readonly #authDeadlineTimers = new Map<net.Socket, ReturnType<typeof setTimeout>>();
  readonly #pending = new Map<string, PendingRpc>();
  readonly #warnedDuplicateProcesses = new Set<string>();
  #started = false;
  #connectionGeneration = 0;

  constructor(private readonly params: HelperSocketServerParams) {
    this.#server = net.createServer((socket) => this.#handleSocket(socket));
  }

  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.#server.off("error", onError);
        this.#started = true;
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.params.port, this.params.host);
    });
  }

  async stop(): Promise<void> {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("helper socket server stopped"));
    }
    this.#pending.clear();
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();
    for (const deadline of this.#authDeadlineTimers.values()) {
      clearTimeout(deadline);
    }
    this.#authDeadlineTimers.clear();
    if (!this.#started) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
    this.#started = false;
  }

  async answerCall(callUUID: string): Promise<HelperActionResult> {
    return await this.#sendActionToAll("answer-call", { callUUID });
  }

  async startCall(
    request: FaceTimeDialRequest,
    dialID: string,
    requestedAt: string,
  ): Promise<HelperActionResult> {
    return await this.#sendAction("start-call", { ...request, dialID, requestedAt });
  }

  async findOutgoingCall(
    handle: string,
    callUUID?: string,
    dialID?: string,
    proxyIdentifier?: string,
    requestedAt?: string,
    mode?: FaceTimeDialRequest["mode"],
  ): Promise<HelperActionResult> {
    return await this.#sendActionToAll("find-outgoing-call", {
      handle,
      ...(callUUID ? { callUUID } : {}),
      ...(dialID ? { dialID } : {}),
      ...(proxyIdentifier ? { proxyIdentifier } : {}),
      ...(requestedAt ? { requestedAt } : {}),
      ...(mode ? { mode } : {}),
    });
  }

  async cancelOutgoingCall(params: {
    dialID: string;
    handle: string;
    callUUID?: string;
    proxyIdentifier?: string;
    requestedAt?: string;
    mode?: FaceTimeDialRequest["mode"];
  }): Promise<HelperActionResult> {
    return await this.#sendActionToAll("cancel-outgoing-call", params);
  }

  async leaveCall(callUUID: string): Promise<HelperActionResult> {
    return await this.#sendActionToAll("leave-call", { callUUID }, 750);
  }

  async safetyMute(callUUID: string): Promise<HelperActionResult> {
    return await this.#sendActionToAll("safety-mute", { callUUID }, 750);
  }

  async setMuted(callUUID: string, muted: boolean): Promise<HelperActionResult> {
    return await this.#sendActionToAll("set-muted", { callUUID, muted });
  }

  async startTransmission(callUUID: string): Promise<HelperActionResult> {
    return await this.#sendActionToAll("start-transmission", { callUUID });
  }

  async inspectCall(
    callUUIDs: readonly string[],
    requiredPeerProcessIds: readonly number[] = [],
  ): Promise<HelperActionResult> {
    return await this.#sendActionToAll("inspect-call", { callUUIDs }, 750, requiredPeerProcessIds);
  }

  get connectedSockets(): number {
    return this.#callHelperSockets().length;
  }

  get connectedHelperBundles(): string[] {
    return [
      ...new Set(
        [...this.#socketPeers.values()]
          .filter((peer) => isCallHelper(peer.bundleIdentifier))
          .map((peer) => peer.bundleIdentifier),
      ),
    ];
  }

  // One FaceTime process can hold two copies of the helper: each injection loads a fresh
  // copy, and a retry after a copy that was slow to connect leaves both running. Both act
  // on the same calls, so an action sent to both races them and the loser fails the answer.
  // Act through the first copy each process admitted; a later copy takes over only when
  // that one disconnects. Events are still accepted from every copy: only the copy loaded
  // last reports call status, and connection order does not say which one that is.
  #callHelperSockets(): net.Socket[] {
    const byProcess = new Map<string, net.Socket>();
    for (const [socket, peer] of this.#socketPeers) {
      const key = helperProcessKey(peer);
      if (!socket.destroyed && isCallHelper(peer.bundleIdentifier) && !byProcess.has(key)) {
        byProcess.set(key, socket);
      }
    }
    return [...byProcess.values()];
  }

  #handleSocket(socket: net.Socket): void {
    if (this.#sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    const authDeadline = setTimeout(() => {
      if (!this.#socketPeers.has(socket)) {
        socket.destroy();
      }
    }, AUTH_DEADLINE_MS).unref();
    this.#authDeadlineTimers.set(socket, authDeadline);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const newline = buffer.search(/\r?\n/);
        if (newline < 0) {
          if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
            socket.destroy();
          }
          break;
        }
        if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(buffer[newline] === "\r" ? newline + 2 : newline + 1);
        if (line) {
          this.#handleLine(socket, line);
        }
      }
    });
    socket.on("error", (error) => {
      this.params.logger.debug?.(`[facetime] helper socket error: ${formatErrorMessage(error)}`);
    });
    socket.on("close", () => {
      const disconnectedBundle = this.#socketPeers.get(socket)?.bundleIdentifier;
      if (disconnectedBundle && isCallHelper(disconnectedBundle)) {
        this.#connectionGeneration += 1;
      }
      this.#sockets.delete(socket);
      this.#socketPeers.delete(socket);
      this.#pendingHandshakes.delete(socket);
      this.#socketAuthSessions.delete(socket);
      const deadline = this.#authDeadlineTimers.get(socket);
      if (deadline) {
        clearTimeout(deadline);
        this.#authDeadlineTimers.delete(socket);
      }
      if (disconnectedBundle && isCallHelper(disconnectedBundle)) {
        this.params.onDisconnect?.(disconnectedBundle);
      }
    });
  }

  #handleLine(socket: net.Socket, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.params.logger.debug?.(
        `[facetime] rejected invalid helper JSON: ${formatErrorMessage(error)}`,
      );
      socket.destroy();
      return;
    }
    const record = asRecord(parsed);
    if (record.event === "client-hello") {
      this.#handleClientHello(socket, record);
      return;
    }
    if (record.event === "client-finish") {
      this.#handleClientFinish(socket, record);
      return;
    }

    const payload = this.#consumeHelperEnvelope(socket, record);
    if (!payload) {
      this.params.logger.warn?.("[facetime] rejected unauthenticated or replayed helper message");
      socket.destroy();
      return;
    }
    if (!this.#socketPeers.has(socket)) {
      if (hasExactKeys(payload, ["event"]) && payload.event === "session-ready-ack") {
        this.#admitAuthenticatedHelper(socket);
        return;
      }
      socket.destroy();
      return;
    }

    const transactionId = typeof payload.transactionId === "string" ? payload.transactionId : "";
    const pending = transactionId ? this.#pending.get(transactionId) : undefined;
    if (pending) {
      this.#pending.delete(transactionId);
      clearTimeout(pending.timeout);
      // Native payloads cannot supply the socket owner's peer or aggregate facts.
      const peer = this.#socketPeers.get(socket);
      const result = Object.assign(payload, {
        helperBundleIdentifier: peer?.bundleIdentifier ?? "unknown",
        helperPeer: peer,
        helperResults: undefined,
        helpersContacted: undefined,
        topologyGeneration: undefined,
        topologyComplete: undefined,
      });
      if (typeof payload.error === "string" && payload.error) {
        pending.reject(
          payload.ambiguous === true
            ? new FaceTimeHelperAmbiguousError(payload.error, result)
            : new Error(payload.error),
        );
      } else {
        pending.resolve(result);
      }
      return;
    }
    const peer = this.#socketPeers.get(socket);
    if (peer && isCallHelper(peer.bundleIdentifier)) {
      void this.params.onMessage(payload, peer);
    }
  }

  #handleClientHello(socket: net.Socket, record: Record<string, unknown>): void {
    if (
      this.#pendingHandshakes.has(socket) ||
      this.#socketAuthSessions.has(socket) ||
      !hasExactKeys(record, [
        "event",
        "bundle_identifier",
        "build_id",
        "process_id",
        "process_started_at_ms",
        "client_nonce",
        "proof",
      ])
    ) {
      socket.destroy();
      return;
    }
    const bundleIdentifier =
      typeof record.bundle_identifier === "string" ? record.bundle_identifier.trim() : "";
    const buildId = typeof record.build_id === "string" ? record.build_id.trim() : "";
    const processId =
      typeof record.process_id === "number" && Number.isSafeInteger(record.process_id)
        ? record.process_id
        : 0;
    const processStartedAtMs =
      typeof record.process_started_at_ms === "number" &&
      Number.isSafeInteger(record.process_started_at_ms)
        ? record.process_started_at_ms
        : 0;
    const clientNonce = typeof record.client_nonce === "string" ? record.client_nonce : "";
    const proof = typeof record.proof === "string" ? record.proof : "";
    const expectedProof = helperHmac(
      this.params.ipcKey,
      `client-hello\n${bundleIdentifier}\n${buildId}\n${processId}\n${processStartedAtMs}\n${clientNonce}`,
    );
    if (
      !FACETIME_HELPER_BUNDLES.has(bundleIdentifier) ||
      processId <= 0 ||
      processStartedAtMs <= 0 ||
      clientNonce.length < 32 ||
      !safeEqualSecret(proof, expectedProof)
    ) {
      socket.destroy();
      return;
    }
    if (buildId !== this.params.buildId && isCallHelper(bundleIdentifier)) {
      this.params.onStale?.(bundleIdentifier, processId);
      socket.destroy();
      return;
    }
    const serverNonce = randomUUID();
    const connectionEpoch = randomUUID();
    const context = `${bundleIdentifier}\n${buildId}\n${processId}\n${processStartedAtMs}\n${clientNonce}\n${serverNonce}\n${connectionEpoch}`;
    const handshake: PendingHelperHandshake = {
      bundleIdentifier,
      processId,
      processStartedAtMs,
      connectionEpoch,
      connectionKey: helperHmac(this.params.ipcKey, `session\n${context}`),
    };
    this.#pendingHandshakes.set(socket, handshake);
    socket.write(
      `${JSON.stringify({
        event: "server-hello",
        client_nonce: clientNonce,
        server_nonce: serverNonce,
        connection_epoch: connectionEpoch,
        proof: helperHmac(this.params.ipcKey, `server-hello\n${context}`),
      })}\r\n`,
    );
  }

  #handleClientFinish(socket: net.Socket, record: Record<string, unknown>): void {
    const handshake = this.#pendingHandshakes.get(socket);
    if (
      !handshake ||
      !hasExactKeys(record, ["event", "connection_epoch", "proof"]) ||
      record.connection_epoch !== handshake.connectionEpoch ||
      typeof record.proof !== "string" ||
      !safeEqualSecret(
        record.proof,
        helperHmac(handshake.connectionKey, `client-finish\n${handshake.connectionEpoch}`),
      )
    ) {
      socket.destroy();
      return;
    }
    this.#pendingHandshakes.delete(socket);
    this.#socketAuthSessions.set(socket, {
      ...handshake,
      incomingSequence: 0,
      outgoingSequence: 0,
    });
    this.#writeServerPayload(socket, { event: "session-ready" });
  }

  #admitAuthenticatedHelper(socket: net.Socket): void {
    const session = this.#socketAuthSessions.get(socket);
    if (!session) {
      socket.destroy();
      return;
    }
    this.#socketPeers.set(socket, {
      bundleIdentifier: session.bundleIdentifier,
      processId: session.processId,
      processStartedAtMs: session.processStartedAtMs,
      connectionGeneration: isCallHelper(session.bundleIdentifier)
        ? ++this.#connectionGeneration
        : this.#connectionGeneration,
    });
    const deadline = this.#authDeadlineTimers.get(socket);
    if (deadline) {
      clearTimeout(deadline);
      this.#authDeadlineTimers.delete(socket);
    }
    if (isCallHelper(session.bundleIdentifier)) {
      this.#warnOnSecondCopy(socket);
      this.params.onConnect?.(session.bundleIdentifier);
    }
  }

  #warnOnSecondCopy(socket: net.Socket): void {
    const peer = this.#socketPeers.get(socket);
    if (!peer || this.#callHelperSockets().includes(socket)) {
      return;
    }
    const key = helperProcessKey(peer);
    if (this.#warnedDuplicateProcesses.has(key)) {
      return;
    }
    this.#warnedDuplicateProcesses.add(key);
    this.params.logger.warn?.(
      "[facetime] FaceTime has loaded the OpenClaw helper twice; call actions use one copy. Restart FaceTime to unload the other.",
    );
  }

  #consumeHelperEnvelope(
    socket: net.Socket,
    record: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    const session = this.#socketAuthSessions.get(socket);
    if (
      !session ||
      !hasExactKeys(record, [
        "connection_epoch",
        "sequence",
        "direction",
        "payload_json",
        "auth",
      ]) ||
      record.connection_epoch !== session.connectionEpoch ||
      record.direction !== "helper-to-server" ||
      typeof record.sequence !== "number" ||
      !Number.isSafeInteger(record.sequence) ||
      record.sequence !== session.incomingSequence + 1 ||
      typeof record.payload_json !== "string" ||
      typeof record.auth !== "string"
    ) {
      return undefined;
    }
    const expectedAuth = helperHmac(
      session.connectionKey,
      `message\nhelper-to-server\n${session.connectionEpoch}\n${record.sequence}\n${record.payload_json}`,
    );
    if (!safeEqualSecret(record.auth, expectedAuth)) {
      return undefined;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(record.payload_json);
    } catch {
      return undefined;
    }
    const payloadRecord = asRecord(payload);
    if (Object.keys(payloadRecord).length === 0) {
      return undefined;
    }
    session.incomingSequence = record.sequence;
    return payloadRecord;
  }

  #writeServerPayload(socket: net.Socket, payload: Record<string, unknown>): void {
    const session = this.#socketAuthSessions.get(socket);
    if (!session) {
      throw new FaceTimeHelperUnavailableError("FaceTime helper socket is not authenticated");
    }
    const payloadJson = JSON.stringify(payload);
    const sequence = session.outgoingSequence + 1;
    const envelope = JSON.stringify({
      connection_epoch: session.connectionEpoch,
      sequence,
      direction: "server-to-helper",
      payload_json: payloadJson,
      auth: helperHmac(
        session.connectionKey,
        `message\nserver-to-helper\n${session.connectionEpoch}\n${sequence}\n${payloadJson}`,
      ),
    });
    if (Buffer.byteLength(envelope) > MAX_FRAME_BYTES) {
      throw new Error("FaceTime helper message exceeds the frame limit");
    }
    session.outgoingSequence = sequence;
    socket.write(`${envelope}\r\n`);
  }

  async #sendAction(action: string, data: Record<string, unknown>): Promise<HelperActionResult> {
    const socket = this.#callHelperSockets()[0];
    if (!socket) {
      throw new FaceTimeHelperUnavailableError(
        "Authenticated FaceTime dialing helper is not connected to the facetime event socket",
      );
    }
    return await this.#sendActionOnSocket(socket, action, data);
  }

  async #sendActionToAll(
    action: string,
    data: Record<string, unknown>,
    timeoutMs = 5_000,
    requiredPeerProcessIds: readonly number[] = [],
  ): Promise<HelperActionResult> {
    const sockets = this.#callHelperSockets();
    if (sockets.length === 0) {
      throw new FaceTimeHelperUnavailableError(
        "FaceTime helper is not connected to the facetime event socket",
      );
    }
    const results = await Promise.allSettled(
      sockets.map((socket) => this.#sendActionOnSocket(socket, action, data, timeoutMs)),
    );
    const fulfilled = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    if (fulfilled.length > 0) {
      const fulfilledProcessIds = new Set(
        fulfilled.flatMap(({ helperPeer }) => (helperPeer ? [helperPeer.processId] : [])),
      );
      return {
        ...fulfilled[fulfilled.length - 1],
        helpersContacted: sockets.length,
        topologyGeneration: this.#connectionGeneration,
        topologyComplete:
          fulfilled.length === sockets.length &&
          requiredPeerProcessIds.every((processId) => fulfilledProcessIds.has(processId)),
        helperResults: fulfilled,
      };
    }
    const firstRejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    throw firstRejected?.reason instanceof Error
      ? firstRejected.reason
      : new Error(`FaceTime helper action failed: ${action}`);
  }

  async #sendActionOnSocket(
    socket: net.Socket,
    action: string,
    data: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<HelperActionResult> {
    if (this.#pending.size >= MAX_PENDING_ACTIONS) {
      throw new FaceTimeHelperUnavailableError("FaceTime helper action queue is full");
    }
    const transactionId = randomUUID();
    return await new Promise<HelperActionResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(transactionId);
        reject(new Error(`FaceTime helper action timed out: ${action}`));
      }, timeoutMs);
      this.#pending.set(transactionId, { resolve, reject, timeout });
      try {
        this.#writeServerPayload(socket, { action, transactionId, data });
      } catch (error) {
        clearTimeout(timeout);
        this.#pending.delete(transactionId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
