import type { GuardedFetchResult } from "../infra/net/fetch-guard.js";

export const LOCAL_SERVICE_RECONCILE_FETCH = Symbol.for("openclaw.localServiceReconcileFetch");

export const LOCAL_SERVICE_ORIGIN_HEADERS = Symbol.for("openclaw.localServiceOriginHeaders");

export function withOriginBoundLocalServiceHeaders<T extends { headers?: HeadersInit }>(target: T) {
  const { headers, ...request } = target;
  return { ...request, headers: undefined, [LOCAL_SERVICE_ORIGIN_HEADERS]: new Headers(headers) };
}

export type LocalServiceReconcileFetch = (request: {
  url: string;
  timeoutMs: number;
  auditContext: string;
  body?: string;
}) => Promise<GuardedFetchResult>;

export type ProviderLocalServiceReconcileContext = {
  baseUrl: string;
  signal?: AbortSignal;
};

export type ProviderLocalServiceReconciler = (
  ctx: ProviderLocalServiceReconcileContext,
) => Promise<void>;

const MODEL_PROVIDER_LOCAL_SERVICE_RECONCILER_SYMBOL = Symbol.for(
  "openclaw.modelProviderLocalServiceReconciler",
);

type ModelWithProviderLocalServiceReconciler = {
  [MODEL_PROVIDER_LOCAL_SERVICE_RECONCILER_SYMBOL]?: ProviderLocalServiceReconciler;
};

export function attachModelProviderLocalServiceReconciler<TModel extends object>(
  model: TModel,
  reconcile: ProviderLocalServiceReconciler | undefined,
): TModel {
  return { ...model, [MODEL_PROVIDER_LOCAL_SERVICE_RECONCILER_SYMBOL]: reconcile };
}

export function getModelProviderLocalServiceReconciler(
  model: object,
): ProviderLocalServiceReconciler | undefined {
  // SAFETY: only the attach helper writes this optional symbol; absent carriers read as undefined.
  return (model as ModelWithProviderLocalServiceReconciler)[
    MODEL_PROVIDER_LOCAL_SERVICE_RECONCILER_SYMBOL
  ];
}
