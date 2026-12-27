import type { ControlUiViewContext } from "openclaw/plugin-sdk/control-ui";
import type { FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import type { loadVocabulary } from "./inspection-client.js";
import type { History } from "./page-dom.js";
import { locationKey, type KnowledgeLocation } from "./page-location.js";

type StoresSnapshot = FeatureOutput<FullOutputContract, "stores_snapshot">;
export type RecentCursor = { upperSequence: number; beforeSequence: number } | undefined;

export type PageState = {
  context: ControlUiViewContext;
  viewing: string;
  expectedVault: string;
  settingsSection: KnowledgeLocation["section"];
  storesSnapshot: StoresSnapshot | undefined;
  storeContextSignature: string;
  routeKey: string;
  scopeChecked: boolean;
  scopeMismatch: boolean;
  storeState: FeatureOutput<FullOutputContract, "status">["store"];
  tab: KnowledgeLocation["tab"];
  selectedId: string;
  scribe: string;
  stoppingImports: Set<string>;
  query: string;
  kind: KnowledgeLocation["kind"];
  kindExplicit: boolean;
  type: string;
  offset: number;
  browseBack: number[];
  recentCursor: RecentCursor;
  includeHistory: boolean;
  browseQuery: string;
  originFilter: string;
  since: string;
  until: string;
  timeField: KnowledgeLocation["timeField"];
  recentSequence: number;
  lastChecked: string;
  pendingSnapshot: string | undefined;
  generation: number;
  statusGeneration: number;
  disposed: boolean;
  identity: string;
  agentId: string;
  searchSnapshot: string | null | undefined;
  displayGeneration: number;
  viewReady: boolean;
  snapshot: string | undefined;
  staging: HTMLElement | undefined;
  loadingGeneration: number;
  displayView: string;
  displayScreen: string;
  mountedScreen: string;
  connectionPages: number;
  version: History["entries"][number] | undefined;
  writesEnabled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  suggestGeneration: number;
  vocabulary: Awaited<ReturnType<typeof loadVocabulary>> | undefined;
  recordCount: number;
  scribesCountAgent: string;
  retainedViews: Map<string, Node[]>;
  refreshing: boolean;
  refreshAgain: boolean;
  pendingReplaceLocation: boolean;
};

export function createPageState(
  context: ControlUiViewContext,
  location: KnowledgeLocation,
): PageState {
  return {
    context,
    viewing: location.agent,
    expectedVault: location.vault,
    settingsSection: location.section,
    storesSnapshot: undefined,
    storeContextSignature: "",
    routeKey: locationKey(location),
    scopeChecked: false,
    scopeMismatch: false,
    storeState: "ready",
    tab: location.tab,
    selectedId: location.record,
    scribe: location.scribe,
    stoppingImports: new Set(),
    query: location.query,
    kind: location.kind,
    kindExplicit: location.kindExplicit,
    type: location.type,
    offset: location.offset,
    browseBack: location.back,
    recentCursor: location.cursor,
    includeHistory: location.history,
    browseQuery: location.filter,
    originFilter: location.origin,
    since: location.since,
    until: location.until,
    timeField: location.timeField,
    recentSequence: 0,
    lastChecked: "",
    pendingSnapshot: undefined,
    generation: 0,
    statusGeneration: 0,
    disposed: false,
    identity: "",
    agentId: "",
    searchSnapshot: undefined,
    displayGeneration: 0,
    viewReady: false,
    snapshot: undefined,
    staging: undefined,
    loadingGeneration: 0,
    displayView: "",
    displayScreen: "",
    mountedScreen: "",
    connectionPages: 1,
    version: undefined,
    writesEnabled: false,
    timer: undefined,
    suggestGeneration: 0,
    vocabulary: undefined,
    recordCount: 0,
    scribesCountAgent: "",
    retainedViews: new Map(),
    refreshing: false,
    refreshAgain: false,
    pendingReplaceLocation: true,
  };
}

export function usesDefaultBrowseKind(s: PageState) {
  return !(
    s.kindExplicit ||
    s.type ||
    s.browseQuery ||
    s.originFilter ||
    s.includeHistory ||
    s.offset
  );
}

export function loadingLabel(s: PageState) {
  return s.selectedId
    ? t("knowledge.loading.record")
    : t(
        `knowledge.loading.${
          s.tab === "browse"
            ? s.kind === "relationship"
              ? "connections"
              : s.kind === "claim"
                ? "claims"
                : "pages"
            : s.tab
        }`,
      );
}
