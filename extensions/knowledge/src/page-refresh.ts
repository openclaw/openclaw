import { t } from "./i18n/index.js";
import { loadVocabulary } from "./inspection-client.js";
import type { Page } from "./page-context.js";
import { el, time } from "./page-dom.js";
import { countScribesOn, renderScribesTab } from "./scribes-view.js";
import { storeLabel, storeOf } from "./stores-view.js";
import { showLoadingFailure } from "./view-frame.js";

const revealCopy = (ui: Page) => ui.root.classList.remove("knowledge-copy-pending");
const dropPendingCounts = (...tabs: HTMLElement[]) => {
  for (const tab of tabs) {
    tab.querySelector(".knowledge-tab-count-pending")?.remove();
  }
};

type Vocabulary = Awaited<ReturnType<typeof loadVocabulary>>;

async function loadTabCounts(ui: Page, vocabularyRequest: Promise<Vocabulary | null | undefined>) {
  const { s } = ui;
  const agent = ui.viewedAgent();
  const [, scribesOn] = await Promise.all([
    vocabularyRequest,
    s.scribesCountAgent === agent || s.tab === "scribes"
      ? undefined
      : countScribesOn(s.context.host, agent).catch(() => null),
  ]);
  return { agent, scribesOn };
}

function applyTabCounts(
  ui: Page,
  n: number,
  { agent, scribesOn }: Awaited<ReturnType<typeof loadTabCounts>>,
  ready: boolean,
  records: number,
) {
  const { s, browseTab, scribesTab } = ui;
  if (s.disposed || n !== s.statusGeneration) {
    return;
  }
  browseTab.replaceChildren(document.createTextNode(t("knowledge.page.tabs.browse")));
  if (ready) {
    const countBadge = el("span", records.toLocaleString(), "knowledge-tab-count");
    countBadge.setAttribute("aria-hidden", "true");
    browseTab.append(countBadge);
  }
  if (scribesOn !== undefined) {
    renderScribesTab(scribesTab, scribesOn ?? 0);
    s.scribesCountAgent = scribesOn === null ? "" : agent;
  }
}

export async function refreshScope(ui: Page, replaceLocation = true) {
  const {
    s,
    base,
    feature,
    root,
    content,
    status,
    banner,
    updates,
    recentBack,
    displayName,
    announce,
    viewKey,
    load,
    renderToolbar,
    renderStoreContext,
    writeLocation,
  } = ui;
  if (s.disposed) {
    return;
  }
  if (!s.context.host.connection.connected) {
    revealCopy(ui);
    dropPendingCounts(ui.browseTab, ui.scribesTab);
    ++s.statusGeneration;
    status.textContent = s.viewReady
      ? t("knowledge.page.reconnecting")
      : t("knowledge.page.offline");
    status.hidden = false;
    banner.hidden = false;
    banner.textContent = s.viewReady
      ? t("knowledge.page.unreachableRetrying", {
          time: s.lastChecked ? time(s.lastChecked) : t("knowledge.page.unknownTime"),
        })
      : t("knowledge.page.unreachable");
    return;
  }
  if (s.refreshing) {
    s.refreshAgain = true;
    s.pendingReplaceLocation &&= replaceLocation;
    return;
  }
  s.refreshing = true;
  const n = ++s.statusGeneration;
  let observedGeneration = s.generation;
  try {
    const viewingBefore = s.viewing,
      factsBefore = s.storesSnapshot;
    let statusRequest = !s.viewing || s.storesSnapshot ? feature.invoke("status", {}) : undefined;
    statusRequest?.catch(() => undefined);
    const stores = await base
      .invoke("stores_snapshot", { includeRecordCounts: false })
      .catch(() => undefined);
    if (s.disposed || n !== s.statusGeneration || !s.context.host.connection.connected) {
      return;
    }
    if (stores) {
      s.storesSnapshot = stores;
      if (!s.viewing && !stores.defaultAgent) {
        const supported = stores.agents.filter((a) => a.supported),
          selected = s.context.host.agents.selectedId;
        s.viewing = (supported.find((a) => a.id === selected)?.id ?? supported[0]?.id)!;
      }
      renderStoreContext();
    }
    if (
      !statusRequest ||
      s.viewing !== viewingBefore ||
      (factsBefore && s.storesSnapshot?.defaultAgent !== factsBefore.defaultAgent)
    ) {
      statusRequest = feature.invoke("status", {});
    }
    const report = await statusRequest;
    if (s.disposed || n !== s.statusGeneration || !s.context.host.connection.connected) {
      return;
    }
    const nextIdentity = JSON.stringify([report.agent, report.vault, report.scope]);
    if (s.identity && s.identity !== nextIdentity) {
      ++s.generation;
      ++s.suggestGeneration;
      root.querySelector(".knowledge-chat-handoff")?.remove();
      if (!s.expectedVault) {
        s.selectedId = "";
        s.kindExplicit &&= Boolean(s.type || s.browseQuery || s.originFilter || s.includeHistory);
        if (s.tab !== "settings" && s.tab !== "scribes") {
          s.tab = "recent";
        }
        s.offset = 0;
        s.recentCursor = undefined;
        recentBack.length = 0;
        s.browseBack = [];
      }
      s.snapshot = undefined;
      s.viewReady = false;
      s.vocabulary = undefined;
      s.vocabularyRequest = undefined;
      s.recordCount = 0;
      s.retainedViews.clear();
      content.replaceChildren();
      renderToolbar();
      const entry = s.storesSnapshot && storeOf(s.storesSnapshot, report.agent);
      observedGeneration = s.generation;
      announce(
        t(
          s.expectedVault && s.expectedVault !== report.vault
            ? "knowledge.page.storeChangedLink"
            : "knowledge.page.storeChanged",
          {
            agent: displayName(report.agent),
            store: entry ? storeLabel(entry, displayName) : t("knowledge.page.anotherStore"),
          },
        ),
      );
    }
    const stateChanged = s.storeState !== report.store;
    s.scopeMismatch = Boolean(s.expectedVault && report.vault && s.expectedVault !== report.vault);
    s.scopeChecked = true;
    s.viewing = report.agent;
    if (!s.expectedVault && report.vault) {
      s.expectedVault = report.vault;
    }
    s.identity = nextIdentity;
    s.agentId = report.agent;
    s.storeState = report.store;
    s.recordCount = report.records;
    renderStoreContext();
    revealCopy(ui);
    writeLocation(replaceLocation);
    if (stateChanged) {
      renderToolbar();
    }
    s.lastChecked = new Date().toISOString();
    status.textContent = "";
    status.hidden = true;
    banner.hidden = true;
    banner.textContent = "";
    const unchanged = Boolean(
      s.viewReady &&
      s.displayView === viewKey() &&
      report.snapshot &&
      s.snapshot === report.snapshot,
    );
    const ready = s.storeState === "ready" && !s.scopeMismatch;
    const readVocabulary = ready && (!unchanged || !s.vocabulary);
    const vocabularyRequest = readVocabulary
      ? (s.vocabularyRequest = loadVocabulary(feature)
          .then((vocabulary) => {
            if (!s.disposed && n === s.statusGeneration) {
              s.vocabulary = vocabulary;
            }
            return vocabulary;
          })
          .catch((error: unknown) => {
            if (n === s.statusGeneration) {
              s.vocabulary = undefined;
            }
            throw error;
          })
          .finally(() => {
            if (n === s.statusGeneration) {
              s.vocabularyRequest = undefined;
            }
          }))
      : Promise.resolve(undefined);
    vocabularyRequest.catch(() => undefined);
    const counts =
      readVocabulary || !ready || s.scribesCountAgent !== ui.viewedAgent()
        ? loadTabCounts(
            ui,
            vocabularyRequest.catch(() => null),
          ).then((found) => applyTabCounts(ui, n, found, ready, report.records))
        : undefined;
    const reloadView = async () => {
      if (s.disposed || n !== s.statusGeneration) {
        return;
      }
      if (
        s.tab === "scribes" &&
        s.viewReady &&
        !s.loadingGeneration &&
        s.displayView === viewKey()
      ) {
        await load(true);
        return;
      }
      if (s.loadingGeneration || unchanged) {
        return;
      }
      if (s.storeState !== "ready") {
        if (!s.viewReady || s.displayView !== viewKey()) {
          await load();
        }
        return;
      }
      if (s.scopeMismatch) {
        await load();
        return;
      }
      if (s.generation !== observedGeneration || s.loadingGeneration) {
        return;
      }
      if (
        s.viewReady &&
        s.displayView === viewKey() &&
        s.tab === "recent" &&
        !s.selectedId &&
        !s.recentCursor
      ) {
        const recent = await feature.invoke("recent", { limit: 50, groupBySource: true });
        if (s.disposed || n !== s.statusGeneration || s.generation !== observedGeneration) {
          return;
        }
        const count = recent.items.filter((item) => item.sequence > s.recentSequence).length;
        s.pendingSnapshot = report.snapshot;
        updates.textContent = count
          ? t(count === 1 ? "knowledge.page.activityUpdate" : "knowledge.page.activityUpdates", {
              count: `${count}${recent.nextBefore !== null ? "+" : ""}`,
            })
          : t("knowledge.page.changedShow");
        updates.hidden = false;
        return;
      }
      if (await load(s.viewReady && s.displayView === viewKey())) {
        s.snapshot = report.snapshot;
      }
    };
    const view =
      readVocabulary && s.tab === "browse" && !s.selectedId
        ? vocabularyRequest.then(reloadView)
        : reloadView();
    await Promise.all([counts, view]);
  } catch (error) {
    revealCopy(ui);
    dropPendingCounts(ui.browseTab, ui.scribesTab);
    if (!s.disposed && n === s.statusGeneration) {
      status.textContent = t("knowledge.page.refreshFailed");
      status.hidden = false;
      if (!s.viewReady) {
        showLoadingFailure(ui, error, () => {
          void refreshScope(ui);
        });
      }
    }
  } finally {
    s.refreshing = false;
    if (s.refreshAgain) {
      s.refreshAgain = false;
      const replace = s.pendingReplaceLocation;
      s.pendingReplaceLocation = true;
      void refreshScope(ui, replace);
    }
  }
}
