import type { GatewayBrowserClient, GatewayHelloOk } from "../../../api/gateway.ts";
import type { ConfigSnapshot } from "../../../api/types.ts";
import {
  canCallGatewayMethod,
  isGatewayMethodAdvertised,
  type GatewayMethodOperatorScope,
} from "../../../lib/gateway-methods.ts";
import { isPluginEnabledInConfigSnapshot } from "../../../lib/plugin-activation.ts";

const MEMORY_WIKI_PLUGIN_ID = "memory-wiki";

export type WikiImportInsights = {
  sourceType: "chatgpt";
  totalItems: number;
  totalClusters: number;
  clusters: {
    key: string;
    label: string;
    itemCount: number;
    highRiskCount: number;
    withheldCount: number;
    preferenceSignalCount: number;
    updatedAt?: string;
    items: {
      pagePath: string;
      title: string;
      riskLevel: "low" | "medium" | "high" | "unknown";
      riskReasons: string[];
      labels: string[];
      topicKey: string;
      topicLabel: string;
      digestStatus: "available" | "withheld";
      activeBranchMessages: number;
      userMessageCount: number;
      assistantMessageCount: number;
      firstUserLine?: string;
      lastUserLine?: string;
      assistantOpener?: string;
      summary: string;
      candidateSignals: string[];
      correctionSignals: string[];
      preferenceSignals: string[];
      createdAt?: string;
      updatedAt?: string;
    }[];
  }[];
  truncated: boolean;
};

type WikiOverviewItem = {
  pagePath: string;
  title: string;
  kind: "entity" | "concept" | "source" | "synthesis" | "report";
  id?: string;
  updatedAt?: string;
  sourceType?: string;
  claimCount: number;
  questionCount: number;
  contradictionCount: number;
  claims: string[];
  questions: string[];
  contradictions: string[];
  snippet?: string;
};

export type WikiOverview = {
  totalItems: number;
  totalPages: number;
  pageCounts: Record<WikiOverviewItem["kind"], number>;
  totalClaims: number;
  totalQuestions: number;
  totalContradictions: number;
  clusters: {
    key: WikiOverviewItem["kind"];
    label: string;
    itemCount: number;
    claimCount: number;
    questionCount: number;
    contradictionCount: number;
    updatedAt?: string;
    items: WikiOverviewItem[];
  }[];
  truncated: boolean;
};

export type WikiPagePreview = {
  title: string;
  path: string;
  content: string;
  totalLines?: number;
  truncated?: boolean;
  updatedAt?: string;
};

export type WikiReviewPanel = "insights" | "wiki";
export type WikiViewState = {
  openReviewPanel: WikiReviewPanel | null;
  expandedInsightCards: Record<string, boolean>;
  expandedWikiCards: Record<string, boolean>;
};

export function createWikiViewState(): WikiViewState {
  return { openReviewPanel: null, expandedInsightCards: {}, expandedWikiCards: {} };
}

export type WikiResourceKey = "wikiImportInsights" | "wikiOverview";

type WikiResourceRead = { promise: Promise<void>; pending: boolean };

export type WikiState = {
  resourceReads: Partial<Record<WikiResourceKey, WikiResourceRead>>;
  client: GatewayBrowserClient | null;
  connected: boolean;
  hello: GatewayHelloOk | null;
  configSnapshot: ConfigSnapshot | null;
  selectedAgentId: string | null;
  wikiImportInsights: WikiImportInsights | null;
  wikiOverview: WikiOverview | null;
};

export function createWikiState(
  initial: Partial<
    Pick<WikiState, "client" | "connected" | "hello" | "configSnapshot" | "selectedAgentId">
  > = {},
): WikiState {
  return {
    resourceReads: {},
    client: initial.client ?? null,
    connected: initial.connected ?? false,
    hello: initial.hello ?? null,
    configSnapshot: initial.configSnapshot ?? null,
    selectedAgentId: initial.selectedAgentId ?? null,
    wikiImportInsights: null,
    wikiOverview: null,
  };
}

function canCallMemoryWikiMethod(state: WikiState, method: string): boolean {
  return (
    isGatewayMethodAdvertised(state, method) ??
    isPluginEnabledInConfigSnapshot(state.configSnapshot, MEMORY_WIKI_PLUGIN_ID, {
      enabledByDefault: false,
    })
  );
}

export function canCallWikiMethod(
  state: WikiState,
  method: string,
  requiredScope: GatewayMethodOperatorScope,
  options?: { requireAdvertisement?: boolean },
): boolean {
  return canCallGatewayMethod(
    {
      client: state.client,
      hello: state.hello,
      phase: state.connected ? "connected" : "offline",
    },
    method,
    requiredScope,
    options,
  );
}

type WikiResourcePayloads = {
  wikiImportInsights: WikiImportInsights;
  wikiOverview: WikiOverview;
};

const WIKI_RESOURCES: {
  [Key in WikiResourceKey]: {
    method: string;
    apply: (state: WikiState, payload: WikiResourcePayloads[Key]) => void;
  };
} = {
  wikiImportInsights: {
    method: "wiki.importInsights",
    apply: (state, payload) => {
      state.wikiImportInsights = payload;
    },
  },
  wikiOverview: {
    method: "wiki.overview",
    apply: (state, payload) => {
      state.wikiOverview = payload;
    },
  },
};

export function loadWikiResource(state: WikiState, key: WikiResourceKey): Promise<void> {
  return loadWikiResourceSpec(state, key, WIKI_RESOURCES[key]);
}

async function loadWikiResourceSpec<Key extends WikiResourceKey>(
  state: WikiState,
  key: Key,
  spec: (typeof WIKI_RESOURCES)[Key],
): Promise<void> {
  const agentId = state.selectedAgentId;
  if (!agentId) {
    return;
  }
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  if (!canCallMemoryWikiMethod(state, spec.method)) {
    delete state.resourceReads[key];
    if (key === "wikiImportInsights") {
      state.wikiImportInsights = null;
    } else {
      state.wikiOverview = null;
    }
    return;
  }

  if (state.resourceReads[key]?.pending) {
    return;
  }

  // The Memory owner replaces this state when its agent or connection epoch changes.
  const promise = client
    .request<WikiResourcePayloads[Key]>(spec.method, { agentId })
    .then((payload) => {
      if (state.resourceReads[key]?.promise === promise) {
        spec.apply(state, payload);
      }
    });
  const issued = { promise, pending: true };
  state.resourceReads[key] = issued;
  try {
    await promise;
  } catch {
    // Rendering consumes the rejected read; actions keep their own confirmed outcome.
  } finally {
    issued.pending = false;
  }
}
