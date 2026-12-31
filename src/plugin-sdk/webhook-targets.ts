import type { IncomingMessage, ServerResponse } from "node:http";
import { canonicalizePathVariant } from "../gateway/security-path.js";
import { normalizePluginHttpPath } from "../plugins/http-path.js";
import { registerPluginHttpRoute as registerRoute } from "../plugins/http-registry.js";
import { beginWebhookRequestPipelineOrReject } from "./webhook-request-guards.js";

export type RegisteredWebhookTarget<T> = {
  target: T;
  unregister: () => void;
};

export type RegisterWebhookTargetOptions<T extends { path: string }> = {
  onFirstPathTarget?: (params: { path: string; target: T }) => void | (() => void);
  onLastPathTargetRemoved?: (params: { path: string }) => void;
};

type RegisterPluginHttpRouteParams = Parameters<typeof registerRoute>[0];

export function registerPluginHttpRoute(params: RegisterPluginHttpRouteParams): () => void {
  return registerRoute(params);
}

export function normalizeWebhookPath(raw: string): string {
  const path = normalizePluginHttpPath(raw.trim()) ?? "/";
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

export function canonicalizeWebhookRouteKey(raw: string): string {
  return canonicalizePathVariant(normalizeWebhookPath(raw));
}

export function resolveWebhookPath(params: {
  webhookPath?: string;
  webhookUrl?: string;
  defaultPath?: string | null;
}): string | null {
  const trimmedPath = params.webhookPath?.trim();
  if (trimmedPath) {
    return normalizeWebhookPath(trimmedPath);
  }
  if (params.webhookUrl?.trim()) {
    const url = URL.parse(params.webhookUrl);
    return url ? normalizeWebhookPath(url.pathname || "/") : null;
  }
  return params.defaultPath ?? null;
}

export type RegisterWebhookPluginRouteOptions = Omit<
  RegisterPluginHttpRouteParams,
  "path" | "fallbackPath"
>;

export function registerWebhookTargetWithPluginRoute<T extends { path: string }>(params: {
  targetsByPath: Map<string, T[]>;
  target: T;
  route: RegisterWebhookPluginRouteOptions;
  onLastPathTargetRemoved?: RegisterWebhookTargetOptions<T>["onLastPathTargetRemoved"];
}): RegisteredWebhookTarget<T> {
  const canonicalTarget = {
    ...params.target,
    path: canonicalizeWebhookRouteKey(params.target.path),
  };
  return registerWebhookTarget(params.targetsByPath, canonicalTarget, {
    onFirstPathTarget: ({ path }) =>
      registerRoute(
        {
          ...params.route,
          path,
          replaceExisting: params.route.replaceExisting ?? true,
        },
        "webhook-targets",
      ),
    onLastPathTargetRemoved: params.onLastPathTargetRemoved,
  });
}

const pathTeardownByTargetMap = new WeakMap<object, Map<string, () => void>>();

function getPathTeardownMap<T>(targetsByPath: Map<string, T[]>): Map<string, () => void> {
  let teardowns = pathTeardownByTargetMap.get(targetsByPath);
  if (!teardowns) {
    pathTeardownByTargetMap.set(targetsByPath, (teardowns = new Map()));
  }
  return teardowns;
}

export function registerWebhookTarget<T extends { path: string }>(
  targetsByPath: Map<string, T[]>,
  target: T,
  opts?: RegisterWebhookTargetOptions<T>,
): RegisteredWebhookTarget<T> {
  const key = normalizeWebhookPath(target.path);
  const normalizedTarget = { ...target, path: key };
  const existing = targetsByPath.get(key) ?? [];

  if (existing.length === 0) {
    const onFirstPathResult = opts?.onFirstPathTarget?.({
      path: key,
      target: normalizedTarget,
    });
    if (typeof onFirstPathResult === "function") {
      getPathTeardownMap(targetsByPath).set(key, onFirstPathResult);
    }
  }

  targetsByPath.set(key, [...existing, normalizedTarget]);

  let isActive = true;
  const unregister = () => {
    if (!isActive) {
      return;
    }
    isActive = false;

    const updated = (targetsByPath.get(key) ?? []).filter((entry) => entry !== normalizedTarget);
    if (updated.length > 0) {
      targetsByPath.set(key, updated);
      return;
    }
    targetsByPath.delete(key);

    const teardowns = pathTeardownByTargetMap.get(targetsByPath);
    const teardown = teardowns?.get(key);
    teardowns?.delete(key);
    teardown?.();
    opts?.onLastPathTargetRemoved?.({ path: key });
  };
  return { target: normalizedTarget, unregister };
}

export function resolveWebhookTargets<T>(
  req: IncomingMessage,
  targetsByPath: Map<string, T[]>,
): { path: string; targets: T[] } | null {
  const url = new URL(req.url ?? "/", "http://localhost");
  const normalizedPath = normalizeWebhookPath(url.pathname);
  const normalizedTargets = targetsByPath.get(normalizedPath);
  if (normalizedTargets && normalizedTargets.length > 0) {
    return { path: normalizedPath, targets: normalizedTargets };
  }
  const path = canonicalizeWebhookRouteKey(normalizedPath);
  const targets = path === normalizedPath ? undefined : targetsByPath.get(path);
  if (!targets || targets.length === 0) {
    return null;
  }
  return { path, targets };
}

export async function withResolvedWebhookRequestPipeline<T>(
  params: Omit<Parameters<typeof beginWebhookRequestPipelineOrReject>[0], "inFlightKey"> & {
    targetsByPath: Map<string, T[]>;
    inFlightKey?: string | ((args: { req: IncomingMessage; path: string; targets: T[] }) => string);
    handle: (args: { path: string; targets: T[] }) => Promise<boolean | void> | boolean | void;
  },
): Promise<boolean> {
  const resolved = resolveWebhookTargets(params.req, params.targetsByPath);
  if (!resolved) {
    return false;
  }

  const inFlightKey =
    typeof params.inFlightKey === "function"
      ? params.inFlightKey({ req: params.req, path: resolved.path, targets: resolved.targets })
      : (params.inFlightKey ?? `${resolved.path}:${params.req.socket?.remoteAddress ?? "unknown"}`);
  const requestLifecycle = beginWebhookRequestPipelineOrReject({
    ...params,
    inFlightKey,
  });
  if (!requestLifecycle.ok) {
    return true;
  }

  try {
    await params.handle(resolved);
    return true;
  } finally {
    requestLifecycle.release();
  }
}

export type WebhookTargetMatchResult<T> =
  | { kind: "none" }
  | { kind: "single"; target: T }
  | { kind: "ambiguous" };

export function resolveSingleWebhookTarget<T>(
  targets: readonly T[],
  isMatch: (target: T) => boolean,
): WebhookTargetMatchResult<T> {
  let match: WebhookTargetMatchResult<T> = { kind: "none" };
  for (const target of targets) {
    if (!isMatch(target)) {
      continue;
    }
    if (match.kind === "single") {
      return { kind: "ambiguous" };
    }
    match = { kind: "single", target };
  }
  return match;
}

export async function resolveSingleWebhookTargetAsync<T>(
  targets: readonly T[],
  isMatch: (target: T) => Promise<boolean>,
): Promise<WebhookTargetMatchResult<T>> {
  let match: WebhookTargetMatchResult<T> = { kind: "none" };
  for (const target of targets) {
    if (!(await isMatch(target))) {
      continue;
    }
    if (match.kind === "single") {
      return { kind: "ambiguous" };
    }
    match = { kind: "single", target };
  }
  return match;
}

type WebhookAuthResponseOptions = {
  res: ServerResponse;
  unauthorizedStatusCode?: number;
  unauthorizedMessage?: string;
  ambiguousStatusCode?: number;
  ambiguousMessage?: string;
};

type WebhookTargetAuthOptions<T, MatchResult> = WebhookAuthResponseOptions & {
  targets: readonly T[];
  isMatch: (target: T) => MatchResult;
};

export async function resolveWebhookTargetWithAuthOrReject<T>(
  params: WebhookTargetAuthOptions<T, boolean | Promise<boolean>>,
): Promise<T | null> {
  const match = await resolveSingleWebhookTargetAsync(params.targets, async (target) =>
    params.isMatch(target),
  );
  return resolveWebhookTargetMatchOrReject(params, match);
}

export function resolveWebhookTargetWithAuthOrRejectSync<T>(
  params: WebhookTargetAuthOptions<T, boolean>,
): T | null {
  const match = resolveSingleWebhookTarget(params.targets, params.isMatch);
  return resolveWebhookTargetMatchOrReject(params, match);
}

function resolveWebhookTargetMatchOrReject<T>(
  params: WebhookAuthResponseOptions,
  match: WebhookTargetMatchResult<T>,
): T | null {
  if (match.kind === "single") {
    return match.target;
  }
  if (match.kind === "ambiguous") {
    params.res.statusCode = params.ambiguousStatusCode ?? 401;
    params.res.end(params.ambiguousMessage ?? "ambiguous webhook target");
    return null;
  }
  params.res.statusCode = params.unauthorizedStatusCode ?? 401;
  params.res.end(params.unauthorizedMessage ?? "unauthorized");
  return null;
}

export function rejectNonPostWebhookRequest(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === "POST") {
    return false;
  }
  res.statusCode = 405;
  res.setHeader("Allow", "POST");
  res.end("Method Not Allowed");
  return true;
}
