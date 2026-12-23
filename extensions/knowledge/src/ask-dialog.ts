import { t } from "./i18n/index.js";
import type { Page } from "./page-context.js";
import { button, el, versionDate, type Detail, type History } from "./page-dom.js";

type AskRecord = Pick<NonNullable<Detail["record"]>, "id" | "title" | "kind" | "revision" | "hash">;
type Candidate = { id: string; title: string };
type Version = History["entries"][number];
type CreatedSession = { key?: string; runError?: unknown };

function initialRequest(
  record: AskRecord,
  correct: boolean,
  candidate?: Candidate,
  version?: Version,
) {
  if (version) {
    return `Bring back what this page lost since the ${versionDate(version.at)} version. Keep newer corrections and sources.`;
  }
  if (candidate) {
    return `Do "${record.title}" and "${candidate.title}" refer to the same subject? Check the evidence on both pages. Link them only if it supports that; don't merge on the handle alone.`;
  }
  return correct
    ? "Please check this saved claim against its evidence and correct or withdraw it if the evidence supports that.\n\nWhat I think is wrong: "
    : `What do you know about "${record.title}", and where did it come from?`;
}

function recordReference(record: AskRecord, candidate?: Candidate, version?: Version) {
  return `Record: ${record.title}\nID: ${record.id}\nRevision: ${record.revision}\nHash: ${record.hash}${candidate ? `\nCandidate: ${candidate.id}` : ""}${version ? `\nEarlier version: revision ${version.revision}, history sequence ${version.sequence}` : ""}`;
}

export function ask(
  ui: Page,
  record: AskRecord,
  correct = false,
  candidate?: Candidate,
  version?: Version,
) {
  const { s, root, agentName, askLabel } = ui;
  const host = s.context.host;
  root.querySelector(".knowledge-chat-handoff")?.remove();
  // SAFETY: only focus() is called on it, which every focusable HTML or SVG element implements.
  const previousFocus = document.activeElement as HTMLElement | null;
  const panel = el("dialog", undefined, "knowledge-chat-handoff knowledge-surface");
  panel.setAttribute(
    "aria-label",
    candidate
      ? t("knowledge.ask.checkMatch", { agent: agentName() ?? t("knowledge.common.yourAgent") })
      : correct
        ? t("knowledge.ask.correct", { agent: agentName() ?? t("knowledge.common.yourAgent") })
        : askLabel(Boolean(version)),
  );
  panel.append(el("h3", panel.getAttribute("aria-label")!));
  if (!version) {
    panel.append(
      el("p", t("knowledge.ask.body", { agent: agentName() ?? t("knowledge.common.yourAgent") })),
    );
  }
  const prompt = el("textarea");
  prompt.rows = 5;
  prompt.setAttribute("aria-label", t("knowledge.ask.request"));
  prompt.value = initialRequest(record, correct, candidate, version);
  const feedback = el("p");
  feedback.setAttribute("role", "status");
  const dismiss = () => {
    panel.close();
    panel.remove();
    previousFocus?.focus();
  };
  const send = button(t("knowledge.ask.send"), () => {
    void submit();
  });
  let sending = false;
  let createdKey: string | undefined;
  const requestText = () =>
    `${prompt.value.trim()}\n\n${recordReference(record, candidate, version)}`;
  const openSession = (sessionKey: string) => {
    dismiss();
    void host.sessions.refresh().catch(() => {});
    host.sessions.open({ sessionKey, agentId: s.agentId || undefined });
  };
  const refreshSend = () => {
    send.disabled = sending || Boolean(createdKey) || !prompt.value.trim();
  };
  prompt.addEventListener("input", refreshSend);
  async function submit() {
    if (send.disabled) {
      return;
    }
    sending = true;
    refreshSend();
    feedback.textContent = "";
    try {
      const created = await host.request<CreatedSession>("sessions.create", {
        agentId: s.agentId || undefined,
        message: requestText(),
      });
      if (!created?.key) {
        feedback.textContent = t("knowledge.ask.notStarted");
        return;
      }
      if (created.runError) {
        const sessionKey = (createdKey = created.key);
        feedback.textContent = t("knowledge.ask.notSent");
        const open = button(t("knowledge.ask.copyAndOpen"), () => {
          void copyAndOpen();
        });
        async function copyAndOpen() {
          open.disabled = true;
          try {
            await navigator.clipboard.writeText(requestText());
          } catch {
            feedback.textContent = t("knowledge.ask.copyFailed");
            open.disabled = false;
            return;
          }
          if (panel.open) {
            openSession(sessionKey);
          }
        }
        send.replaceWith(open);
        open.focus();
        return;
      }
      openSession(created.key);
    } catch {
      feedback.textContent = t("knowledge.ask.notConfirmed");
    } finally {
      sending = false;
      refreshSend();
    }
  }
  panel.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  const footer = el("div", undefined, "knowledge-actions");
  footer.append(button(t("knowledge.common.cancel"), dismiss, "knowledge-quiet"), send);
  panel.append(prompt, footer, feedback);
  root.append(panel);
  panel.showModal();
  prompt.focus();
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
}
