import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { browse } from "./browse-view.js";
import { browserContract } from "./browser-contract.js";
import { coalesceChanges } from "./change-refresh.js";
import type { FullOutputContract } from "./contract.js";
import { bindLocale, t } from "./i18n/index.js";
import { agentDisplayName } from "./knowledge-presentation.js";
import type { ImportAgent } from "./memory-switch.js";
import type { Page } from "./page-context.js";
import { button, el } from "./page-dom.js";
import { locationKey, locationParams, readLocation } from "./page-location.js";
import { refreshScope } from "./page-refresh.js";
import { createPageState, type RecentCursor, usesDefaultBrowseKind } from "./page-state.js";
import { captureReadingState } from "./reading-state.js";
import { recent } from "./recent-view.js";
import { showDetail } from "./record-view.js";
import { scheduleDefaultConsolidation } from "./scribes-actions.js";
import { scribes } from "./scribes-view.js";
import { temporalFilterForm, type TemporalSelection } from "./search-date-filters.js";
import { searchForm, searchResults } from "./search-view.js";
import { registerSessionPanel } from "./session-panel.js";
import { settings } from "./settings-view.js";
import { viewingClient } from "./store-view-client.js";
import { storeBar, storeLabel, storeNotice, storeOf, type SettingsSection } from "./stores-view.js";
import { icon } from "./ui-icons.js";
import "./control-ui.css";
import { commitContent, prepareLoading, showLoadingFailure } from "./view-frame.js";

export default defineControlUiPlugin({
  id: browserContract.pluginId,
  activate(host) {
    bindLocale(host);
    const base = createFeatureClient<FullOutputContract>(browserContract, host);
    const defaults = scheduleDefaultConsolidation(host, base).catch((error: unknown) => {
      if (!host.signal.aborted) {
        console.warn("Knowledge consolidation setup failed", host.redact(String(error)));
      }
    });
    const removeSessionPanel = registerSessionPanel(host);
    const removeNavigation = host.ui.registerNavigation({
      id: "knowledge",
      label: t("knowledge.common.knowledge"),
      page: { id: "overview" },
      icon: "knowledge",
    });
    function mountImport(container: HTMLElement) {
      const card = el("section", undefined, "knowledge-memory-import");
      const switchBackError = el("div", t("knowledge.scribes.switchBackFailed"));
      card.setAttribute("role", "status");
      card.hidden = true;
      container.append(card);
      let revision = 0;
      let rows: { agent: ImportAgent; element: HTMLElement; name?: string }[] = [];
      function renderNames() {
        if (!rows.length || card.hidden) {
          return;
        }
        const roster = host.agents.rows;
        for (const row of rows) {
          const { id, status, refusal } = row.agent;
          const name = agentDisplayName(id, roster) ?? id;
          if (name !== row.name) {
            row.name = name;
            row.element.textContent =
              t(`knowledge.scribes.importStatus.${status}`, { agent: name }) +
              (refusal ? ` ${host.redact(refusal)}` : "");
          }
        }
      }
      async function refresh(action: "status" | "retry" | "switchBack" = "status") {
        const request = ++revision;
        if (!host.connection.canAdmin || !host.connection.connected) {
          card.hidden = true;
          return;
        }
        try {
          const { agents = [], unavailable } = await host.request<{
            agents?: ImportAgent[];
            unavailable?: boolean;
          }>(`knowledge.memoryImport.${action}`);
          if (revision !== request) {
            return;
          }
          card.hidden = !agents.length && !unavailable;
          card.replaceChildren(el("strong", t("knowledge.scribes.importTitle")));
          if (unavailable) {
            card.append(el("div", t("knowledge.scribes.checkImport")));
          }
          rows = agents.map((agent) => {
            const element = el("div");
            card.append(element);
            return { agent, element };
          });
          renderNames();
          if (
            unavailable ||
            (agents.some((row) => row.status === "failed") &&
              agents.every((row) => row.status === "failed" || row.status === "imported"))
          ) {
            const actions = el("div", undefined, "knowledge-actions");
            actions.append(
              button(
                t("knowledge.scribes.retryImport"),
                () => void refresh("retry"),
                "knowledge-button knowledge-primary",
              ),
              button(t("knowledge.scribes.switchBack"), () => void refresh("switchBack")),
            );
            card.append(actions);
          }
        } catch {
          if (request === revision && !host.signal.aborted) {
            if (action === "switchBack") {
              card.append(switchBackError);
              return;
            }
            rows = [];
            card.hidden = false;
            card.replaceChildren(
              el("span", t("knowledge.scribes.checkImport")),
              button(t("knowledge.scribes.refreshImport"), () => void refresh()),
            );
          }
        }
      }
      let connected = host.connection.connected;
      const unsubscribe = host.subscribe(() => {
        const reconnected = host.connection.connected && !connected;
        connected = host.connection.connected;
        if (reconnected) {
          void refresh();
          return;
        }
        renderNames();
      });
      const unwatch = host.onEvent("plugin.knowledge.memory_import", () => void refresh());
      void refresh();
      return {
        dispose() {
          revision++;
          unsubscribe();
          unwatch();
          card.remove();
        },
      };
    }
    const removePage = host.ui.registerPage({
      id: "overview",
      label: t("knowledge.common.knowledge"),
      mount(container, initialContext) {
        const s = createPageState(initialContext, readLocation(initialContext.props));
        const feature = viewingClient(base, () => ({
          agent: s.viewing,
          defaultAgent: s.storesSnapshot?.defaultAgent,
        }));
        const root = el("section", undefined, "knowledge-page knowledge-copy-pending"),
          header = el("header", undefined, "knowledge-header"),
          title = el("div"),
          actions = el("div", undefined, "knowledge-actions");
        const subtitle = el("p", undefined, "knowledge-subtitle");
        title.append(el("h1", t("knowledge.common.knowledge"), "plugin-page-title"), subtitle);
        const status = el("span", "", "knowledge-status");
        status.hidden = true;
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        const settingsButton = button("", () => openSettings("stores"), "knowledge-icon-button");
        settingsButton.setAttribute("aria-label", t("knowledge.common.settings"));
        settingsButton.title = t("knowledge.page.settingsHint");
        settingsButton.append(icon("settings"));
        actions.append(status, settingsButton);
        const storeContext = el("div", undefined, "knowledge-store-slot");
        title.append(storeContext);
        const storePlaceholder = el(
          "div",
          undefined,
          "knowledge-store-bar knowledge-store-placeholder",
        );
        storePlaceholder.setAttribute("aria-hidden", "true");
        storePlaceholder.append(
          el("span", undefined, "knowledge-skeleton"),
          el("span", undefined, "knowledge-skeleton"),
        );
        storeContext.append(storePlaceholder);
        const announcer = el("p", "", "knowledge-visually-hidden");
        announcer.setAttribute("role", "status");
        announcer.setAttribute("aria-live", "polite");
        const nav = el("nav", undefined, "knowledge-tabs");
        nav.setAttribute("aria-label", t("knowledge.page.views"));
        const recentTab = button(
            t("knowledge.page.tabs.recent"),
            () => navigate("recent"),
            "knowledge-tab",
          ),
          browseTab = button(
            t("knowledge.page.tabs.browse"),
            () => navigate("browse"),
            "knowledge-tab",
          ),
          scribesTab = button(
            t("knowledge.page.tabs.scribes"),
            () => navigate("scribes"),
            "knowledge-tab",
          );
        for (const tab of [browseTab, scribesTab]) {
          const pending = el("span", undefined, "knowledge-tab-count knowledge-tab-count-pending");
          pending.setAttribute("aria-hidden", "true");
          tab.append(pending);
        }
        nav.append(recentTab, browseTab, scribesTab);
        const banner = el("p", "", "knowledge-notice"),
          toolbar = el("div", undefined, "knowledge-toolbar"),
          content = el("section", undefined, "knowledge-content");
        content.setAttribute("aria-label", t("knowledge.common.knowledge"));
        content.tabIndex = -1;
        banner.hidden = true;
        header.append(title, nav, actions);
        const body = el("div", undefined, "knowledge-page-body");
        const loading = el("div", "", "knowledge-loading knowledge-muted");
        loading.hidden = true;
        loading.setAttribute("role", "status");
        loading.setAttribute("aria-live", "polite");
        const memoryImport = mountImport(body);
        body.append(banner, toolbar, loading, content);
        root.append(header, body);
        container.append(root);
        const temporalSelection = (): TemporalSelection => ({
          since: s.since,
          until: s.until,
          timeField: s.timeField,
        });
        const updates = button(
          "",
          () => {
            updates.hidden = true;
            void load("background").then((ok) => {
              if (ok) {
                s.snapshot = s.pendingSnapshot;
                s.pendingSnapshot = undefined;
              }
            });
          },
          "knowledge-new-saves",
        );
        updates.hidden = true;
        toolbar.after(updates);
        const recentBack: RecentCursor[] = [];
        const recentExpanded = new Set<number | string>();
        const agentName = (id = s.agentId) => agentDisplayName(id, s.context.host.agents.rows);
        const askLabel = () =>
          t("knowledge.page.ask", { agent: agentName() ?? t("knowledge.common.yourAgent") });
        const searchPlaceholder = () =>
          t("knowledge.page.searchPlaceholder", {
            agent: agentName() ?? t("knowledge.common.yourAgent"),
          });
        const renderAgentCopy = () => {
          subtitle.textContent =
            s.storesSnapshot && storeOf(s.storesSnapshot, viewedAgent())?.kind === "named"
              ? t("knowledge.page.subtitleNamed")
              : t("knowledge.page.subtitle", {
                  agent: agentName() ?? t("knowledge.common.yourAgent"),
                });
          const input = root.querySelector<HTMLInputElement>(
            ".knowledge-search:not(.knowledge-search-compact) input",
          );
          if (input) {
            input.placeholder = searchPlaceholder();
          }
        };
        const viewKey = () =>
          JSON.stringify([
            s.viewing,
            s.expectedVault,
            s.scopeMismatch,
            s.storeState,
            s.tab,
            s.settingsSection,
            s.selectedId,
            s.scribe,
            s.tab === "browse" ? s.kind : undefined,
            s.type,
            s.offset,
            s.includeHistory,
            s.browseQuery,
            s.originFilter,
            s.query,
            s.recentCursor,
            s.since,
            s.until,
            s.timeField,
          ]);
        const evidenceLoaders = new WeakMap<HTMLDetailsElement, () => Promise<void>>();
        const live = (n: number) =>
          !s.disposed &&
          !s.context.signal.aborted &&
          (n === s.generation || n === s.displayGeneration) &&
          s.context.host.connection.connected;
        const errorText = (error: unknown) =>
          s.context.host.redact(error instanceof Error ? error.message : String(error));
        const failure = (error: unknown) => el("p", errorText(error), "knowledge-error");
        const empty = (heading: string, text: string) => {
          const n = el("div", undefined, "knowledge-empty");
          n.append(el("h2", heading), el("p", text));
          return n;
        };
        const currentLocation = () => ({
          agent: s.viewing,
          vault: s.expectedVault,
          tab: s.tab,
          record: s.selectedId,
          scribe: s.scribe,
          section: s.settingsSection,
          kind: s.kind,
          kindExplicit: s.kindExplicit,
          type: s.type,
          query: s.query,
          filter: s.browseQuery,
          history: s.includeHistory,
          origin: s.originFilter,
          offset: s.offset,
          back: s.browseBack.filter((n) => n < s.offset),
          cursor: s.recentCursor,
          since: s.since,
          until: s.until,
          timeField: s.timeField,
        });
        function writeLocation(replace = false) {
          if (!s.scopeChecked) {
            return;
          }
          const state = currentLocation(),
            key = locationKey(state);
          if (s.routeKey === key) {
            return;
          }
          s.routeKey = key;
          s.context.host.navigation.openPage(
            { id: "overview", params: locationParams(state) },
            { replace },
          );
        }
        function restoreLocation(props: Readonly<Record<string, string>>) {
          const next = readLocation(props),
            key = locationKey(next);
          if (key === s.routeKey) {
            return;
          }
          const sameScope =
            s.scopeChecked && next.agent === s.viewing && next.vault === s.expectedVault;
          s.routeKey = key;
          ({
            agent: s.viewing,
            vault: s.expectedVault,
            tab: s.tab,
            record: s.selectedId,
            scribe: s.scribe,
            section: s.settingsSection,
            kind: s.kind,
            kindExplicit: s.kindExplicit,
            type: s.type,
            query: s.query,
            filter: s.browseQuery,
            history: s.includeHistory,
            origin: s.originFilter,
            offset: s.offset,
            back: s.browseBack,
            cursor: s.recentCursor,
          } = next);
          ({ since: s.since, until: s.until, timeField: s.timeField } = next);
          ++s.generation;
          if (!sameScope) {
            ++s.statusGeneration;
          }
          ++s.suggestGeneration;
          s.loadingGeneration = 0;
          s.snapshot = undefined;
          s.searchSnapshot = undefined;
          recentBack.length = 0;
          recentExpanded.clear();
          updates.hidden = true;
          s.pendingSnapshot = undefined;
          root.querySelector("dialog")?.remove();
          if (!sameScope) {
            s.scopeChecked = false;
            s.scopeMismatch = false;
            s.identity = "";
            s.vocabulary = undefined;
            s.recordCount = 0;
            s.viewReady = false;
            s.mountedScreen = "";
            s.retainedViews.clear();
            content.replaceChildren();
          }
          renderToolbar();
          prepareLoading(ui, s.generation);
          if (sameScope) {
            void load();
          } else {
            void refresh();
          }
        }
        function navigate(next: typeof s.tab) {
          updates.hidden = true;
          s.pendingSnapshot = undefined;
          s.tab = next;
          s.selectedId = "";
          s.scribe = "";
          s.offset = 0;
          s.browseBack = [];
          if (next === "browse" && usesDefaultBrowseKind(s)) {
            s.kind = "page";
          }
          s.recentCursor = undefined;
          recentBack.length = 0;
          renderToolbar();
          void load();
        }
        function applyTemporal(next: TemporalSelection) {
          ({ since: s.since, until: s.until, timeField: s.timeField } = next);
          s.offset = 0;
          s.browseBack = [];
          s.searchSnapshot = undefined;
          renderToolbar();
          void load();
        }
        const displayName = (id: string) =>
          agentDisplayName(id, s.context.host.agents.rows) ??
          s.storesSnapshot?.agents.find((a) => a.id === id)?.name ??
          id;
        const viewedAgent = () => s.viewing || s.storesSnapshot?.defaultAgent || s.agentId;
        const announce = (text: string) => {
          announcer.textContent = "";
          announcer.textContent = text;
        };
        const ui: Page = {
          s,
          base,
          feature,
          root,
          content,
          loading,
          status,
          banner,
          announcer,
          updates,
          browseTab,
          scribesTab,
          recentBack,
          recentExpanded,
          evidenceLoaders,
          live,
          errorText,
          failure,
          empty,
          agentName,
          askLabel,
          searchPlaceholder,
          displayName,
          viewedAgent,
          announce,
          viewKey,
          open,
          load,
          refresh,
          renderToolbar,
          renderStoreContext,
          navigate,
          openSettings,
          writeLocation,
          temporalSelection,
        };
        function openSettings(section: SettingsSection) {
          s.settingsSection = section;
          navigate("settings");
        }
        function renderStoreContext() {
          const signature = JSON.stringify([
            s.storesSnapshot,
            viewedAgent(),
            s.storesSnapshot?.agents.map((agent) => displayName(agent.id)),
          ]);
          if (signature !== s.storeContextSignature) {
            s.storeContextSignature = signature;
            storeContext.replaceChildren();
            if (s.storesSnapshot?.agents.length) {
              storeContext.append(
                storeBar(s.storesSnapshot, viewedAgent(), displayName, selectAgent, () =>
                  openSettings("stores"),
                ),
              );
            }
          }
          renderAgentCopy();
        }
        function selectAgent(agent: string) {
          if (agent === viewedAgent()) {
            return;
          }
          ++s.statusGeneration;
          s.loadingGeneration = 0;
          s.viewing = agent;
          s.expectedVault = "";
          s.scopeChecked = false;
          s.scopeMismatch = false;
          s.identity = "";
          s.snapshot = undefined;
          ++s.generation;
          ++s.suggestGeneration;
          s.viewReady = false;
          s.vocabulary = undefined;
          s.recordCount = 0;
          s.browseBack = [];
          s.retainedViews.clear();
          root.querySelector(".knowledge-chat-handoff")?.remove();
          content.replaceChildren();
          const entry = s.storesSnapshot && storeOf(s.storesSnapshot, agent);
          announce(
            entry
              ? t("knowledge.page.viewingStore", {
                  agent: displayName(agent),
                  store: storeLabel(entry, displayName),
                })
              : t("knowledge.page.viewing", { agent: displayName(agent) }),
          );
          renderStoreContext();
          s.tab = s.tab === "settings" || s.tab === "scribes" ? s.tab : "recent";
          s.selectedId = "";
          s.scribe = "";
          s.offset = 0;
          s.recentCursor = undefined;
          recentBack.length = 0;
          renderToolbar();
          s.mountedScreen = "";
          prepareLoading(ui, s.generation);
          void refresh(false);
        }
        function open(id: string) {
          if (id && s.tab === "browse" && !s.selectedId && !s.kindExplicit) {
            s.kindExplicit = true;
            writeLocation(true);
          }
          if (s.tab === "settings" || s.tab === "scribes") {
            s.tab = "browse";
          }
          updates.hidden = true;
          s.pendingSnapshot = undefined;
          s.selectedId = id;
          renderToolbar();
          void load();
        }
        function renderToolbar() {
          recentTab.setAttribute("aria-pressed", String(!s.selectedId && s.tab === "recent"));
          browseTab.setAttribute("aria-pressed", String(!s.selectedId && s.tab === "browse"));
          scribesTab.setAttribute("aria-pressed", String(s.tab === "scribes"));
          toolbar.replaceChildren();
          ++s.suggestGeneration;
          clearTimeout(s.timer);
          s.timer = undefined;
          if (
            s.selectedId ||
            s.tab === "settings" ||
            s.tab === "scribes" ||
            s.tab === "browse" ||
            s.storeState !== "ready"
          ) {
            return;
          }
          toolbar.append(searchForm(ui));
          if (s.tab === "search") {
            toolbar.append(temporalFilterForm(temporalSelection(), applyTemporal));
          }
        }

        const reload = () => void load("background");
        async function load(mode?: "background" | "page"): Promise<boolean> {
          const background = mode === "background";
          if (s.disposed) {
            return false;
          }
          if (!s.scopeChecked) {
            prepareLoading(ui, s.generation);
            void refresh();
            return false;
          }
          writeLocation();
          const n = ++s.generation,
            nextView = viewKey(),
            nextScreen = JSON.stringify([s.tab, s.selectedId]);
          if (!s.context.host.connection.connected) {
            void refresh();
            return false;
          }
          if (!background) {
            s.connectionPages = 1;
            s.version = undefined;
          }
          const target = el("div");
          s.staging = target;
          s.loadingGeneration = n;
          if (!background) {
            prepareLoading(ui, n);
          }
          try {
            const outcome = await (async () => {
              if (s.scopeMismatch) {
                target.replaceChildren(
                  empty(t("knowledge.page.otherStoreTitle"), t("knowledge.page.otherStoreBody")),
                  button(t("knowledge.page.openCurrentStore"), () => {
                    s.expectedVault = "";
                    s.scopeChecked = false;
                    s.scopeMismatch = false;
                    s.selectedId = "";
                    s.tab = "recent";
                    s.offset = 0;
                    s.recentCursor = undefined;
                    void refresh(false);
                  }),
                );
                return;
              }
              if (s.tab === "settings") {
                return await settings(ui, n, target);
              }
              if (s.tab === "scribes") {
                return await scribes(ui, n, target);
              }
              if (s.storeState !== "ready") {
                target.replaceChildren(
                  storeNotice(
                    s.storesSnapshot && viewedAgent()
                      ? storeOf(s.storesSnapshot, viewedAgent())
                      : undefined,
                    s.storeState,
                    agentName() ?? t("knowledge.common.yourAgent"),
                    displayName,
                    () => openSettings("stores"),
                    () => void refresh(),
                  ),
                );
                return;
              }
              if (s.selectedId) {
                return await showDetail(ui, s.selectedId, n, target, s.connectionPages, background);
              }
              if (s.tab === "recent") {
                return await recent(ui, n, target);
              }
              if (s.tab === "browse") {
                return await browse(ui, n, target);
              }
              return await searchResults(ui, n, target);
            })();
            if (!live(n) || n !== s.generation) {
              return false;
            }
            if (outcome === "reload") {
              return await load(mode);
            }
            if (background) {
              let reading = captureReadingState(content);
              const retained = new Map(
                [...content.querySelectorAll<HTMLElement>("[data-preserve-signature]")].map(
                  (node) => [node.dataset.readingKey, node],
                ),
              );
              const reusable = (node: HTMLElement) => {
                const old = retained.get(node.dataset.readingKey);
                return old?.dataset.preserveSignature === node.dataset.preserveSignature
                  ? old
                  : undefined;
              };
              await Promise.all(
                [...target.querySelectorAll<HTMLDetailsElement>(".knowledge-claim > details")]
                  .filter((node) => reading.expanded(node) && !reusable(node.parentElement!))
                  .map((node) => evidenceLoaders.get(node)?.() ?? Promise.resolve()),
              );
              if (!live(n) || n !== s.generation) {
                return false;
              }
              const menu = content.querySelector<HTMLElement>(":popover-open");
              if (menu) {
                menu.addEventListener("toggle", reload, { once: true });
                return false;
              }
              reading = captureReadingState(content);
              for (const node of target.querySelectorAll<HTMLElement>(
                "[data-preserve-signature]",
              )) {
                const old = reusable(node);
                if (old) {
                  node.replaceWith(old);
                }
              }
              commitContent(ui, target);
              reading.restore(content);
            } else {
              const reading =
                mode !== "page" && s.displayScreen === nextScreen
                  ? captureReadingState(content)
                  : undefined;
              commitContent(ui, target);
              if (
                mode === "page" &&
                s.context.presented &&
                (document.activeElement === document.body || document.activeElement === content)
              ) {
                content.focus({ preventScroll: true });
                content.scrollIntoView({ block: "start" });
              } else {
                reading?.restore(content);
              }
            }
            s.displayGeneration = n;
            s.displayView = nextView;
            s.displayScreen = nextScreen;
            s.viewReady = true;
            return true;
          } catch (error) {
            if (live(n) && n === s.generation) {
              if (background) {
                status.textContent = t("knowledge.page.refreshFailed");
                status.hidden = false;
              } else {
                const restorePaneFocus = document.activeElement === content;
                showLoadingFailure(ui, error, () => {
                  if (restorePaneFocus) {
                    content.focus();
                  }
                  void load(mode);
                });
              }
            }
            return false;
          } finally {
            if (s.staging === target) {
              s.staging = undefined;
            }
            if (s.loadingGeneration === n) {
              s.loadingGeneration = 0;
              content.removeAttribute("aria-busy");
              if (!loading.querySelector(".knowledge-error")) {
                loading.hidden = true;
              }
            }
          }
        }
        function refresh(replaceLocation?: boolean) {
          return refreshScope(ui, replaceLocation);
        }
        let connected = s.context.host.connection.connected;
        const rosterKey = () =>
          JSON.stringify(
            s.context.host.agents.rows.map((agent) => [agent.id, agent.name, agent.identity?.name]),
          );
        let names = rosterKey();
        const unsubscribe = s.context.host.subscribe(() => {
          const nextNames = rosterKey(),
            namesChanged = names !== nextNames;
          names = nextNames;
          if (namesChanged) {
            renderAgentCopy();
          }
          if (namesChanged && s.viewReady && connected) {
            root.querySelector(".knowledge-chat-handoff")?.remove();
            void load("background");
          }
          if (connected !== s.context.host.connection.connected) {
            connected = s.context.host.connection.connected;
            ++s.suggestGeneration;
            toolbar.querySelector(".knowledge-suggestions")?.replaceChildren();
            void refresh();
          }
        });
        const changes = coalesceChanges(
          () => void refresh(),
          () => s.context.presented,
        );
        const unwatch = feature.on("changed", changes.changed);
        const resync = setInterval(() => {
          if (s.context.host.connection.connected && changes.active()) {
            void refresh();
          }
        }, 30000);
        const focusSearch = (event: KeyboardEvent) => {
          if (
            event.key !== "/" ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLTextAreaElement ||
            (event.target instanceof HTMLElement && event.target.isContentEditable)
          ) {
            return;
          }
          const input = root.querySelector<HTMLInputElement>("input[type=search]");
          if (input) {
            event.preventDefault();
            input.focus();
          }
        };
        document.addEventListener("keydown", focusSearch);
        renderToolbar();
        renderAgentCopy();
        prepareLoading(ui, s.generation);
        void defaults.then(() => refresh());
        return {
          update(next) {
            s.context = next;
            restoreLocation(next.props);
            changes.resume();
          },
          dispose() {
            document.removeEventListener("keydown", focusSearch);
            s.disposed = true;
            memoryImport.dispose();
            changes.dispose();
            ++s.generation;
            ++s.statusGeneration;
            ++s.suggestGeneration;
            clearTimeout(s.timer);
            clearInterval(resync);
            unwatch();
            unsubscribe();
            root.remove();
          },
        };
      },
    });
    const removeImport = host.ui.registerPage({
      id: "memory-import",
      label: t("knowledge.scribes.importTitle"),
      mount: mountImport,
    });
    return () => {
      removeImport();
      removeSessionPanel();
      removePage();
      removeNavigation();
    };
  },
});
