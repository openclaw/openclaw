const SYSTEM_PROMPT_ROUTE_PARTS = [
  "provider",
  "model",
  "api",
  "baseUrl",
  "inHistorySystemUpdates",
  "personalProfile",
  "harness",
  "surface",
  "wireModel",
] as const;
type SystemPromptRoutePart = (typeof SYSTEM_PROMPT_ROUTE_PARTS)[number];
type SystemPromptRestartReason =
  | "new"
  | "history"
  | "model-change"
  | `route:${SystemPromptRoutePart}`;
export type SystemPromptSeriesStatus = "pinned" | `restarted:${SystemPromptRestartReason}`;

/** One owner for the series key layout; saved checkpoints compare these exact bytes. */
export function buildSystemPromptRouteKey(
  route: Partial<Record<SystemPromptRoutePart, string | boolean | undefined>>,
): string {
  const parts = SYSTEM_PROMPT_ROUTE_PARTS.map((part) => route[part]);
  if (route.wireModel === undefined || route.wireModel === route.model) {
    parts.pop();
  }
  return JSON.stringify(parts);
}

type SystemPromptRoute = Partial<Record<SystemPromptRoutePart, unknown>>;

export function parseSystemPromptRouteKey(routeKey: unknown): SystemPromptRoute | undefined {
  if (typeof routeKey !== "string") {
    return undefined;
  }
  let parts: unknown;
  try {
    parts = JSON.parse(routeKey);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts)) {
    return undefined;
  }
  const route: SystemPromptRoute = {};
  SYSTEM_PROMPT_ROUTE_PARTS.forEach((part, index) => {
    route[part] = parts[index];
  });
  route.wireModel ??= route.model;
  return route;
}

export type ActivePromptModel = {
  provider: string;
  modelId: string;
  model: { id?: string; api: string; baseUrl?: string };
};

export function matchesSystemPromptModel(
  route: SystemPromptRoute,
  active: ActivePromptModel,
): boolean {
  return (
    route.provider === active.provider &&
    route.model === active.modelId &&
    route.wireModel === (active.model.id ?? active.modelId) &&
    route.api === active.model.api &&
    route.baseUrl === (active.model.baseUrl ?? null)
  );
}

export function changedPromptRoutePart(
  previous: unknown,
  current: string,
): SystemPromptRestartReason {
  const before = parseSystemPromptRouteKey(previous);
  const after = parseSystemPromptRouteKey(current);
  const part =
    before && after
      ? SYSTEM_PROMPT_ROUTE_PARTS.find((name) => before[name] !== after[name])
      : undefined;
  return part ? `route:${part}` : "new";
}
