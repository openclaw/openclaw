/**
 * Minimal browser route HTTP types.
 *
 * Keeps route modules decoupled from Express-specific request/response types so
 * the same handlers can run through HTTP and in-process dispatch.
 */
import type { ResolvedBrowserProfile } from "../config.js";

export type BrowserRequest = {
  registeredPath?: string;
  panelSessionKey?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  /**
   * Optional abort signal for in-process dispatch. This lets callers enforce
   * timeouts and (where supported) cancel long-running operations.
   */
  signal?: AbortSignal;
  /** Gateway authority, including invalidation before transport retirement; independent of request timeout. */
  requester?: {
    connId?: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    /** Set by the Gateway only for the operator's own Control UI connection, never from params. */
    operatorUi?: true;
  };
  /** In-process owner assertion rerun after profile admission and before tab actions. */
  assertCurrent?: (profile?: ResolvedBrowserProfile) => void | Promise<void>;
  /** Resource identity survives the RPC; each viewer separately owns its original actor borrow. */
  screencastAuthority?: {
    signal: AbortSignal;
    assertCurrent: () => void;
    retainRequester: () => { signal: AbortSignal; isCurrent: () => boolean; release: () => void };
  };
};

export type BrowserResponse = {
  status: (code: number) => BrowserResponse;
  json: (body: unknown) => void;
};

type BrowserRouteHandler = (req: BrowserRequest, res: BrowserResponse) => void | Promise<void>;

export type BrowserRouteRegistrar = {
  get(path: string, handler: BrowserRouteHandler): void;
  post(path: string, handler: BrowserRouteHandler): void;
  delete(path: string, handler: BrowserRouteHandler): void;
};
