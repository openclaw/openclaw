import type { FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import { BODY_INPUT_MAX_CHARS } from "./limits.js";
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
import { compareLines, dialogFrame, show as openDialog } from "./scribe-dialog.js";
import { foldTimeline } from "./timeline-fold.js";
import { icon } from "./ui-icons.js";

type Revision = FeatureOutput<FullOutputContract, "revision">;
type Version = History["entries"][number] & { title: string; raw: string; body: string };

const lines = ({ title, body }: Version) => [
  `# ${title}`,
  ...withoutTitleHeading(body, title)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean),
];
const FENCE = /^\s*(?:```|~~~)/;
function outline(version: Version) {
  let above: { level: number; path: string }[] = [],
    fenced = false;
  return lines(version).map((line, at) => {
    const fence = FENCE.test(line),
      heading = fenced || fence ? null : /^(#{1,6})\s/.exec(line),
      level = heading ? heading[1]!.length : fenced && !fence ? 100 : 10 + line.search(/\S/);
    fenced = fenced !== fence;
    above = above.filter((parent) => parent.level < level);
    const path = [...above.slice(-1).map((parent) => parent.path), line].join("\n");
    if (at > 1 || level > 1) {
      above.push({ level, path });
    }
    return path;
  });
}

function folded(rows: HTMLElement[]) {
  if (rows.length < 2) {
    return rows;
  }
  const fold = el("details");
  fold.append(
    el("summary", t("knowledge.record.restore.unchanged", { count: String(rows.length) })),
    ...rows,
  );
  return [fold];
}

function restoreDiff(current: Version, saved: Version) {
  const parents = new Set<string>(),
    spellings = new Map<string, Set<string>>();
  const rows = compareLines(outline(current), outline(saved)).map(({ kind, text: path }) => {
    const above = path.split("\n"),
      line = above.pop()!,
      text = line.trim(),
      view = markdownView(FENCE.test(above.at(-1) ?? "") ? "" : text, () => {});
    view.querySelectorAll("a").forEach((link) => link.replaceWith(...link.childNodes));
    view.style.paddingInlineStart = `${line.search(/\S/)}ch`;
    const look = view.textContent?.trim() && view.innerHTML;
    if (kind !== "same") {
      above.forEach((_, at) => parents.add(above.slice(0, at + 1).join("\n")));
      spellings.set(look, (spellings.get(look) ?? new Set()).add(text));
    }
    return { kind, path, text, view, look };
  });
  const diff = el("div", undefined, "knowledge-version-diff knowledge-summary");
  let unchanged: HTMLElement[] = [];
  for (const { kind, path, text, view, look } of rows.slice(rows[0]!.kind === "same" ? 1 : 0)) {
    if (!look || (spellings.get(look)?.size ?? 0) > 1) {
      view.replaceChildren(text);
    }
    const row = el(kind === "removed" ? "del" : kind === "added" ? "ins" : "div");
    row.append(view);
    if (kind === "same" && !parents.has(path)) {
      unchanged.push(row);
    } else {
      diff.append(...folded(unchanged), row);
      unchanged = [];
    }
  }
  diff.append(...folded(unchanged));
  return diff;
}

function restoreDialog({ s, feature, load }: Page, at: string, current: Version, saved: Version) {
  const { dialog, body, feedback, footer, close } = dialogFrame(
    t("knowledge.record.restore.title", { date: versionDate(at) }),
  );
  const legend = el("p", undefined, "knowledge-version-diff knowledge-version-legend");
  legend.append(
    el("del", t("knowledge.record.restore.removed")),
    el("ins", t("knowledge.record.restore.returned")),
  );
  body.append(legend, restoreDiff(current, saved));
  const request = {
    requestId: crypto.randomUUID(),
    expectedVaultId: s.expectedVault,
    id: current.id,
    expectedRevision: current.revision,
    expectedHash: current.hash,
    title: saved.title,
    body: saved.body,
  };
  const submit = button(
    t("knowledge.record.restore.action"),
    () => void run(),
    "knowledge-button knowledge-primary",
  );
  async function run() {
    dialog.inert = true;
    feedback.replaceChildren();
    const state = await feature.invoke("save_page", request).then(
      (receipt) => receipt.state,
      () => "failed",
    );
    if (!dialog.isConnected) {
      return;
    }
    if (state === "published") {
      close();
      void load();
      return;
    }
    dialog.inert = false;
    submit.focus();
    feedback.textContent = t(
      `knowledge.record.restore.${state === "rejected" ? "tooLong" : "failed"}`,
    );
    feedback.classList.add("knowledge-error");
  }
  footer.append(button(t("knowledge.common.cancel"), close, "knowledge-quiet"), submit);
  openDialog(dialog);
}

export function versionMenu(
  ui: Page,
  r: RecordDetail,
  detail: Detail,
  history: History,
  view: { head: HTMLElement; askButton: HTMLButtonElement; grid: HTMLElement },
) {
  const { s, feature, failure, open, load } = ui;
  const { head, askButton, grid } = view;
  const currentEntry = history.entries.find((entry) => entry.hash === r.hash),
    currentSequence = currentEntry?.sequence;
  const menu = el("div", undefined, "knowledge-menu knowledge-surface knowledge-version-menu");
  const append = (entries: History["entries"]) => {
    for (const entry of entries.filter((saved) => saved.hash)) {
      const current = entry.sequence === currentSequence,
        label = versionDate(entry.at, true);
      const item = button(
        "",
        () => {
          menu.hidePopover();
          menu.querySelector('[aria-checked="true"]')?.setAttribute("aria-checked", "false");
          item.setAttribute("aria-checked", "true");
          const picked = (s.version = current ? undefined : entry);
          void show().catch((error: unknown) => {
            if (s.version === picked) {
              older.replaceChildren(failure(error));
            }
          });
          if (s.loadingGeneration) {
            void load("background");
          }
        },
        "knowledge-menu-item",
      );
      item.setAttribute("role", "menuitemradio");
      item.append(icon("check", 14), el("span", label));
      if (current) {
        item.append(el("small", t("knowledge.browse.current")));
      } else if (
        entries.some((other) => other !== entry && versionDate(other.at, true) === label)
      ) {
        item.append(
          el("small", t("knowledge.record.revision", { revision: String(entry.revision) })),
        );
      }
      item.setAttribute(
        "aria-checked",
        String(entry.sequence === (s.version?.sequence ?? currentSequence)),
      );
      menu.append(item);
    }
  };
  append(history.entries);
  if (menu.children.length < 2) {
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
  let versions: { current: Version; saved: Version };
  const restore = button(t("knowledge.record.restore.action"), () =>
    restoreDialog(ui, s.version!.at, versions.current, versions.saved),
  );
  askButton.after(restore);
  async function read(entry: History["entries"][number]): Promise<Version> {
    let raw = "",
      title = r.title;
    for (let offset: number | null = 0; offset !== null;) {
      const page: Revision = await feature.invoke("revision", {
        sequence: entry.sequence,
        offset,
        maxChars: 65536,
      });
      raw += page.raw ?? "";
      title = page.title ?? title;
      offset = page.content?.nextOffset ?? null;
    }
    const body = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
    return { ...entry, title, raw, body };
  }
  async function show() {
    const entry = s.version;
    trigger.replaceChildren(icon("clock", 14));
    if (entry) {
      trigger.append(versionDate(entry.at), icon("chevronDown", 12));
    }
    askButton.hidden = Boolean(entry);
    restore.hidden = true;
    head.classList.toggle("knowledge-historical", Boolean(entry) || r.lifecycle !== "active");
    for (const fact of head.querySelectorAll<HTMLElement>("h2 ~ *")) {
      fact.hidden = Boolean(entry);
    }
    head.querySelector("h2")!.textContent = r.title;
    grid.hidden = Boolean(entry);
    older.hidden = !entry;
    if (!entry) {
      return;
    }
    older.replaceChildren(loadingPlaceholder("detail", t("knowledge.loading.record")));
    const editable = r.kind === "page" && r.lifecycle === "active" && r.valid && s.writesEnabled;
    const [saved, current] = await Promise.all([
      read(entry),
      editable && currentEntry ? read(currentEntry) : undefined,
    ]);
    if (s.version !== entry) {
      return;
    }
    const { title, raw, body } = saved;
    const source = el("details", undefined, "knowledge-technical-details");
    source.append(el("summary", t("knowledge.files.viewMarkdown")), el("pre", raw));
    head.querySelector("h2")!.textContent = title;
    older.replaceChildren(
      foldTimeline(markdownView(withoutTitleHeading(body, title), open, detail.links)),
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
    if (current && body.length <= BODY_INPUT_MAX_CHARS) {
      versions = { current, saved };
      restore.hidden = lines(saved).join("\n") === lines(current).join("\n");
    }
  }
  const control = el("span", undefined, "knowledge-version-control");
  control.append(trigger, menu);
  attachMenu(trigger, menu);
  head.insertBefore(control, askButton.parentNode && askButton);
  return show();
}
