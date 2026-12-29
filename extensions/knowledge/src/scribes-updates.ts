import { learningEstimate } from "./conversation-progress.js";
import type { Page } from "./page-context.js";
import { button, el } from "./page-dom.js";
import { changedLines, openConfirmDialog } from "./scribe-dialog.js";
import { needsUpdate, runScribeNow, updateScribe } from "./scribes-actions.js";
import { KEEP_CAUGHT_UP } from "./scribes-catalog.js";
import type { ScribeJob, ScribeSnapshot } from "./scribes-state.js";

const tried = new Map<string, Set<string>>();

export async function update(ui: Page, snapshot: ScribeSnapshot, agentId: string) {
  const { job } = snapshot;
  const gateway = ui.s.context.host.basePath;
  const revisions = tried.get(gateway) ?? new Set<string>();
  tried.set(gateway, revisions);
  const revision = job && `${job.id}:${job.configRevision ?? ""}`;
  if (!job || !revision || revisions.has(revision) || !needsUpdate(snapshot)) {
    return false;
  }
  revisions.add(revision);
  try {
    await updateScribe(ui.s.context.host, snapshot, job, agentId);
    ui.announce(`${snapshot.scribe.title}: updated for this version of Knowledge.`);
    return true;
  } catch (error) {
    ui.announce(
      `${snapshot.scribe.title}: the update failed. ${ui.errorText(error)} If its automation is gone, set it up again from Scribes.`,
    );
    return false;
  }
}

export function upgradeNotice(ui: Page, snapshot: ScribeSnapshot, job: ScribeJob, agentId: string) {
  const { scribe } = snapshot;
  const notice = el("div", undefined, "knowledge-notice scribe-update");
  notice.append(
    el(
      "span",
      `${scribe.title} runs on an automation an earlier version of Knowledge set up in a chat turn. Its scheduled runs can't read channel plugins such as Slack. Upgrading replaces it with one you own.`,
    ),
  );
  notice.append(
    replacementButton(ui, snapshot, "Upgrade automation…", "Upgrade", "automation upgraded", () =>
      updateScribe(ui.s.context.host, snapshot, job, agentId),
    ),
  );
  return notice;
}

export function replacementButton(
  ui: Page,
  snapshot: ScribeSnapshot,
  label: string,
  confirmLabel: string,
  done: string,
  replace: () => Promise<unknown>,
) {
  const { scribe } = snapshot;
  const control = button(
    label,
    () => {
      openConfirmDialog(
        `${confirmLabel} the automation for ${scribe.title}?`,
        `Its automation is replaced with one you own, in the same conversation, keeping its schedule, run message, options and on or off state. Runs then use your model account, and Recent runs starts over.`,
        confirmLabel,
        async () => {
          await replace();
          ui.announce(`${scribe.title}: ${done}.`);
          void ui.load();
        },
      );
    },
    "knowledge-button knowledge-small",
  );
  control.disabled = !ui.s.context.host.connection.canAdmin;
  return control;
}

export function messageDiff(before: string, after: string, context = 0) {
  const diff = el("pre", undefined, "scribe-prompt-text scribe-update-message");
  const lines = changedLines(before, after);
  let last = -1;
  for (const [at, line] of lines.entries()) {
    if (
      lines.slice(Math.max(0, at - context), at + context + 1).every(({ kind }) => kind === "same")
    ) {
      continue;
    }
    if (context && at > last + 1) {
      diff.append("…\n");
    }
    last = at;
    if (line.kind === "same") {
      diff.append(`  ${line.text}\n`);
      continue;
    }
    const removed = line.kind === "removed";
    diff.append(
      el(
        removed ? "del" : "ins",
        `${removed ? "−" : "+"} ${line.text}\n`,
        removed ? "scribe-diff-removed" : "scribe-diff-added",
      ),
    );
  }
  return diff;
}

export function updateNotice(
  ui: Page,
  snapshot: ScribeSnapshot,
  job: ScribeJob,
  agentId: string,
  next: string,
) {
  const { scribe } = snapshot;
  const notice = el("div", undefined, "knowledge-notice scribe-update");
  notice.append(
    el(
      "span",
      `New run instructions available. The saved run message for ${scribe.title} differs from what this version of Knowledge generates, so it was kept.`,
    ),
  );
  const diff = messageDiff(job.payload?.message ?? "", next);
  if (scribe.id === "conversations" && next.includes(KEEP_CAUGHT_UP)) {
    const switchMode = button(
      "Keep caught up",
      () => {
        switchMode.disabled = true;
        void updateScribe(ui.s.context.host, snapshot, job, agentId, { runMessage: next })
          .then(() => (job.enabled ? runScribeNow(ui.s.context.host, job) : undefined))
          .finally(() => {
            void ui.load();
          })
          .catch((error: unknown) => ui.announce(ui.errorText(error)));
      },
      "knowledge-button knowledge-small",
    );
    switchMode.disabled = !ui.s.context.host.connection.canAdmin || Boolean(job.state.runningAtMs);
    const details = el("details");
    details.append(el("summary", "Review instruction changes"), diff);
    const explanation = el("div");
    explanation.append(
      el(
        "span",
        `${learningEstimate()} This replaces the saved instructions. Your schedule becomes a recovery check.`,
      ),
      details,
    );
    notice.replaceChildren(explanation, switchMode);
    return notice;
  }
  const replace = button(
    "Replace with new…",
    () => {
      openConfirmDialog(
        "Replace with the new run instructions?",
        `Later runs of ${scribe.title} follow the new run message. These lines change; the saved message is not kept.`,
        "Replace with new",
        async () => {
          await updateScribe(ui.s.context.host, snapshot, job, agentId, { runMessage: next });
          ui.announce(`${scribe.title}: run message replaced.`);
          void ui.load();
        },
        diff,
      );
    },
    "knowledge-button knowledge-small",
  );
  replace.disabled = !ui.s.context.host.connection.canAdmin;
  notice.append(replace);
  return notice;
}
