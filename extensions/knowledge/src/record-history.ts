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
  const seen = new Set<string>();
  const menu = el("div", undefined, "knowledge-menu knowledge-surface knowledge-version-menu");
  const append = (entries: History["entries"]) => {
    for (const entry of entries) {
      if (!entry.hash || seen.has(entry.hash)) {
        continue;
      }
      seen.add(entry.hash);
      const current = entry.hash === r.hash;
      const item = button(
        "",
        () => {
          menu.hidePopover();
          menu.querySelector('[aria-checked="true"]')?.setAttribute("aria-checked", "false");
          item.setAttribute("aria-checked", "true");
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
      menu.append(item);
    }
  };
  append(history.entries);
  if (seen.size < 2) {
    return undefined;
  }
  const trigger = button("", () => {
    void loadOlder();
  });
  trigger.title = t("knowledge.record.versions");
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
    trigger.replaceChildren(icon("clock", 14));
    if (entry) {
      trigger.append(versionDate(entry.at), icon("chevronDown", 12));
    }
    askButton.lastChild!.textContent = askLabel();
    head.classList.toggle("knowledge-historical", Boolean(entry) || r.lifecycle !== "active");
    for (const detail of head.querySelectorAll<HTMLElement>("h2 ~ *")) {
      detail.hidden = Boolean(entry);
    }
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
      const source = el("details", undefined, "knowledge-technical-details");
      source.append(el("summary", t("knowledge.files.viewMarkdown")), el("pre", raw));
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
        source,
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
