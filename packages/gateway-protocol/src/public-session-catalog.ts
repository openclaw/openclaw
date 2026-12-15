export type {
  SessionCatalog,
  SessionCatalogCapabilities,
  SessionCatalogProfileRelation,
  SessionCatalogSourceProfileRelation,
  SessionCatalogDescriptor,
  SessionCatalogHost,
  SessionCatalogLocator,
  SessionCatalogPullRequestSummary,
  SessionCatalogSession,
  SessionCatalogShareRoute,
  SessionCatalogTranscriptItem,
  SessionsCatalogArchiveParams,
  SessionsCatalogArchiveResult,
  SessionsCatalogContinueParams,
  SessionsCatalogContinueResult,
  SessionsCatalogImportParams,
  SessionsCatalogImportResult,
  SessionsCatalogListParams,
  SessionsCatalogListResult,
  SessionsCatalogHostEvent,
  SessionCatalogRouteMethods,
  SessionsCatalogRouteParams,
  SessionsCatalogRouteResult,
  SessionsCatalogReadParams,
  SessionsCatalogReadResult,
  SessionsCatalogResolveResult,
  SessionsCatalogStartTerminalParams,
  SessionsCatalogStartTerminalResult,
} from "./schema/sessions-catalog.js";

export function normalizeCatalogTimestamp(timestamp: number | undefined): number | undefined {
  return timestamp !== undefined && timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}
