import type {
  AgentSummary,
  BoardGetParams,
  SessionRow,
  SessionsListParams,
} from "@openclaw/gateway-protocol";
import type { ControlUiComponents } from "./control-ui-components.js";
export { createSessionHeaderLink } from "./control-ui-session-link.js";
export { translateControlUiMessage } from "./control-ui-translation.js";
export type {
  ControlUiAgentPickerProps,
  ControlUiComponentHandle,
  ControlUiComponents,
  ControlUiDashboardProps,
  ControlUiDialogProps,
} from "./control-ui-components.js";
export type { AgentsWorkspaceGetResult } from "@openclaw/gateway-protocol";
export type { MemorySearchResponse } from "../../packages/memory-host-sdk/src/host/types.js";
export type ControlUiDisposer = () => void;

export type ControlUiRecoveryStorageV1 = {
  readonly version: 1;
  assertCurrent: () => void;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

export type ControlUiConnection = {
  connected: boolean;
  canRead: boolean;
  canWrite: boolean;
  canGrant: boolean;
  canAdmin: boolean;
  assistantAgentId: string | null;
};

export type ControlUiSession = Readonly<
  SessionRow & {
    hasActiveRun?: boolean;
  }
>;

export type ControlUiSessionListQuery = Readonly<
  Pick<
    SessionsListParams,
    | "agentId"
    | "search"
    | "archived"
    | "limit"
    | "configuredAgentsOnly"
    | "includeGlobal"
    | "includeUnknown"
    | "excludeDock"
    | "includeDerivedTitles"
    | "includeLastMessage"
  >
>;

export type ControlUiSessionListResult = {
  readonly sessions: readonly ControlUiSession[];
  readonly hasMore?: boolean;
  readonly nextOffset?: number | null;
  readonly totalCount?: number;
};

export type ControlUiSessionListSnapshot = {
  readonly result: ControlUiSessionListResult | null;
  readonly loading: boolean;
  readonly error: string | null;
};

export type ControlUiSessionListSubscription = {
  refresh: () => Promise<void>;
  dispose: ControlUiDisposer;
};

export type ControlUiAgent = Readonly<AgentSummary>;
export type ControlUiPageTarget = {
  id: string;
  params?: Readonly<Record<string, string>>;
  path?: readonly string[];
};
export type ControlUiPageNavigationOptions = {
  replace?: boolean;
  preserveSearch?: boolean;
};

export type ControlUiSurfaceProps = {
  "session-list": BoardGetParams & { sessions: readonly ControlUiSession[] };
  composer: BoardGetParams & {
    agentId: string;
    draft: string;
    canSend: boolean;
    sending: boolean;
    disabledReason: string | null;
    setDraft: (text: string) => void;
    send: () => Promise<boolean | void>;
    abort?: () => void;
  };
  workspace: BoardGetParams & { routeId: string };
  transcript: BoardGetParams & {
    messages: readonly unknown[];
    stream: string | null;
    loading: boolean;
  };
  "run-failure-feedback": BoardGetParams & {
    runId: string;
    repeatCount: number;
  };
  "tool-result": BoardGetParams & {
    toolName: string;
    toolCallId: string;
    input: unknown;
    output: unknown;
    expanded: boolean;
  };
};

export type ControlUiSurface = keyof ControlUiSurfaceProps;

export type ControlUiViewContext<T = Readonly<Record<string, string>>> = {
  readonly host: ControlUiHost;
  readonly signal: AbortSignal;
  readonly props: T;
  reportError?: (error: unknown) => void;
  readonly presented: boolean;
  mountDefault: (container: HTMLElement) => ControlUiDisposer;
};

export type ControlUiView<T = Readonly<Record<string, string>>> = (
  container: HTMLElement,
  context: ControlUiViewContext<T>,
) => {
  update?: (context: ControlUiViewContext<T>) => void;
  focus?: () => void;
  dispose?: ControlUiDisposer;
} | void;

export type ControlUiPage = {
  id: string;
  label: string;
  mount: ControlUiView;
};

type ControlUiNavigationAction = {
  id: string;
  label: string;
  icon?: string;
  destructive?: boolean;
  run: () => void | Promise<void>;
};

export type ControlUiNavigationItem = {
  id: string;
  parent?: string;
  label: string;
  page: ControlUiPageTarget;
  icon?: string;
  order?: number;
  defaultVisible?: boolean;
  actions?: ControlUiNavigationAction[];
};

type ControlUiInlineView = {
  id: string;
  version: number;
  mount: ControlUiView<
    BoardGetParams & {
      payload: import("../plugins/host-hook-json.js").PluginJsonValue;
      toolCallId: string;
      toolName: string;
    }
  >;
};

type ControlUiNoticeView = {
  id: string;
  version: number;
  mount: ControlUiView<{
    agentId: string;
    sessionKey: string;
    messageId: string;
    noticeType: string;
    data: Record<string, unknown>;
  }>;
};

type ControlUiFilePreviewRenderer = {
  id: string;
  extensions: readonly string[];
  mount: (
    container: HTMLElement,
    file: {
      name: string;
      bytes: Uint8Array;
      signal: AbortSignal;
      reportError?: (error: unknown) => void;
    },
  ) => ControlUiDisposer;
};

export type ControlUiPanel = {
  openReference?: (
    reference: BoardGetParams & { detail: Readonly<Record<string, string>> },
  ) => boolean;
  id: string;
  label: string;
  icon?: string;
  mount: ControlUiView<BoardGetParams>;
};

export type ControlUiDraftProposal = {
  title: string;
  insert?: boolean;
  send?: boolean;
};

export type ControlUiDraftProposalOutcome = "accepted" | "dismissed";

export type ControlUiComposerTaskStep = {
  label: string;
  state: "running" | "done" | "failed";
};

export type ControlUiComposerTask = {
  readonly signal: AbortSignal;
  update: (progress: { steps?: readonly ControlUiComposerTaskStep[]; summary?: string }) => void;
  propose: (
    text: string,
    proposal: ControlUiDraftProposal,
  ) => Promise<ControlUiDraftProposalOutcome>;
  fail: (message: string) => void;
};

export type ControlUiComposerHandle = {
  readonly draft: string;
  /**
   * True while the composer holds attachments or is still reading them. Text sent outside the
   * composer leaves them behind.
   */
  readonly hasAttachments: boolean;
  setDraft: (text: string) => void;
  startTask: (options: { title: string; startedAt?: number }) => ControlUiComposerTask;
  propose: (
    text: string,
    proposal: ControlUiDraftProposal,
  ) => Promise<ControlUiDraftProposalOutcome>;
};

export type ControlUiAction = {
  id: string;
  label: string;
  placement: "composer" | "header" | "session" | "memory" | "message";
  icon?: string;
  resolve?: (
    context: BoardGetParams & {
      session?: ControlUiSession;
      /** Persisted assistant entry ID for the message placement only. */
      messageId?: string;
      draft?: string;
    },
  ) => {
    label?: string;
    disabled?: boolean;
    hidden?: boolean;
  };
  run: (
    context: BoardGetParams & {
      session?: ControlUiSession;
      host: ControlUiHost;
      signal: AbortSignal;
      /** Persisted assistant entry ID for the message placement only. */
      messageId?: string;
      composer?: ControlUiComposerHandle;
    },
  ) => void | Promise<void>;
  attach?: ControlUiAction["run"];
};

export type ControlUiAccessory = {
  id: string;
  placement: "session-header";
  mount: ControlUiView<BoardGetParams>;
};

export type ControlUiWidget = {
  id: string;
  label: string;
  mount: ControlUiView<
    BoardGetParams & {
      widget: { name: string; props?: Readonly<Record<string, unknown>> };
      canMutate: boolean;
      canGrant: boolean;
    }
  >;
};

export type ControlUiReplacement<S extends ControlUiSurface = ControlUiSurface> = {
  [Surface in S]: {
    id: string;
    label: string;
    surface: Surface;
    mount: ControlUiView<ControlUiSurfaceProps[Surface]>;
  };
}[S];

type ControlUiToast = {
  message: string;
  severity: "info" | "error";
  placement: "action" | "background";
  signal?: AbortSignal;
};

export type ControlUiHost = {
  readonly apiVersion: 1;
  readonly pluginId: string;
  readonly signal: AbortSignal;
  readonly basePath: string;
  readonly locale: string;
  redact: (text: string) => string;
  readonly connection: ControlUiConnection;
  readonly recoveryStorage?: ControlUiRecoveryStorageV1 | null;
  readonly components: ControlUiComponents;
  request: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  onEvent: (event: string, listener: (payload: unknown) => void) => ControlUiDisposer;
  subscribe: (listener: () => void) => ControlUiDisposer;
  sessions: {
    readonly rows: readonly ControlUiSession[];
    readonly selectedKey: string;
    normalizeKey: (sessionKey: string) => string;
    refresh: () => Promise<void>;
    observe: (
      query: ControlUiSessionListQuery,
      listener: (snapshot: ControlUiSessionListSnapshot) => void,
    ) => ControlUiSessionListSubscription;
    open: (session: BoardGetParams) => void;
    create: (params?: {
      agentId?: string;
      label?: string;
      displayName?: string;
      surface?: "plugin-dock";
    }) => Promise<string | null>;
    patch: (
      session: BoardGetParams,
      patch: { label?: string; model?: string | null },
    ) => Promise<void>;
  };
  agents: {
    readonly rows: readonly ControlUiAgent[];
    readonly selectedId: string | null;
    readonly defaultId: string | null;
    readonly scopeId: string | null;
    select: (agentId: string) => void;
    setScope: (agentId: string | null) => void;
    refresh: () => Promise<void>;
  };
  dock?: {
    openSession: (params: {
      sessionKey: string;
      agentId: string;
      label: string;
      focusComposer?: boolean;
      context?: { page: string; title?: string; detail?: Readonly<Record<string, string>> };
    }) => void;
    close: () => void;
    readonly openSessionKey: string | null;
  };
  navigation: {
    openPage: (target: ControlUiPageTarget, options?: ControlUiPageNavigationOptions) => void;
    pageHref: (
      target: ControlUiPageTarget,
      options?: Pick<ControlUiPageNavigationOptions, "preserveSearch">,
    ) => string;
  };
  ui: {
    showToast: (toast: ControlUiToast) => void;
    invalidate: () => void;
    registerPage: (page: ControlUiPage) => ControlUiDisposer;
    registerNavigation: (item: ControlUiNavigationItem) => ControlUiDisposer;
    pinNavigation: (id: string) => void;
    unpinNavigation: (id: string) => void;
    isNavigationPinned: (id: string) => boolean;
    registerPanel: (panel: ControlUiPanel) => ControlUiDisposer;
    openPanel: (id: string, session?: BoardGetParams) => void;
    registerAction: (action: ControlUiAction) => ControlUiDisposer;
    registerAccessory: (accessory: ControlUiAccessory) => ControlUiDisposer;
    registerWidget: (widget: ControlUiWidget) => ControlUiDisposer;
    registerInlineView: (view: ControlUiInlineView) => ControlUiDisposer;
    registerNoticeView: (view: ControlUiNoticeView) => ControlUiDisposer;
    registerFilePreviewRenderer?: (renderer: ControlUiFilePreviewRenderer) => ControlUiDisposer;
    registerReplacement: (replacement: ControlUiReplacement) => ControlUiDisposer;
    selectReplacement: (surface: ControlUiSurface, id: string | null) => void;
  };
};

export type ControlUiPlugin = {
  id: string;
  activate: (host: ControlUiHost) => void | ControlUiDisposer | Promise<void | ControlUiDisposer>;
};

export function defineControlUiPlugin(plugin: ControlUiPlugin): ControlUiPlugin {
  return plugin;
}
export type { DoctorMemoryStatusPayload } from "../../packages/gateway-protocol/src/doctor-memory.js";
export type {
  ControlUiSettingsPlacement,
  ControlUiSettingsSnapshot,
  ControlUiSettingsComponents,
  ControlUiSettingsContext,
  ControlUiSettingsView,
  ControlUiChannelSettingsSnapshot,
  ControlUiChannelSettingsContext,
  ControlUiChannelSettingsView,
} from "./control-ui-settings.js";
