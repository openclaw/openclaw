import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Browser, BrowserContext } from "playwright-core";

export type FenceHttpCredentials = { username: string; password: string };
type AuthEntry = { creds: FenceHttpCredentials; bcId?: string };
type AuthChallenge = { source?: string; origin?: string };
type AuthEvent = { requestId: string; frameId?: string; authChallenge?: AuthChallenge };
type AuthReply =
  | { response: "Default" | "CancelAuth" }
  | { response: "ProvideCredentials"; username: string; password: string };
type AuthParams = { requestId: string; authChallengeResponse: AuthReply };
type AuthTarget = {
  events: Record<"on" | "off", (e: "Fetch.authRequired", l: (ev: AuthEvent) => void) => unknown>;
  send: (m: "Fetch.continueWithAuth", p: AuthParams) => Promise<unknown>;
};
type ResolveCtx = (f?: string) => BrowserContext | undefined | Promise<BrowserContext | undefined>;
type CredTx = {
  getPrevious: () => FenceHttpCredentials | undefined;
  setFence: (credentials: FenceHttpCredentials | null, bcId?: string) => Promise<void>;
};

const relays = new WeakSet<Browser>();
const scopes = new WeakMap<Browser, object>();
const targetBcMaps = new WeakMap<Browser, Map<string, string>>();
const browserScopes = new WeakMap<Browser, Set<object>>();
const credsMap = new WeakMap<object, AuthEntry>();
const listeners = new WeakMap<object, Set<() => Promise<unknown>>>();
const queues = new WeakMap<object, Promise<void>>();
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const rec = (v: unknown) => (isRecord(v) ? v : undefined);
const bOf = <T>(ctx: BrowserContext, fn: (b: Browser) => T): T | undefined => {
  const b = ctx.browser?.();
  return b ? fn(b) : undefined;
};
const scopeOf = (ctx: BrowserContext): object => bOf(ctx, (b) => scopes.get(b)) ?? ctx;
const clone = (c?: FenceHttpCredentials) => (c ? { ...c } : undefined);
const store = (ctx: BrowserContext, s: object, entry?: AuthEntry | null) => {
  if (!entry) {
    credsMap.delete(s);
    return;
  }
  credsMap.set(s, { creds: { ...entry.creds }, bcId: entry.bcId });
  bOf(ctx, (b) => browserScopes.set(b, (browserScopes.get(b) ?? new Set<object>()).add(s)));
};
const notify = (s: object) =>
  Promise.allSettled([...(listeners.get(s) ?? [])].map((fn) => Promise.resolve().then(fn)));
const isBcAuthorized = (browser: Browser | undefined, bcId: string): boolean =>
  [...(browser ? (browserScopes.get(browser) ?? []) : [])].some((s) => {
    const entry = credsMap.get(s);
    return Boolean(entry && (!entry.bcId || entry.bcId === bcId));
  });

export function createCdpContextGuard() {
  const [sessionBc, targetBc] = [new Map<string, string>(), new Map<string, string>()];
  let bound: Browser | undefined;
  return {
    bind: (b: Browser) => {
      bound = b;
      targetBcMaps.set(b, targetBc);
    },
    clear: () => {
      sessionBc.clear();
      targetBc.clear();
    },
    observe: (method?: string, params?: Record<string, unknown>) => {
      const sid = str(params?.sessionId);
      if (method === "Target.attachedToTarget") {
        const info = rec(params?.targetInfo);
        const [bc, tid] = [str(info?.browserContextId), str(info?.targetId)];
        if (bc && sid) {
          sessionBc.set(sid, bc);
        }
        if (bc && tid) {
          targetBc.set(tid, bc);
        }
      } else if (method === "Target.detachedFromTarget") {
        sessionBc.delete(sid ?? "");
      } else if (method === "Target.targetDestroyed") {
        targetBc.delete(str(params?.targetId) ?? "");
      }
    },
    guardSend: (cmd: Record<string, unknown>, sid: string | undefined, outgoing: object) => {
      const bc = cmd.method === "Fetch.continueWithAuth" && sid ? sessionBc.get(sid) : undefined;
      const params = bc ? rec(cmd.params) : undefined;
      const auth = rec(params?.authChallengeResponse);
      return bc && auth?.response === "ProvideCredentials" && !isBcAuthorized(bound, bc)
        ? { ...cmd, params: { ...params, authChallengeResponse: { response: "Default" } } }
        : outgoing;
    },
  };
}
export function markRelayBrowser(browser: Browser, scope?: object): void {
  relays.add(browser);
  if (scope) {
    scopes.set(browser, scope);
  }
}
export async function resolveTargetBcId(
  ctx: BrowserContext,
  targetId: string | undefined,
  fallbackId: () => Promise<string | null>,
): Promise<string | undefined> {
  const map = bOf(ctx, (b) => targetBcMaps.get(b));
  const get = (id?: string | null) => map?.get(id?.split(":").at(-1) ?? "");
  return map ? (get(targetId) ?? get(await fallbackId())) : undefined;
}
export const usesExtensionRelay = (ctx: BrowserContext) => Boolean(bOf(ctx, (b) => relays.has(b)));
export const getFenceHttpCredentials = (ctx: BrowserContext) =>
  clone(credsMap.get(scopeOf(ctx))?.creds);
export const getAllowedBrowserContextId = (ctx: BrowserContext) => credsMap.get(scopeOf(ctx))?.bcId;
export const hasFenceHttpCredentials = (ctx: BrowserContext) => credsMap.has(scopeOf(ctx));
export function onChange(ctx: BrowserContext, sync: () => Promise<unknown>): () => void {
  const scope = scopeOf(ctx);
  const set = listeners.get(scope) ?? new Set<() => Promise<unknown>>();
  listeners.set(scope, set.add(sync));
  return () => {
    set.delete(sync);
    if (set.size === 0 && listeners.get(scope) === set) {
      listeners.delete(scope);
    }
  };
}
export function throwIfRejected(results: PromiseSettledResult<unknown>[], message: string): void {
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => (r.reason instanceof Error ? r.reason : new Error(String(r.reason))));
  if (errors[0]) {
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, message);
  }
}
export async function enqueue(key: object, op: () => Promise<void>): Promise<void> {
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(op);
  const tail = run
    .catch(() => {})
    .finally(() => {
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    });
  queues.set(key, tail);
  await run;
}
export function updateHttpCredentialsTransaction(
  ctx: BrowserContext,
  run: (tx: CredTx) => Promise<void>,
): Promise<void> {
  const scope = scopeOf(ctx);
  return enqueue(scope, () =>
    run({
      getPrevious: () => clone(credsMap.get(scope)?.creds),
      setFence: async (creds, bcId) => {
        const prior = credsMap.get(scope);
        store(ctx, scope, creds ? { creds, bcId } : null);
        const results = await notify(scope);
        if (results.some((r) => r.status === "rejected")) {
          if (creds !== null) {
            store(ctx, scope, prior);
            await notify(scope);
          }
          throwIfRejected(results, "Failed to update browser HTTP auth interception");
        }
      },
    }),
  );
}
export const setFenceHttpCredentials = (
  ctx: BrowserContext,
  creds: FenceHttpCredentials | null,
  bcId?: string,
) => updateHttpCredentialsTransaction(ctx, ({ setFence }) => setFence(creds, bcId));

export function answer(resolveContext: ResolveCtx, target: AuthTarget): () => void {
  const answered = new Set<string>();
  let active = true;
  const respond = (event: AuthEvent, ctx?: BrowserContext) => {
    if (!active) {
      return;
    }
    const creds = ctx ? credsMap.get(scopeOf(ctx))?.creds : undefined;
    const key = `${event.requestId}\0${event.authChallenge?.origin ?? ""}`;
    let reply: AuthReply = { response: "Default" };
    if (creds && event.authChallenge?.source !== "Proxy") {
      reply = answered.has(key)
        ? { response: "CancelAuth" }
        : { response: "ProvideCredentials", ...creds };
      answered.add(key);
      if (answered.size > 256) {
        answered.delete(answered.values().next().value ?? "");
      }
    }
    const params = { requestId: event.requestId, authChallengeResponse: reply };
    void target.send("Fetch.continueWithAuth", params).catch(() => {});
  };
  const onAuth = (event: AuthEvent) => {
    try {
      const resolved = resolveContext(event.frameId);
      if (resolved instanceof Promise) {
        void resolved.then(
          (ctx) => respond(event, ctx),
          () => respond(event),
        );
      } else {
        respond(event, resolved);
      }
    } catch {
      respond(event);
    }
  };
  target.events.on("Fetch.authRequired", onAuth);
  return () => {
    active = false;
    target.events.off("Fetch.authRequired", onAuth);
  };
}
