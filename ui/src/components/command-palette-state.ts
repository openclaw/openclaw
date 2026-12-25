import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import {
  beginControlUiInteraction,
  classifyControlUiErrorOutcome,
  notifyControlUiPaletteOpen,
  notifyControlUiPaletteVisible,
  type ControlUiInteractionHandle,
} from "../app/interaction-timing.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../app/operator-access.ts";
import { updateHumanMentions, type HumanMentionInput } from "../lib/chat/human-mentions.ts";
import { isCronInventoryInvalidation } from "../lib/cron/inventory-connection.ts";
import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { GatewayPageBinding } from "../lib/gateway-page-binding.ts";
import { modelCatalogEventInvalidation } from "../lib/model-catalog-cache.ts";
import { ModelCatalogReader } from "../lib/model-catalog-reader.ts";
import { t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  resolveUiConfiguredMainKey,
  resolveUiSelectedGlobalAgentId,
} from "../lib/sessions/session-key.ts";
import { searchVisibleSessionTranscripts } from "../lib/sessions/transcript-search.ts";
import {
  createHumanMentionMenu,
  type HumanMentionMenuHost,
} from "../pages/chat/components/chat-composer-mention-menu-state.ts";
import { PaletteSessionDraft } from "../pages/new-session/palette-session-draft.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../pages/plugins/plugin-icon-owner.ts";
import {
  COMMAND_PALETTE_CATALOG_SOURCES,
  commandPaletteCatalogReads,
  getCommandPaletteModelItems,
  type CommandPaletteCatalogSource,
  type CommandPaletteItem,
} from "./command-palette-catalog-search.ts";
import {
  isCommandPaletteShortcut,
  matchesFilter,
  type CommandPaletteOpenInput,
  type CommandPaletteInputHandoff,
  type PaletteFilter,
} from "./command-palette-contract.ts";
import { CommandPaletteModes, paletteDraftShape } from "./command-palette-mode.ts";
import {
  buildCommandPaletteSessionItems,
  listCommandPaletteSessions,
  relatedChatItems,
  searchPaletteWords,
  SESSION_SEARCH_SCOPE,
  type PaletteSessionListSource,
} from "./command-palette-session-search.ts";
import type { OpenClawModalDialog } from "./modal-dialog.tsx";

export type { PaletteFilter } from "./command-palette-contract.ts";

const SEARCH_DEBOUNCE_MS = 200;
const SESSION_SEARCH_MIN_CHARS = 2;
const CATALOG_CACHE_TTL_MS = 30_000;

export type CommandPaletteProperties = {
  onNavigate?: ApplicationContext["navigate"];
  onSelectSession?: (sessionKey: string) => void;
  onSlashCommand?: (command: string) => void;
  desktopAvailable: boolean;
  custodianAvailable: boolean;
};

type SessionSearchStatus =
  | "words"
  | "archive"
  | "finding"
  | "related"
  | "plugin"
  | "model"
  | "platform"
  | "storage"
  | "busy"
  | "documents"
  | null;

type CatalogLoad = {
  client: NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
  agentId: string;
  pending: Map<CommandPaletteCatalogSource, Promise<void>>;
  read?: { promise: Promise<void> };
  loadedAt?: number;
};

export class CommandPaletteState {
  private reconciliationPending = false;
  private connected = false;
  readonly changed = () => {
    if (this.connected && !this.reconciliationPending) {
      this.reconciliationPending = true;
      queueMicrotask(() => {
        if (this.connected) {
          this.draft.synchronize();
          this.draft.settled();
          if (this.open) {
            this.mentionMenu.syncDirectory(this.draft.mentionDirectory);
          }
        }
        this.reconciliationPending = false;
      });
    }
    if (this.connected) {
      this.publish();
    }
  };
  open = false;
  private pluginIconUrls: Record<string, string> = {};
  private readonly pluginIconTiles = new Set<() => string>();
  private readonly pluginIcons = new PluginIconOwner({
    getFetchContext: () => pluginIconFetchContext(this.context!),
    isConnected: () => this.element.isConnected && this.open && this.gateway.connected,
    onUrlsChange: (urls) => {
      this.pluginIconUrls = urls;
      this.changed();
    },
  });
  private initialInput: CommandPaletteOpenInput | CommandPaletteInputHandoff | undefined;
  private inputElement: HTMLTextAreaElement | undefined;
  private stopInputFocus: (() => void) | undefined;
  private readonly mentionMenu = createHumanMentionMenu((nextOpen) =>
    this.notifyMentionChange(nextOpen),
  );
  private hasOpened = false;
  private mentionInput: HumanMentionInput | undefined;
  private composing = false;
  private readonly mentionHost: HumanMentionMenuHost = {
    paneId: "command-palette",
    getDraft: () => this.draft.message,
    getMentions: () => this.draft.mentions,
    getTextarea: () => this.inputElement ?? null,
    commitDraft: (value, mentions) => this.draft.setMessage(value, mentions),
  };
  private readonly notifyMentionChange = (nextOpen = this.mentionMenu.open) => {
    if (this.modes.current === "compose" || nextOpen) {
      this.clearSessionSearch();
      this.clearCatalogSearch();
    } else {
      this.scheduleSessionSearch(this.draft.message, false, nextOpen);
    }
    this.changed();
  };
  private presentationScope: ReturnType<typeof gatewayPresentationScope> | undefined;
  private filter: PaletteFilter = "all";
  readonly draft: PaletteSessionDraft;

  private searchQuery = "";
  private readonly modes = new CommandPaletteModes({
    draft: () => paletteDraftShape(this.draft.message, this.draft.attachmentMode),
    locked: () => this.composing || this.draft.submitting,
    switched: () => {
      this.mentionMenu.close();
      this.activeId = null;
      this.scheduleSessionSearch(this.draft.message, false, false);
      this.inputElement?.focus({ preventScroll: true });
    },
  });
  private activeId: string | null = null;
  private sessionItems: readonly CommandPaletteItem[] = [];
  private catalogItems: readonly CommandPaletteItem[] = [];
  private readonly catalogEntries = new Map<CommandPaletteCatalogSource, CommandPaletteItem[]>();
  private readonly catalogFailures = new Set<CommandPaletteCatalogSource>();
  private sessionSearchRead: { promise: Promise<void> } | undefined;
  private sessionSearchStatus: SessionSearchStatus = null;
  private sessionSearchPartial = false;
  private refreshRelated?: () => void;
  private sessionSearchIndexing = false;
  private sessionSearchTruncation: "more" | "none-recent" | null = null;

  private sessionSearchTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private pendingSearchTiming: ControlUiInteractionHandle | null = null;
  private activeSearchTiming: {
    requestId: number;
    handle: ControlUiInteractionHandle;
  } | null = null;
  private sessionSearchId = 0;
  private readonly sessionSearchInFlight = new Map<
    PaletteSessionListSource | "related",
    {
      client: NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
      done: Promise<unknown>;
    }
  >();
  private catalogLoad?: CatalogLoad;
  private modelItems: readonly CommandPaletteItem[] = [];
  private modelSearchRead: { promise: Promise<unknown> } | undefined;
  private readonly modelReader = new ModelCatalogReader(
    () => {
      const snapshot = this.modelReader.snapshot;
      if (snapshot.hasSnapshot) {
        this.settledModels = snapshot;
        this.modelItems = getCommandPaletteModelItems(snapshot);
      }
      this.changed();
    },
    {
      onRead: (read) => (this.modelSearchRead = { promise: read.catch(() => undefined) }),
    },
  );
  private settledModels = this.modelReader.snapshot;
  private readonly gateway: GatewayPageBinding;

  constructor(
    private readonly element: HTMLElement,
    private readonly props: CommandPaletteProperties,
    private readonly context: ApplicationContext,
    rendered: () => Promise<unknown>,
    private readonly onDraftInitialized: () => void,
    private readonly publish: () => void,
  ) {
    this.draft = new PaletteSessionDraft(
      element,
      () => ({ context: this.context, open: this.open }),
      {
        changed: this.changed,
        updateComplete: rendered,
        onClose: () => this.closePalette(),
        onAttachmentModeChange: () => this.modes.follow(this.draft.attachmentMode),
        onMessageChange: (query) => {
          if (!query.trim()) {
            this.filter = "all";
          }
          this.modes.follow();
          this.scheduleSessionSearch(query, false, this.mentionMenu.open, true);
        },
      },
    );
    this.gateway = new GatewayPageBinding(this.changed, {
      getGateway: () => this.context?.gateway,
      invalidateRequests: (change) => {
        this.invalidateSessionSearch();
        this.sessionSearchRead = undefined;
        this.catalogLoad = undefined;
        this.modelReader.clear();
        this.modelSearchRead = undefined;
        if (change.identityChanged) {
          this.clearSessionSearch();
          this.clearCatalogSearch();
        } else if (change.snapshot.phase !== "connected") {
          this.scheduleSessionSearch(this.draft.message);
        }
      },
      onSnapshot: () => this.synchronizePresentationScope(),
      ensureInitialData: () => this.scheduleSessionSearch(this.draft.message),
      onPageActivation: () => void this.ensureCatalogItems(),
    });
  }

  readonly handleGatewayEvent: Parameters<ApplicationContext["gateway"]["subscribeEvents"]>[0] = (
    event,
  ) => {
    if (event.event === "sessions.search.changed") {
      this.refreshRelated?.();
      return;
    }
    const invalidation = modelCatalogEventInvalidation(event);
    const cron = this.context && isCronInventoryInvalidation(event);
    if (invalidation === "clear") {
      this.settledModels = this.modelReader.snapshot;
      this.modelItems = getCommandPaletteModelItems(this.settledModels);
    }
    const commandsChanged =
      event.event === "chat.metadata.changed" &&
      asNullableRecord(event.payload)?.commandsChanged !== false;
    if (cron || commandsChanged) {
      if (this.open && document.visibilityState !== "hidden") {
        void this.ensureCatalogItems(true);
      } else {
        this.clearCatalogSearch();
      }
    }
  };

  readonly handleAgentSelection = () => {
    this.clearSessionSearch();
    this.clearCatalogSearch();
    this.scheduleSessionSearch(this.draft.message, false, this.mentionMenu.open, true);
  };

  connect() {
    this.connected = true;
    this.draft.connect();
    this.gateway.connect();
    this.changed();
  }

  disconnect() {
    this.connected = false;
    this.initialInput = undefined;
    this.stopInputFocus?.();
    this.stopInputFocus = undefined;
    this.inputElement = undefined;
    this.open = false;
    this.gateway.dispose();
    this.mentionMenu.dispose();
    this.composing = false;
    this.activeId = null;
    this.clearSessionSearch();
    this.clearCatalogSearch();
    this.draft.disconnect();
  }

  openPalette(input?: CommandPaletteOpenInput | CommandPaletteInputHandoff) {
    const opening = !this.open;
    if (opening) {
      notifyControlUiPaletteOpen();
    }
    const returnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (this.hasOpened) {
      this.mentionMenu.close();
    }
    this.hasOpened = true;
    this.open = true;
    this.draft.open(this.modes.current);
    this.onDraftInitialized();
    this.composing = false;
    this.mentionInput = undefined;
    this.initialInput = input ?? {
      value: this.draft.message,
      selectionStart: this.draft.message.length,
      selectionEnd: this.draft.message.length,
      selectionDirection: "none",
      returnFocus,
    };
    if (typeof this.initialInput !== "function") {
      this.draft.setMessage(this.initialInput.value);
      this.modes.open(this.initialInput);
    }
    this.activeId = null;
    this.filter = "all";
    this.scheduleSessionSearch(this.draft.message, false, false);
    this.changed();
    if (opening) {
      notifyControlUiPaletteVisible();
    }
  }

  private synchronizePresentationScope() {
    this.draft.synchronize();
    const gateway = this.context?.gateway;
    const scope = gateway ? gatewayPresentationScope(gateway) : undefined;
    if (this.presentationScope && this.presentationScope !== scope) {
      this.closePalette();
      this.activeId = null;
      this.clearCatalogSearch();
    }
    if (
      gateway?.snapshot.phase === "connected" &&
      gateway.snapshot.hello &&
      !hasOperatorReadAccess(gateway.snapshot.hello.auth ?? null)
    ) {
      this.clearSessionSearch();
      this.clearCatalogSearch();
    }
    this.presentationScope = scope;
  }

  readonly togglePalette = () => {
    if (!this.open) {
      this.openPalette();
    } else {
      this.closePalette();
    }
  };

  private closePalette() {
    this.mentionMenu.close();
    this.composing = false;
    this.mentionInput = undefined;
    this.initialInput = undefined;
    this.open = false;
    this.draft.close();
    this.clearSessionSearch();
    this.changed();
  }

  private readonly handleInputRef = (
    element: Element | undefined,
    previous?: HTMLTextAreaElement,
  ) => {
    if (previous && previous !== this.inputElement) {
      return;
    }
    this.stopInputFocus?.();
    this.inputElement = element instanceof HTMLTextAreaElement ? element : undefined;
    this.stopInputFocus =
      this.inputElement && listen(this.inputElement, "focus", this.adoptInitialInput);
    this.adoptInitialInput();
  };

  private readonly adoptInitialInput = () => {
    const element = this.inputElement;
    if (!this.open || !element?.isConnected || document.activeElement !== element) {
      return;
    }
    const take = this.initialInput;
    const handoff = typeof take === "function";
    this.initialInput = undefined;
    const input = typeof take === "function" ? take() : take;
    if (!input) {
      if (handoff) {
        this.closePalette();
      }
      return;
    }
    if (handoff) {
      this.draft.setMessage(input.value);
      element.value = input.value;
    }
    if (input.returnFocus !== undefined) {
      element
        .closest<OpenClawModalDialog>("openclaw-modal-dialog")
        ?.setReturnFocusTarget(input.returnFocus);
    }
    element.setSelectionRange(input.selectionStart, input.selectionEnd, input.selectionDirection);
    if (
      !input.submitRequested &&
      input.mentionTrigger !== undefined &&
      input.selectionStart === input.selectionEnd &&
      input.value.slice(0, input.selectionStart).lastIndexOf("@") === input.mentionTrigger
    ) {
      this.mentionMenu.syncDirectory(this.draft.mentionDirectory);
      this.mentionMenu.update(element, "trigger");
    }
    if (input.attachments?.length) {
      this.draft.adoptAttachments(input.attachments);
    }
    if (input.attachmentFiles?.length) {
      this.draft.adoptAttachmentFiles(input.attachmentFiles, input.submitRequested);
    } else if (input.submitRequested) {
      this.draft.submitCold();
    }
    if (handoff) {
      this.modes.open(input);
      this.changed();
    }
  };

  private invalidateSessionSearch() {
    this.refreshRelated = undefined;
    if (this.sessionSearchTimer !== null) {
      globalThis.clearTimeout(this.sessionSearchTimer);
      this.sessionSearchTimer = null;
    }
    this.pendingSearchTiming?.cancel();
    this.pendingSearchTiming = null;
    this.activeSearchTiming?.handle.cancel();
    this.activeSearchTiming = null;
    this.sessionSearchId += 1;
    this.changed();
  }

  private clearSessionSearch() {
    this.invalidateSessionSearch();
    this.sessionItems = [];
    this.sessionSearchRead = undefined;
    this.sessionSearchStatus = null;
    this.sessionSearchPartial = false;
    this.sessionSearchIndexing = false;
    this.sessionSearchTruncation = null;
  }

  private clearCatalogSearch() {
    this.modelReader.clear();
    this.modelSearchRead = undefined;
    this.modelItems = [];
    this.settledModels = this.modelReader.snapshot;
    this.catalogLoad = undefined;
    this.catalogEntries.clear();
    this.catalogFailures.clear();
    this.catalogItems = [];
    this.pluginIcons.reset();
  }

  private ensureCatalogItems(force = false, retryFailed = false): Promise<void> {
    const context = this.context;
    const gateway = context?.gateway;
    const client = gateway?.snapshot.client;
    if (
      !this.open ||
      document.visibilityState === "hidden" ||
      this.modes.current === "compose" ||
      this.mentionMenu.open ||
      !this.gateway.connected ||
      !client
    ) {
      return Promise.resolve();
    }
    const agentId =
      context.agentSelection.state.selectedId ?? resolveUiSelectedGlobalAgentId(gateway.snapshot);
    const current = this.catalogLoad;
    const reuseCatalog =
      !force &&
      current?.client === client &&
      current.agentId === agentId &&
      (current.pending.size > 0 ||
        current.loadedAt === undefined ||
        Date.now() - current.loadedAt < CATALOG_CACHE_TTL_MS);
    const rebound = this.modelReader.bind(gateway, { agentId });
    if (
      !this.modelReader.pending &&
      ((!reuseCatalog && !force) || rebound || this.modelReader.failed)
    ) {
      void this.modelReader.read();
    }
    const sources = reuseCatalog
      ? retryFailed
        ? [...this.catalogFailures].filter((source) => !current.pending.has(source))
        : []
      : COMMAND_PALETTE_CATALOG_SOURCES;
    if (!sources.length) {
      return current?.read?.promise ?? Promise.resolve();
    }
    const load: CatalogLoad = reuseCatalog ? current : { client, agentId, pending: new Map() };
    this.catalogLoad = load;
    const snapshot = gateway.snapshot;
    const scope = gatewayPresentationScope(gateway);
    const reads = commandPaletteCatalogReads({
      client,
      agentId,
      agents: () => context.agents?.ensureList?.() ?? Promise.resolve(null),
      methodAvailable: (method) =>
        hasOperatorReadAccess(snapshot.hello?.auth ?? null) &&
        Boolean(isGatewayMethodAdvertised(snapshot, method)),
    });
    const isCurrent = () =>
      this.catalogLoad === load &&
      gatewayPresentationScope(gateway) === scope &&
      gateway.snapshot.client === client;
    for (const source of sources) {
      const request = reads[source]()
        .catch(() => null)
        .then((items) => {
          if (!isCurrent()) {
            return;
          }
          load.pending.delete(source);
          if (items === null) {
            this.catalogFailures.add(source);
          } else {
            this.catalogFailures.delete(source);
            this.catalogEntries.set(source, items);
            this.catalogItems = COMMAND_PALETTE_CATALOG_SOURCES.flatMap(
              (key) => this.catalogEntries.get(key) ?? [],
            );
            if (source === "plugins") {
              const eligible = new Set(
                items.flatMap((item) =>
                  item.hasPluginIcon && item.pluginId ? [item.pluginId] : [],
                ),
              );
              this.pluginIcons.reconcileKeys(eligible);
              for (const readId of this.pluginIconTiles) {
                const pluginId = readId();
                if (eligible.has(pluginId)) {
                  this.pluginIcons.load(pluginId);
                }
              }
            }
          }
          this.changed();
        });
      load.pending.set(source, request);
    }
    load.read = {
      promise: Promise.all(load.pending.values()).then(() => {
        if (!reuseCatalog) {
          load.loadedAt = Date.now();
        }
      }),
    };
    this.changed();
    return load.read.promise;
  }

  private scheduleSessionSearch(
    query: string,
    immediate = false,
    mentionOpen = this.mentionMenu.open,
    userInitiated = false,
  ) {
    this.invalidateSessionSearch();
    if (this.modes.current === "compose" || mentionOpen) {
      this.clearSessionSearch();
      this.clearCatalogSearch();
      return;
    }
    const search = normalizeOptionalString(query);
    if (!this.open || !search) {
      this.clearSessionSearch();
      this.searchQuery = query;
      this.activeId = null;
      return;
    }
    if (this.composing) {
      return;
    }
    const applySearch = () => {
      const searchTiming = this.pendingSearchTiming;
      this.pendingSearchTiming = null;
      const queryChanged = this.searchQuery !== query;
      if (queryChanged) {
        this.clearSessionSearch();
        this.activeId = null;
      }
      this.searchQuery = query;
      if (search.length < SESSION_SEARCH_MIN_CHARS) {
        searchTiming?.cancel();
        return;
      }
      void this.ensureCatalogItems(false, queryChanged);
      if (this.props.onSelectSession) {
        this.sessionSearchRead = { promise: this.searchSessions(search, searchTiming) };
        this.changed();
      } else {
        searchTiming?.cancel();
      }
    };
    if (userInitiated && search.length >= SESSION_SEARCH_MIN_CHARS && this.props.onSelectSession) {
      this.pendingSearchTiming = beginControlUiInteraction("search_session");
    }
    if (immediate) {
      applySearch();
    } else {
      this.sessionSearchTimer = globalThis.setTimeout(applySearch, SEARCH_DEBOUNCE_MS);
    }
  }

  private async searchSessions(
    search: string,
    searchTiming: ControlUiInteractionHandle | null = null,
  ) {
    let activeSearchTiming = searchTiming;
    const { sessions, gateway } = this.context;
    const client = gateway.snapshot.client;
    if (!sessions || gateway?.snapshot.phase !== "connected" || !client) {
      activeSearchTiming?.cancel();
      return;
    }
    const requestId = ++this.sessionSearchId;
    if (this.activeSearchTiming) {
      this.activeSearchTiming.handle.cancel();
      this.activeSearchTiming = null;
    }
    if (activeSearchTiming) {
      this.activeSearchTiming = { requestId, handle: activeSearchTiming };
    }
    this.sessionSearchStatus = null;
    let searchOutcome: "ok" | "error" | "timeout" = "ok";
    const scope = gatewayPresentationScope(gateway);
    const isCurrent = () =>
      requestId === this.sessionSearchId &&
      gatewayPresentationScope(gateway) === scope &&
      this.open &&
      gateway.snapshot.client === client &&
      gateway.snapshot.phase === "connected";
    const readLatest = async <T>(
      source: PaletteSessionListSource | "related",
      read: () => Promise<T>,
    ) => {
      const previous = this.sessionSearchInFlight.get(source);
      if (previous?.client === client) {
        await previous.done.catch(() => undefined);
      }
      if (!isCurrent()) {
        return null;
      }
      const current = { client, done: read() };
      this.sessionSearchInFlight.set(source, current);
      try {
        return await current.done;
      } finally {
        if (this.sessionSearchInFlight.get(source) === current) {
          this.sessionSearchInFlight.delete(source);
        }
      }
    };
    const reportFailure = (error: unknown) => {
      if (isCurrent()) {
        this.sessionItems = [];
        this.refreshRelated = undefined;
        const reason = asNullableRecord(asNullableRecord(error)?.details)?.relatedChats;
        this.sessionSearchStatus =
          reason === "plugin" ||
          reason === "model" ||
          reason === "platform" ||
          reason === "storage" ||
          reason === "busy" ||
          reason === "documents"
            ? reason
            : "related";
        this.changed();
      }
    };
    let transcriptPending = true;
    const messages = (query: string) =>
      searchVisibleSessionTranscripts({
        client,
        query,
        listOptions: SESSION_SEARCH_SCOPE,
        isCurrent,
      }).catch(() => null);
    const transcriptSearch = messages(search).finally(() => {
      transcriptPending = false;
    });
    try {
      const reads = listCommandPaletteSessions(
        (source, options) => readLatest(source, () => sessions.list(options)),
        search,
      );
      const result = await reads.live;
      if (!isCurrent() || !result) {
        return;
      }
      const visibleRows = result.sessions;
      const live = { visibleRows, visibleKeys: new Set(visibleRows.map((row) => row.key)), search };
      const listed =
        transcriptPending && this.sessionItems.length === 0 && visibleRows.length > 0
          ? buildCommandPaletteSessionItems({ ...live, transcriptResult: null })
          : null;
      const titles = listed?.filter((item) => item.titleMatch);
      if (listed && titles?.length) {
        const earlyItems = titles.length === listed.length ? listed : titles;
        this.sessionItems = earlyItems;
        this.changed();
        if (earlyItems.some((item) => matchesFilter(item, this.filter))) {
          if (this.activeSearchTiming?.requestId === requestId) {
            this.activeSearchTiming = null;
          }
          activeSearchTiming?.finish("ok");
          activeSearchTiming = null;
        }
      }
      let transcriptResult = await transcriptSearch;
      const canFindRelatedChats = transcriptResult?.relatedChatsAvailable;
      let archivedRows: typeof visibleRows | undefined;
      const buildItems = () =>
        buildCommandPaletteSessionItems({
          ...live,
          transcriptResult,
          activeId: this.activeId,
          archivedRows,
        });
      void reads.archived.then((archived) => {
        if (isCurrent() && archived?.sessions.length) {
          archivedRows = archived.sessions;
          this.sessionItems = buildItems();
          this.changed();
        }
      });
      if (
        isCurrent() &&
        !visibleRows.length &&
        transcriptResult &&
        !transcriptResult.results.length &&
        !transcriptResult.indexing &&
        !transcriptResult.truncated
      ) {
        const words = await searchPaletteWords(search, reads.titles, messages);
        if (words) {
          live.visibleRows = words.visibleRows;
          live.visibleKeys = new Set(words.visibleRows.map((row) => row.key));
          transcriptResult = words.transcriptResult;
        }
      }
      if (!isCurrent()) {
        return;
      }
      this.sessionSearchPartial = transcriptResult === null;
      this.sessionSearchIndexing = transcriptResult?.indexing === true;
      this.sessionSearchTruncation =
        transcriptResult?.truncated !== true
          ? null
          : transcriptResult.results.length > 0
            ? "more"
            : "none-recent";
      this.sessionItems =
        listed && !transcriptResult?.results.length && !transcriptResult?.sessions?.length
          ? listed
          : buildItems();
      if (canFindRelatedChats && !this.sessionItems.length && !this.sessionSearchPartial) {
        if (this.sessionSearchIndexing) {
          this.sessionSearchTruncation = "more";
        }
        this.sessionSearchRead = undefined;
        this.sessionSearchStatus = "finding";
        this.changed();
        const archived = await reads.archived;
        if (!isCurrent()) {
          return;
        }
        if (!archived) {
          this.sessionSearchStatus = "archive";
          searchOutcome = "error";
        } else if (this.sessionItems.length) {
          this.sessionSearchStatus = null;
        } else {
          const readRelated = () =>
            readLatest("related", () =>
              searchVisibleSessionTranscripts({
                client,
                query: search,
                listOptions: SESSION_SEARCH_SCOPE,
                relatedChats: true,
              }),
            );
          const refresh = async () => {
            let changed: boolean;
            this.refreshRelated = () => {
              changed = true;
            };
            let delay = 500;
            while (isCurrent()) {
              changed = false;
              const related = await readRelated();
              if (!related || !isCurrent()) {
                return;
              }
              if (changed && !related.indexing) {
                continue;
              }
              this.sessionItems = relatedChatItems(related.sessions);
              this.sessionSearchStatus = related.indexing ? "finding" : null;
              this.changed();
              if (!related.indexing) {
                this.refreshRelated = () => {
                  void refresh().catch(reportFailure);
                };
                return;
              }
              await new Promise<void>((resolve) => {
                globalThis.setTimeout(resolve, delay);
              });
              delay = Math.min(5000, delay * 2);
            }
          };
          await refresh();
        }
      }
    } catch (error) {
      if (isCurrent()) {
        if (this.sessionSearchStatus === "finding") {
          reportFailure(error);
        } else {
          this.sessionSearchStatus = "words";
        }
        searchOutcome = classifyControlUiErrorOutcome(error) ?? "error";
      }
    } finally {
      if (this.activeSearchTiming?.requestId === requestId) {
        this.activeSearchTiming = null;
      } else {
        activeSearchTiming = null;
      }
      if (isCurrent()) {
        this.changed();
        activeSearchTiming?.finish(searchOutcome);
      } else {
        activeSearchTiming?.cancel();
      }
    }
  }

  readonly handleGlobalKeydown = (event: Event) => {
    if (!(event instanceof KeyboardEvent) || !this.element.isConnected || this.composing) {
      return;
    }
    if (!event.defaultPrevented && isCommandPaletteShortcut(event)) {
      event.preventDefault();
      if (!event.repeat) {
        this.togglePalette();
      }
    }
  };

  private updateMentionMenu(event?: InputEvent) {
    this.mentionMenu.syncDirectory(this.draft.mentionDirectory);
    if (this.modes.current !== "compose" || (!this.mentionMenu.open && !event)) {
      return;
    }
    const input = this.inputElement;
    if (
      !input ||
      this.composing ||
      event?.isComposing ||
      event?.inputType === "insertFromPaste" ||
      event?.inputType === "insertFromDrop"
    ) {
      this.mentionMenu.close();
      return;
    }
    this.mentionMenu.update(
      input,
      !event
        ? "selection"
        : event.inputType === "insertText" && event.data?.includes("@") === true
          ? "trigger"
          : "input",
    );
  }

  readProps() {
    const models = this.settledModels;
    const agentsList = this.context?.agents.state.agentsList;
    const gateway = this.context?.gateway.snapshot;
    return {
      ...this.props,
      basePath: this.context?.basePath ?? "",
      mainKey: resolveUiConfiguredMainKey({ agentsList, hello: gateway?.hello }),
      open: this.open,
      query: this.draft.message,
      searchQuery: this.searchQuery,
      searchDebouncing: this.composing || this.draft.message !== this.searchQuery,
      onFlushSearch: () =>
        this.scheduleSessionSearch(this.draft.message, true, this.mentionMenu.open, true),
      mode: this.modes.current,
      onModeChange: this.modes.choose,
      mentionMenu: this.mentionMenu,
      mentionHost: this.mentionHost,
      onMentionChange: this.notifyMentionChange,
      composing: this.composing,
      onBeforeInput: (event: InputEvent) => {
        const input = this.inputElement;
        this.mentionInput = input
          ? {
              value: input.value,
              start: input.selectionStart,
              end: input.selectionEnd,
              inputType: event.inputType,
            }
          : undefined;
      },
      onSelectionChange: () => this.updateMentionMenu(),
      onCompositionStart: () => {
        this.composing = true;
        this.invalidateSessionSearch();
        this.mentionMenu.close();
        this.changed();
      },
      onCompositionEnd: () => {
        this.composing = false;
        this.modes.follow();
        const wasOpen = this.mentionMenu.open;
        this.updateMentionMenu();
        if (!wasOpen) {
          this.scheduleSessionSearch(this.draft.message, false, this.mentionMenu.open, true);
        }
      },
      activeId: this.activeId,
      filter: this.filter,
      onFilterChange: (filter: PaletteFilter) => {
        this.filter = filter;
        this.activeId = null;
        if (
          this.activeSearchTiming &&
          this.sessionItems.some((item) => matchesFilter(item, filter))
        ) {
          const { handle } = this.activeSearchTiming;
          this.activeSearchTiming = null;
          handle.finish("ok");
        }
        this.changed();
      },
      agents: agentsList?.agents ?? [],
      agentIdentity: this.context?.agentIdentity,
      defaultAgentId:
        this.context?.agentSelection.state.selectedId ??
        resolveUiSelectedGlobalAgentId(gateway ?? {}),
      sessionItems: this.sessionItems,
      remoteSearchOffline:
        !this.gateway.connected && Boolean(normalizeOptionalString(this.searchQuery)),
      modelSearchError:
        this.gateway.connected && this.modelReader.failed ? t("palette.modelSearchFailed") : null,
      primaryModelSearch: models.hasSnapshot && !models.modelSelectionPolicy?.restricted,
      canAdmin: hasOperatorAdminAccess(gateway?.hello?.auth ?? null),
      nativeDeviceSettings: this.context?.nativeDeviceSettings ?? null,
      catalogItems: this.catalogItems,
      modelItems: this.modelItems,
      sessionSearchRead: this.sessionSearchRead,
      catalogSearchRead: this.catalogLoad?.read,
      modelSearchRead: this.modelSearchRead,
      catalogSearchPending: Boolean(this.catalogLoad?.pending.size),
      skillSearchFailed: this.gateway.connected && this.catalogFailures.has("skills"),
      pluginSearchFailed: this.gateway.connected && this.catalogFailures.has("plugins"),
      sessionSearchStatus: this.sessionSearchStatus,
      sessionSearchPartial: this.sessionSearchPartial,
      sessionSearchIndexing: this.sessionSearchIndexing,
      sessionSearchTruncation: this.sessionSearchTruncation,
      onToggle: this.togglePalette,
      onQueryChange: (query: string, event: InputEvent) => {
        this.draft.setMessage(
          query,
          updateHumanMentions(this.draft.message, query, this.draft.mentions, this.mentionInput),
        );
        this.mentionInput = undefined;
        this.updateMentionMenu(event);
      },
      onActiveIdChange: (id: string) => {
        this.activeId = id;
        this.changed();
      },
      pluginIconUrls: this.pluginIconUrls,
      onPluginIconError: (pluginId: string) => this.pluginIcons.handleError(pluginId),
      registerPluginIcon: (readId: () => string) => {
        this.pluginIconTiles.add(readId);
        const pluginId = readId();
        if (this.catalogItems.some((item) => item.pluginId === pluginId && item.hasPluginIcon)) {
          this.pluginIcons.load(pluginId);
        }
        return () => this.pluginIconTiles.delete(readId);
      },
      onInputRef: this.handleInputRef,
      draft: this.draft,
    };
  }
}
