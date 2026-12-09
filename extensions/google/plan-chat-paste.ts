import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ProviderAuthFailure } from "openclaw/plugin-sdk/provider-auth";
import { parseOAuthAuthorizationInput } from "openclaw/plugin-sdk/provider-oauth-runtime";

const CALLBACK_RE =
  /(?:https?:\/\/)?127\.0\.0\.1:\d+\/oauth2callback(?:\?[^\s<>"'`\u201d\u2019]*)?/g;
const HIDDEN_RE = /\[Google sign-in address hidden(?: · ([A-Za-z0-9_-]{16,128}))?\]/;
const GROUP_RE = /:(?:group|channel|forum|supergroup|topic|room|space):/i;
type Waiter = {
  signInUrl: string;
  allowMainSessionWrite: boolean;
  resolve: (code: string) => void;
};
type Registry = {
  waiters: Map<string, Waiter>;
  captured: Map<string, { callback: string; at: number }>;
  delivered: Map<string, number>;
};
// Provider activation and Gateway hooks may load separate module instances.
const KEY = Symbol.for("openclaw.google.planChatPaste");
function registry(): Registry {
  return resolveGlobalSingleton<Registry>(KEY, () => ({
    waiters: new Map(),
    captured: new Map(),
    delivered: new Map(),
  }));
}
function callbackState(callback: string) {
  const state = URL.parse(callback, "http://127.0.0.1")?.searchParams.get("state");
  return state && /^[A-Za-z0-9_-]{16,128}$/.test(state) ? state : undefined;
}
function placeholder(callback: string) {
  const state = callbackState(callback);
  return state && (registry().waiters.has(state) || registry().delivered.has(state))
    ? `[Google sign-in address hidden · ${state}]`
    : callback;
}
function findCallback(text: string) {
  const callbacks = [...text.matchAll(CALLBACK_RE)].map(([callback]) => callback);
  return (
    callbacks.find((callback) => registry().waiters.has(callbackState(callback) ?? "")) ??
    callbacks.find((callback) => {
      const state = callbackState(callback);
      return state && (registry().delivered.has(state) || registry().captured.has(state));
    })
  );
}
function takeCapture(state: string) {
  const { captured } = registry();
  const entry = captured.get(state);
  captured.delete(state);
  return entry && Date.now() - entry.at < 2 * 60_000 ? entry.callback : undefined;
}
function complete(callback: string, state: string, waiter: Waiter) {
  const input = callback.startsWith("127.") ? `http://${callback}` : callback;
  const { code } = parseOAuthAuthorizationInput(input, { state, signInUrl: waiter.signInUrl });
  const { delivered } = registry();
  for (const [old, at] of delivered) {
    if (Date.now() - at > 15 * 60_000) {
      delivered.delete(old);
    }
  }
  delivered.set(state, Date.now());
  waiter.resolve(code);
}

export function waitForGooglePlanChatPaste(params: {
  state: string;
  signInUrl: string;
  allowMainSessionWrite: boolean;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<string> {
  let resolve!: (code: string) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<string>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  const cleanup = () => {
    clearTimeout(timer);
    params.signal.removeEventListener("abort", abort);
    registry().waiters.delete(params.state);
    registry().captured.delete(params.state);
  };
  const abort = () => {
    cleanup();
    reject(params.signal.reason);
  };
  const timer = setTimeout(() => {
    cleanup();
    reject(new ProviderAuthFailure("timed_out"));
  }, params.timeoutMs);
  registry().waiters.set(params.state, {
    signInUrl: params.signInUrl,
    allowMainSessionWrite: params.allowMainSessionWrite,
    resolve: (code) => {
      cleanup();
      resolve(code);
    },
  });
  params.signal.addEventListener("abort", abort, { once: true });
  if (params.signal.aborted) {
    abort();
  }
  return promise;
}

export function registerGooglePlanChatPaste(api: OpenClawPluginApi) {
  api.on("before_message_write", (event, ctx) => {
    if (event.message.role !== "user") {
      return undefined;
    }
    const { message } = event;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    const callback = findCallback(text);
    if (!callback) {
      return undefined;
    }
    const state = callbackState(callback);
    if (!state || (!registry().waiters.has(state) && !registry().delivered.has(state))) {
      return undefined;
    }
    const waiter = state ? registry().waiters.get(state) : undefined;
    const sessionKey = event.sessionKey ?? ctx.sessionKey;
    const privateSession =
      sessionKey &&
      !GROUP_RE.test(sessionKey) &&
      (waiter?.allowMainSessionWrite !== false || !/^(?:agent:[^:]+:)?main$/i.test(sessionKey));
    if (state && waiter) {
      try {
        if (privateSession) {
          complete(callback, state, waiter);
        } else {
          throw new Error("Wait for dispatch to establish the chat type");
        }
      } catch {
        const { captured } = registry();
        for (const [old, entry] of captured) {
          if (Date.now() - entry.at > 2 * 60_000) {
            captured.delete(old);
          }
        }
        captured.set(state, { callback, at: Date.now() });
      }
    }
    // Only this module's sign-in addresses are secrets; unrelated examples remain ordinary chat.
    const content =
      typeof message.content === "string"
        ? message.content.replace(CALLBACK_RE, placeholder)
        : message.content.map((part) =>
            part.type === "text"
              ? { ...part, text: part.text.replace(CALLBACK_RE, placeholder) }
              : part,
          );
    return { message: { ...message, content } };
  });
  api.on("before_dispatch", (event, ctx) => {
    const text = event.content.trim();
    const callback = findCallback(text);
    const raw = callback ?? text.match(/https:\/\/accounts\.google\.com\/\S+/)?.[0];
    const hidden = text.match(HIDDEN_RE);
    const state = hidden?.[1] ?? (raw ? callbackState(raw) : undefined);
    if (
      !state ||
      (!registry().waiters.has(state) &&
        !registry().delivered.has(state) &&
        !registry().captured.has(state))
    ) {
      return undefined;
    }
    const sessionKey = event.sessionKey ?? ctx.sessionKey;
    if (event.isGroup || (sessionKey && GROUP_RE.test(sessionKey))) {
      if (state) {
        takeCapture(state);
      }
      return { handled: true, text: "Send the address in a private chat with me, not in a group." };
    }
    if (state && registry().delivered.delete(state)) {
      takeCapture(state);
      return { handled: true, text: "Got it. Finishing Google sign-in…" };
    }
    const waiter = state ? registry().waiters.get(state) : undefined;
    if (!waiter) {
      takeCapture(state);
      return {
        handled: true,
        text: "No Google sign-in is waiting for this address. Start Google sign-in again.",
      };
    }
    try {
      complete(takeCapture(state) ?? raw ?? "", state, waiter);
      return { handled: true, text: "Got it. Finishing Google sign-in…" };
    } catch (error) {
      return {
        handled: true,
        text: error instanceof Error ? error.message : "That is not a Google sign-in address.",
      };
    }
  });
}
