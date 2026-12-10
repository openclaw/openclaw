import { metadataBlock } from "./claim-view.js";
import { t } from "./i18n/index.js";
import type { Page } from "./page-context.js";
import { button, el, type RecordDetail } from "./page-dom.js";
import { icon } from "./ui-icons.js";

/** The File details disclosure: identity facts, raw Markdown and revision history slots. */
export function fileDetails(ui: Page, r: RecordDetail, id: string, n: number) {
  const { s, feature, failure } = ui;
  const files = el("details", undefined, "knowledge-file-details");
  files.dataset.readingKey = `files:${id}`;
  files.dataset.preserveSignature = `${r.hash}:${r.valid}`;
  const fileSummary = el("summary", t("knowledge.files.details"));
  fileSummary.append(icon("chevronDown", 12));
  files.append(fileSummary);
  const filePanel = el("div", undefined, "knowledge-surface knowledge-file-panel"),
    fileActions = el("div", undefined, "knowledge-file-actions");
  const dl = el("dl");
  for (const [label, value] of [
    [t("knowledge.files.file"), r.path],
    [t("knowledge.files.id"), r.id],
    [t("knowledge.files.revision"), String(r.revision)],
  ]) {
    dl.append(el("dt", label), el("dd", value));
  }
  const checkpointValue = el("dd", t("knowledge.files.checking"));
  dl.append(el("dt", t("knowledge.files.history")), checkpointValue);
  filePanel.append(dl);
  const technical = el("details", undefined, "knowledge-technical-details");
  technical.append(
    el("summary", t("knowledge.files.technical")),
    el("p", t("knowledge.files.lifecycle", { lifecycle: r.lifecycle })),
    el("code", `SHA-256: ${r.hash}`),
    metadataBlock(ui, id, n),
  );
  let next: number | null = 0;
  let readError: HTMLParagraphElement | undefined;
  const text = el("pre");
  text.tabIndex = 0;
  const raw = button(t("knowledge.files.viewMarkdown"), () => {
    void read(raw);
  });
  const more = button(t("knowledge.files.readMore"), () => {
    void read(more);
  });
  const canPresent = () =>
    !s.disposed && filePanel.isConnected && s.context.host.connection.connected;
  async function read(action: HTMLButtonElement) {
    if (next === null || action.getAttribute("aria-disabled") === "true") {
      return;
    }
    action.setAttribute("aria-disabled", "true");
    try {
      const page = await feature.invoke("record_detail", {
        id,
        view: "raw",
        metadataView: "none",
        offset: next,
        maxChars: 65536,
      });
      if (!canPresent()) {
        return;
      }
      if (page.record?.hash !== r.hash) {
        throw new Error(t("knowledge.files.changed"));
      }
      readError?.remove();
      readError = undefined;
      text.textContent += page.record.raw ?? "";
      next = page.content.nextOffset;
      if (action === raw) {
        filePanel.append(text);
        if (next !== null) {
          filePanel.append(more);
        }
      }
      if (action === raw || next === null) {
        if (files.open && document.activeElement === action) {
          text.focus({ preventScroll: true });
        }
        if (action === raw) {
          raw.disabled = true;
        } else {
          more.remove();
        }
      }
    } catch (error) {
      if (canPresent()) {
        const message = failure(error);
        if (readError) {
          readError.replaceWith(message);
        } else {
          filePanel.append(message);
        }
        readError = message;
      }
    } finally {
      action.removeAttribute("aria-disabled");
    }
  }
  raw.prepend(icon("fileText", 14));
  const historyList = el("div", undefined, "knowledge-history-list");
  historyList.hidden = true;
  const historyButton = button(
    t("knowledge.files.history"),
    () => {
      historyList.hidden = !historyList.hidden;
      historyButton.setAttribute("aria-expanded", String(!historyList.hidden));
    },
    "knowledge-quiet",
  );
  historyButton.prepend(icon("clock", 14));
  historyButton.setAttribute("aria-expanded", "false");
  fileActions.append(raw, historyButton);
  filePanel.append(fileActions, historyList, technical);
  files.append(filePanel);
  return { files, filePanel, checkpointValue, historyList, technical };
}
