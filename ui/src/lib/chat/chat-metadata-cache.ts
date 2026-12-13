import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ChatMetadataParams,
  CommandsListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelCatalogResult } from "../../api/types.ts";
import {
  clearModelCatalogCache,
  invalidateModelCatalogCache,
  type ModelCatalogInvalidation,
} from "../model-catalog-cache.ts";
import { readSessionChangedEvent } from "../sessions/reconcile.ts";
import type { UiSessionDefaultsHost } from "../sessions/session-key.ts";

export type ChatMetadataResult = CommandsListResult & {
  revision?: string;
  requiredWorkerInferenceProfileId?: string;
};
export type ChatMetadataResponse =
  | (Partial<ChatMetadataResult> &
      Partial<Pick<ModelCatalogResult, "models" | "accountSelection" | "modelSelectionPolicy">>)
  | { revision: string; unchanged: true };

export type ChatMetadataUpdate =
  | {
      type: "invalidated";
      scope: "session" | "full";
      refreshSessionFacts: boolean;
      retireCatalog?: boolean;
    }
  | { type: "loading" }
  | { type: "result"; result: ChatMetadataResult }
  | { type: "error"; error: unknown };
export type ChatMetadataPublication = {
  isCurrent: () => boolean;
  publish: (result: ChatMetadataResponse) => ChatMetadataResult;
  fail: (error: unknown) => void;
};
export type ChatMetadataRequest = {
  controller: AbortController;
  promise: Promise<ChatMetadataResult>;
  publication: ChatMetadataPublication;
  revalidation: boolean;
  start: () => void;
};
export type ChatMetadataRefresh = {
  catalog: Promise<ModelCatalogResult | undefined>;
  completed: Promise<void>;
  isCurrent: () => boolean;
};
export type ChatMetadataRefreshRecord = ChatMetadataRefresh & {
  controller: AbortController;
  phase: "waiting" | "admitted" | "inactive";
  revision: number;
  catalogRevision: number;
  metadataRequired: boolean;
  revalidateMetadata?: () => boolean;
  start: () => void;
};
export type ChatMetadataEntry = {
  scope: ChatMetadataParams;
  catalogController: AbortController;
  result?: ChatMetadataResult;
  invalidated?: boolean;
  activeRequest?: ChatMetadataRequest;
  queuedRequest?: ChatMetadataRequest;
  writer?: object;
  refreshRevision: number;
  refreshAfter?: number;
  catalogRevision: number;
  refresh?: ChatMetadataRefreshRecord;
  listeners: Map<(update: ChatMetadataUpdate) => void, () => boolean>;
  release: () => void;
};

export type ChatMetadataInvalidation = {
  sessionOnly?: boolean;
  refreshSessionFacts?: boolean;
  retireCatalog?: boolean;
  matchesCatalog?: (scope: ChatMetadataParams) => boolean;
  commandsChanged?: boolean;
  delayMs?: number;
};

export const chatMetadataCache = new WeakMap<
  GatewayBrowserClient,
  {
    entries: Map<string, ChatMetadataEntry>;
    invalidate: (
      scope?: ChatMetadataParams,
      sessionDefaults?: UiSessionDefaultsHost,
      options?: ChatMetadataInvalidation,
    ) => void;
  }
>();

export function invalidateChatMetadataStore(
  client: GatewayBrowserClient,
  scope?: ChatMetadataParams,
  sessionDefaults?: UiSessionDefaultsHost,
  catalogInvalidation: ModelCatalogInvalidation | "preserve" = "refresh",
  {
    commandsChanged = true,
    refreshSessionFacts,
  }: Pick<ChatMetadataInvalidation, "commandsChanged" | "refreshSessionFacts"> = {},
): void {
  // Catalog readers share this lifecycle; retire their copies before metadata listeners reload.
  let matchesCatalog: ChatMetadataInvalidation["matchesCatalog"];
  if (catalogInvalidation === "clear") {
    clearModelCatalogCache(client, { requireSnapshot: true });
  } else if (catalogInvalidation === "pending") {
    matchesCatalog = invalidateModelCatalogCache(
      client,
      { ...scope, pendingOnly: true },
      sessionDefaults,
    );
  } else if (catalogInvalidation === "refresh") {
    invalidateModelCatalogCache(client, { ...scope, catalogChanged: true }, sessionDefaults);
  }
  chatMetadataCache.get(client)?.invalidate(scope, sessionDefaults, {
    commandsChanged,
    refreshSessionFacts,
    matchesCatalog: commandsChanged ? undefined : matchesCatalog,
    retireCatalog: catalogInvalidation === "clear",
  });
}

export function invalidateChatMetadataForSessionEvent(
  client: GatewayBrowserClient,
  payload: unknown,
  sessionDefaults: UiSessionDefaultsHost,
): void {
  const source = asNullableRecord(payload);
  const changed = readSessionChangedEvent(source);
  const reason = source?.reason;
  const catalogChanged = source?.catalogChanged === true;
  if (!changed && (reason === "delete" || (reason === "cron-bindings-loaded" && !catalogChanged))) {
    return;
  }
  const session = asNullableRecord(source?.session);
  const agent = session?.agentId ?? source?.agentId;
  const agentId = typeof agent === "string" ? agent : undefined;
  const scope = changed ? { agentId, sessionKey: changed.key } : undefined;
  const reset = source?.phase === "reset" || reason === "reset";
  const removed = reason === "delete" || reason === "cleanup";
  const sessionModelRevision =
    !reset && !removed && typeof session?.sessionModelRevision === "string"
      ? session.sessionModelRevision
      : undefined;
  const matchesCatalog = invalidateModelCatalogCache(
    client,
    {
      ...(scope ?? { agentId, sessionsOnly: true }),
      sessionModelRevision,
    },
    sessionDefaults,
  );
  let delayMs = 0;
  if (!sessionModelRevision && !catalogChanged && !removed) {
    if (!scope) {
      return;
    }
    if (!reset) {
      if (reason === "patch" || reason === "command-metadata") {
        delayMs = 2_500;
      } else if (reason !== "create" && reason !== "new" && reason !== "recovery") {
        return;
      }
    }
  }
  chatMetadataCache.get(client)?.invalidate(scope, sessionDefaults, {
    sessionOnly: true,
    matchesCatalog,
    delayMs,
  });
}
