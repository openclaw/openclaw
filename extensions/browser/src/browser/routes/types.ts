import type { ResolvedBrowserProfile } from "../config.js";

export type BrowserRequest = {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
  requester?: {
    connId?: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    operatorUi?: true;
  };
  assertCurrent?: (profile?: ResolvedBrowserProfile) => void | Promise<void>;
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
