import { t } from "../i18n/index.ts";
import { copyToClipboard } from "../lib/clipboard.ts";

const COPIED_FOR_MS = 1500;
const ERROR_FOR_MS = 2000;
let latestCopyFocusAttempt = 0;
export function copyMarkdownLabel(): string {
  return t("chat.actions.copyAsMarkdown");
}

type CopyButtonTargets = {
  copy?: () => boolean;
  label?: HTMLElement;
  feedback?: HTMLElement;
  announcement?: HTMLElement;
  onFeedback?: (label: string | undefined) => void;
};

function readButtonLabel(button: HTMLButtonElement, targets: CopyButtonTargets) {
  return targets.label?.textContent ?? button.getAttribute("aria-label");
}

function setButtonLabel(
  button: HTMLButtonElement,
  targets: CopyButtonTargets,
  label: string,
  showFeedback = false,
) {
  const feedback = targets.feedback;
  if (feedback) {
    feedback.hidden = !showFeedback;
    feedback.textContent = label;
  }
  if (targets.announcement) {
    targets.announcement.textContent = showFeedback ? label : "";
  }
  targets.onFeedback?.(showFeedback ? label : undefined);
  const visibleLabel = targets.label?.lastChild;
  if (visibleLabel?.nodeType === Node.TEXT_NODE) {
    visibleLabel.nodeValue = label;
  } else {
    button.setAttribute("aria-label", label);
  }
}

export async function handleCopyButton(
  event: Event,
  text: string,
  idleLabel: string,
  targets: CopyButtonTargets = {},
) {
  // SAFETY: Callers bind this handler directly to native button click events.
  const button = event.currentTarget as HTMLButtonElement | null;
  if (!button || button.dataset.copyState === "copying") {
    return false;
  }
  const ownerDocument = button.ownerDocument;
  const restoreFocus = ownerDocument.activeElement === button;
  const focusAttempt = ++latestCopyFocusAttempt;

  const attempt = String(Number(button.dataset.copyAttempt ?? "0") + 1);
  button.dataset.copyAttempt = attempt;
  button.dataset.copyState = "copying";
  button.setAttribute("aria-busy", "true");
  button.disabled = true;
  setButtonLabel(button, targets, idleLabel);

  const isCurrent = () => button.isConnected && button.dataset.copyAttempt === attempt;
  const copied = targets.copy?.() || (await copyToClipboard(text, isCurrent));
  delete button.dataset.copyState;
  button.removeAttribute("aria-busy");
  button.disabled = false;
  if (!isCurrent()) {
    return false;
  }
  if (restoreFocus) {
    window.setTimeout(() => {
      const { activeElement, body } = ownerDocument;
      if (
        isCurrent() &&
        focusAttempt === latestCopyFocusAttempt &&
        (!activeElement || activeElement === body)
      ) {
        button.focus({ preventScroll: true });
      }
    }, 0);
  }

  button.dataset.copyState = copied ? "copied" : "error";
  const resetLabel = readButtonLabel(button, targets) ?? idleLabel;
  const feedbackLabel = t(copied ? "common.copied" : "common.copyFailed");
  setButtonLabel(button, targets, feedbackLabel, true);

  const duration = copied ? COPIED_FOR_MS : ERROR_FOR_MS;
  window.setTimeout(() => {
    if (!isCurrent()) {
      return;
    }
    delete button.dataset.copyState;
    const renderedLabel = readButtonLabel(button, targets);
    setButtonLabel(
      button,
      targets,
      renderedLabel && renderedLabel !== feedbackLabel ? renderedLabel : resetLabel,
    );
  }, duration);
  return copied;
}
