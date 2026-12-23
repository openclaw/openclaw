import type { FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import { loadingPlaceholder } from "./loading-view.js";
import { markdownView } from "./markdown-view.js";
import type { Page } from "./page-context.js";
import {
  attachMenu,
  button,
  date,
  el,
  human,
  versionDate,
  withoutTitleHeading,
  type Detail,
  type History,
  type RecordDetail,
} from "./page-dom.js";
import { foldTimeline } from "./timeline-fold.js";
import { icon } from "./ui-icons.js";

type Revision = FeatureOutput<FullOutputContract, "revision">;

export function versionMenu(
  ui: Page,
  r: RecordDetail,
  links: Detail["links"],
  history: History,
  view: { head: HTMLElement; askButton: HTMLButtonElement; grid: HTMLElement },
) {
  const { s, feature, failure, askLabel, open, load } = ui;
  const { head, askButton, grid } = view;
  const items = new Map<string, HTMLButtonElement>();
  const menu = el("div", undefined, "knowledge-menu knowledge-surface knowledge-version-menu");
  const append = (entries: History["entries"]) => {
    for (const entry of entries) {
      if (!entry.hash || items.has(entry.hash)) {
        continue;
      }
      const current = entry.hash === r.hash;
      const item = button(
        "",
        () => {
          menu.hidePopover();
          s.version = current ? undefined : entry;
          void show();
          if (s.loadingGeneration) {
            void load("background");
          }
        },
        "knowledge-menu-item",
      );
      item.setAttribute("role", "menuitemradio");
      item.append(icon("check", 14), el("span", versionDate(entry.at, true)));
      if (current) {
        item.append(el("small", t("knowledge.browse.current")));
      }
      item.setAttribute("aria-checked", String(entry.hash === (s.version?.hash ?? r.hash)));
      items.set(entry.hash, item);
      menu.append(item);
    }
  };
  append(history.entries);
  if (items.size < 2) {
    return undefined;
  }
  const trigger = button("", () => {
    void loadOlder();
  });
  let next = history.nextOffset;
  async function loadOlder() {
    menu.querySelector(".knowledge-error")?.remove();
    while (next !== null) {
      const offset = next;
      next = null;
      try {
        const page = await feature.invoke("history", { id: r.id, offset, limit: 50 });
        append(page.entries);
        next = page.nextOffset;
      } catch (error) {
        menu.append(failure(error));
        next = offset;
        return;
      }
    }
  }
  const older = el("div", undefined, "knowledge-summary");
  grid.before(older);
  async function show() {
    const entry = s.version;
    const label = t("knowledge.record.versions");
    trigger.replaceChildren(icon("clock", 14));
    trigger.setAttribute("aria-label", label);
    trigger.title = label;
    if (entry) {
      const shown = versionDate(entry.at);
      trigger.append(shown, icon("chevronDown", 12));
      trigger.setAttribute("aria-label", `${label}: ${shown}`);
    }
    for (const [hash, item] of items) {
      item.setAttribute("aria-checked", String(hash === (entry?.hash ?? r.hash)));
    }
    askButton.lastChild!.textContent = askLabel(Boolean(entry));
    head.classList.toggle("knowledge-historical", Boolean(entry) || r.lifecycle !== "active");
    grid.hidden = Boolean(entry);
    older.hidden = !entry;
    if (!entry) {
      return;
    }
    older.replaceChildren(loadingPlaceholder("detail", t("knowledge.loading.record")));
    try {
      let raw = "";
      for (let offset: number | null = 0; offset !== null;) {
        const page: Revision = await feature.invoke("revision", {
          sequence: entry.sequence,
          offset,
          maxChars: 65536,
        });
        if (s.version !== entry) {
          return;
        }
        raw += page.raw ?? "";
        offset = page.content?.nextOffset ?? null;
      }
      const body = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
      older.replaceChildren(
        foldTimeline(markdownView(withoutTitleHeading(body, r.title), open, links)),
        el(
          "span",
          t("knowledge.panels.historyEntry", {
            revision: String(entry.revision),
            date: date(entry.at),
            provenance: human(entry.provenance),
          }),
          "knowledge-summary-meta",
        ),
      );
    } catch (error) {
      if (s.version === entry) {
        older.replaceChildren(failure(error));
      }
    }
  }
  const control = el("span", undefined, "knowledge-version-control");
  control.append(trigger, menu);
  attachMenu(trigger, menu);
  head.insertBefore(control, askButton.parentNode && askButton);
  return show();
}
