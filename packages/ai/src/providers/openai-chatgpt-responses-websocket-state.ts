import type {
  Tool as OpenAITool,
  ResponseCreateParamsStreaming,
  ResponseInput,
} from "openai/resources/responses/responses.js";
import type { AiTransportHost } from "../host.js";
import type { CodexWebSocketAuthority } from "./openai-chatgpt-responses-websocket-authority.js";

const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;
const SESSION_WEBSOCKET_MAX_AGE_MS = 55 * 60 * 1000;

export interface RequestBody {
  model: string;
  store?: boolean;
  stream?: boolean;
  instructions?: string;
  previous_response_id?: string;
  input?: ResponseInput;
  tools?: OpenAITool[];
  tool_choice?: "auto";
  parallel_tool_calls?: boolean;
  temperature?: number;
  reasoning?: { effort?: string; summary?: string | null };
  service_tier?: ResponseCreateParamsStreaming["service_tier"];
  text?: ResponseCreateParamsStreaming["text"];
  include?: string[];
  prompt_cache_key?: string;
  [key: string]: unknown;
}

type WebSocketEventType = "open" | "message" | "error" | "close";
export type WebSocketListener = (event: unknown) => void;

export interface WebSocketLike {
  readonly readyState?: number;
  close(code?: number, reason?: string): void;
  send(data: string): void;
  addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
  removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

interface CachedWebSocketContinuationState {
  lastRequestBody: RequestBody;
  lastResponseId: string;
  lastResponseItems: ResponseInput;
}

export interface CachedWebSocketConnection {
  socket: WebSocketLike;
  authority: CodexWebSocketAuthority;
  onClose: WebSocketListener;
  busy: boolean;
  createdAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  continuation?: CachedWebSocketContinuationState;
}

export interface OpenAICodexWebSocketRuntimeState {
  sessionCache: Map<string, CachedWebSocketConnection>;
  // Auto fallback survives header changes; endpoint changes and cleanup allow a new probe.
  sseFallbacks: Map<string, string>;
}

const runtimeStates = new WeakMap<AiTransportHost, OpenAICodexWebSocketRuntimeState>();
const runtimeStateReferences = new Set<WeakRef<OpenAICodexWebSocketRuntimeState>>();
const runtimeStateFinalizer = new FinalizationRegistry<WeakRef<OpenAICodexWebSocketRuntimeState>>(
  (reference) => runtimeStateReferences.delete(reference),
);

export function getOpenAICodexWebSocketRuntimeState(
  transportHost: AiTransportHost,
): OpenAICodexWebSocketRuntimeState {
  let state = runtimeStates.get(transportHost);
  if (!state) {
    state = { sessionCache: new Map(), sseFallbacks: new Map() };
    runtimeStates.set(transportHost, state);
    const reference = new WeakRef(state);
    runtimeStateReferences.add(reference);
    runtimeStateFinalizer.register(state, reference, reference);
  }
  return state;
}

export function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
  try {
    socket.close(code, reason);
  } catch {}
}

export function isWebSocketReusable(socket: WebSocketLike): boolean {
  return socket.readyState === undefined || socket.readyState === 1;
}

export function isWebSocketSessionExpired(entry: CachedWebSocketConnection): boolean {
  return Date.now() - entry.createdAt >= SESSION_WEBSOCKET_MAX_AGE_MS;
}

export function cacheWebSocketSession(
  state: OpenAICodexWebSocketRuntimeState,
  sessionId: string,
  authority: CodexWebSocketAuthority,
  socket: WebSocketLike,
): CachedWebSocketConnection {
  const entry: CachedWebSocketConnection = {
    socket,
    authority,
    busy: true,
    createdAt: Date.now(),
    onClose: () => {
      if (!entry.busy) {
        deleteOwnedWebSocketSession(state, sessionId, entry);
      }
    },
  };
  socket.addEventListener("close", entry.onClose);
  state.sessionCache.set(sessionId, entry);
  return entry;
}

export function deleteOwnedWebSocketSession(
  state: OpenAICodexWebSocketRuntimeState,
  sessionId: string,
  entry: CachedWebSocketConnection,
): void {
  if (state.sessionCache.get(sessionId) === entry) {
    state.sessionCache.delete(sessionId);
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    entry.continuation = undefined;
    entry.socket.removeEventListener("close", entry.onClose);
  }
}

export function scheduleSessionWebSocketExpiry(
  state: OpenAICodexWebSocketRuntimeState,
  sessionId: string,
  entry: CachedWebSocketConnection,
): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
  }
  entry.idleTimer = entry.authority.transportHost.runInDetachedAsyncContext(() =>
    setTimeout(() => {
      if (entry.busy) {
        return;
      }
      deleteOwnedWebSocketSession(state, sessionId, entry);
      closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
    }, SESSION_WEBSOCKET_CACHE_TTL_MS),
  );
}

function closeRuntimeState(state: OpenAICodexWebSocketRuntimeState, sessionId?: string): void {
  const closeEntry = (key: string, entry: CachedWebSocketConnection) => {
    deleteOwnedWebSocketSession(state, key, entry);
    closeWebSocketSilently(entry.socket, 1000, "debug_close");
  };
  if (sessionId) {
    state.sseFallbacks.delete(sessionId);
    const entry = state.sessionCache.get(sessionId);
    if (entry) {
      closeEntry(sessionId, entry);
    }
    return;
  }
  for (const [key, entry] of state.sessionCache) {
    closeEntry(key, entry);
  }
  state.sseFallbacks.clear();
}

export function closeOpenAICodexWebSocketState(
  transportHost: AiTransportHost,
  sessionId?: string,
): void {
  const state = runtimeStates.get(transportHost);
  if (state) {
    closeRuntimeState(state, sessionId);
  }
}

export function closeAllOpenAICodexWebSocketStates(sessionId?: string): void {
  for (const reference of runtimeStateReferences) {
    const state = reference.deref();
    if (!state) {
      runtimeStateReferences.delete(reference);
      continue;
    }
    closeRuntimeState(state, sessionId);
  }
}
