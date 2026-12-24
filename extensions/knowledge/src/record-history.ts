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
import { dialogFrame, show as openDialog } from "./scribe-dialog.js";
import { foldTimeline } from "./timeline-fold.js";
import { icon } from "./ui-icons.js";

type Revision = FeatureOutput<FullOutputContract, "revision">;
type Version = History["entries"][number] & { title: string; raw: string; body: string };

const lines = (body: string) => body.split(/\r?\n/).filter((line) => line.trim());
function outline(body: string) {
  const rows: { text: string; level: number; above: number[]; key: string }[] = [];
  let above: number[] = [],
    fenced = false;
  for (const text of lines(body)) {
    const fence = /^\s*(?:```|~~~)/.test(text),
      heading = fenced || fence ? null : /^(#{1,6})\s/.exec(text),
      level = heading ? heading[1]!.length : 10 + text.search(/\S/);
    fenced = fenced !== fence;
    above = above.filter((at) => rows[at]!.level < level);
    const key = [...above.map((at) => rows[at]!.text), text].join("\n");
    rows.push({ text, level, above, key });
    if (level > 1 || rows.length > 1) {
      above = [...above, rows.length - 1];
    }
  }
  return rows;
}

function changedLines(current: string, saved: string) {
  const before = outline(current),
    after = outline(saved);
  const shared = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      shared[i]![j] =
        before[i]!.key === after[j]!.key
          ? shared[i + 1]![j + 1]! + 1
          : Math.max(shared[i + 1]![j]!, shared[i]![j + 1]!);
    }
  }
  const removed: number[] = [],
    returned: number[] = [];
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    if (before[i]?.key === after[j]?.key) {
      i++;
      j++;
    } else if (j === after.length || (shared[i + 1]?.[j] ?? -1) >= shared[i]![j + 1]!) {
      removed.push(i++);
    } else {
      returned.push(j++);
    }
  }
  const gone = new Set(removed.map((at) => before[at]!.text)),
    moved = new Set(returned.map((at) => after[at]!.text).filter((text) => gone.has(text)));
  const changes = (rows: typeof before, changed: number[]) =>
    [
      ...new Set(
        changed.flatMap((at) => (moved.has(rows[at]!.text) ? [...rows[at]!.above, at] : at)),
      ),
    ]
      .toSorted((a, b) => a - b)
      .map((at) => rows[at]!.text);
  return [changes(before, removed), changes(after, returned)] as const;
}

function restoreDialog({ s, feature, load }: Page, at: string, current: Version, saved: Version) {
  const { dialog, body, feedback, footer, close } = dialogFrame(
    t("knowledge.record.restore.title", { date: versionDate(at) }),
  );
  const [removed, returned] = changedLines(current.body, saved.body);
  if (current.title !== saved.title) {
    removed.unshift(current.title);
    returned.unshift(saved.title);
  }
  for (const [label, text] of [
    [t("knowledge.record.restore.removed"), removed],
    [t("knowledge.record.restore.returned"), returned],
  ] as const) {
    if (text.length) {
      const section = el("section", undefined, "knowledge-version-changes");
      section.append(el("h4", label), el("pre", text.join("\n")));
      body.append(section);
    }
  }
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
      restore.hidden =
        title === current.title && lines(body).join("\n") === lines(current.body).join("\n");
    }
  }
  const control = el("span", undefined, "knowledge-version-control");
  control.append(trigger, menu);
  attachMenu(trigger, menu);
  head.insertBefore(control, askButton.parentNode && askButton);
  return show();
}
