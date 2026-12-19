import { t } from "./i18n/index.js";
import { button, choice, el } from "./page-dom.js";
import { mailFields } from "./scribe-mail-fields.js";
import { notionFields } from "./scribe-notion-fields.js";
import { slackFields } from "./scribe-slack-fields.js";
import { ScribeActionError } from "./scribes-actions.js";
import {
  automaticMemoryPrompt,
  CONVERSATIONS_SCHEDULE,
  defaultOptions,
  GRANOLA_SCHEDULE,
  REVIEW_NIGHTLY_SCHEDULE,
  REVIEW_WEEKLY_SCHEDULE,
  runPrompt,
  scribeLabel,
  scribeSetup,
  setupPrompt,
  type ConversationScope,
  type ConversationSince,
  type GranolaMeetings,
  type GranolaSince,
  type MemorySource,
  type ReviewSchedule,
  type ScribeDefinition,
  type ScribeId,
  type ScribeMode,
  type ScribeOptions,
  type ScribePlugin,
  type ScribeSetup,
} from "./scribes-catalog.js";
import { neededPluginState, type PluginReadiness, type ScribeDetection } from "./scribes-state.js";
import { icon } from "./ui-icons.js";

export type StartDialogInput = {
  scribe: ScribeDefinition;
  agentName: string;
  detection: ScribeDetection;
  memorySources?: MemorySource[];
  memoryAutomatic?: true;
  memoryInstructions?: string | null;
  canWrite: boolean;
  canAdmin: boolean;
  basePath: string;
  start: (
    setup: ScribeSetup,
    text: string,
    options?: { automatic?: true; instructionsFromInput?: true },
  ) => Promise<void>;
};

export function scribeTile(scribe: ScribeDefinition, size = 36) {
  const tile = el("span", undefined, `knowledge-tile knowledge-tone-${scribe.tone}`);
  tile.style.setProperty("--tile-size", `${size}px`);
  tile.append(icon(scribe.icon, size >= 36 ? 18 : 15));
  return tile;
}

const PLUGIN_STATE: Record<PluginReadiness, string> = {
  missing: "knowledge.scribeDialog.plugin.missing",
  disabled: "knowledge.scribeDialog.plugin.disabled",
  "needs-sign-in": "knowledge.scribeDialog.plugin.needsSignIn",
  ready: "knowledge.scribeDialog.plugin.ready",
};
export const pluginStateText = (plugin: ScribePlugin, readiness: PluginReadiness) =>
  readiness === "ready" && plugin.checkedByRun
    ? t("knowledge.scribeDialog.plugin.on", { plugin: plugin.name })
    : t(PLUGIN_STATE[readiness], { plugin: plugin.name });

export const runCheckText = (plugin: ScribePlugin) =>
  plugin.checkedByRun &&
  t("knowledge.scribeDialog.plugin.runChecks", { checks: plugin.checkedByRun });

const PLUGIN_ACTION: Record<Exclude<PluginReadiness, "ready">, string> = {
  missing: "knowledge.scribeDialog.plugin.install",
  disabled: "knowledge.scribeDialog.plugin.turnOn",
  "needs-sign-in": "knowledge.scribeDialog.plugin.connect",
};

export function pluginButton(
  basePath: string,
  plugin: ScribePlugin,
  readiness: Exclude<PluginReadiness, "ready">,
  className = "knowledge-button knowledge-primary knowledge-small",
) {
  const href =
    readiness === "needs-sign-in" && plugin.channel
      ? `${basePath}/${plugin.channel.accountPath}`
      : `${basePath}/plugins/${plugin.catalogPath}`;
  return button(
    t(PLUGIN_ACTION[readiness], { plugin: plugin.name }),
    () => window.location.assign(href),
    className,
  );
}

export function dialogFrame(title: string, lead?: HTMLElement) {
  const dialog = el("dialog", undefined, "knowledge-store-dialog knowledge-surface scribe-dialog");
  // SAFETY: only focus() is called on it, which every focusable HTML or SVG element implements.
  const previousFocus = document.activeElement as HTMLElement | null;
  const heading = el("h3", title);
  heading.id = "knowledge-scribe-dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const head = el("div", undefined, "knowledge-store-dialog-head");
  const titleLine = el("span", undefined, "scribe-dialog-head");
  if (lead) {
    titleLine.append(lead);
  }
  titleLine.append(heading);
  const closeButton = button("", () => close(), "knowledge-icon-button");
  closeButton.setAttribute("aria-label", t("knowledge.common.close"));
  closeButton.append(icon("x", 14));
  head.append(titleLine, closeButton);
  const body = el("div", undefined, "knowledge-store-dialog-body"),
    feedback = el("p", "", "knowledge-dialog-feedback"),
    footer = el("div", undefined, "knowledge-actions");
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  const close = () => {
    dialog.close();
    dialog.remove();
    previousFocus?.focus();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.append(head, body, feedback, footer);
  return { dialog, body, feedback, footer, close };
}

export function show(dialog: HTMLDialogElement) {
  (document.querySelector(".knowledge-page") ?? document.body).append(dialog);
  dialog.showModal();
}

const SINCE: readonly ConversationSince[] = ["30d", "90d", "all", "today"];

export function conversationFields(
  detection: ScribeDetection,
  changed: () => void,
  initial = defaultOptions("conversations"),
) {
  const state: { mode: ScribeMode; scope: ConversationScope; since: ConversationSince } = {
    mode: "ongoing",
    scope: initial.scope,
    since: initial.since,
  };
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(el("legend", t("knowledge.scribeDialog.howOften")));
  often.append(
    choice(
      "radio",
      "scribe-often-ongoing",
      t("knowledge.scribeDialog.keepLearning"),
      t("knowledge.scribeDialog.conversations.ongoingHint"),
      false,
      () => {
        state.mode = "ongoing";
        changed();
      },
      true,
      "scribe-often",
    ),
    choice(
      "radio",
      "scribe-often-once",
      t("knowledge.scribeDialog.once"),
      t("knowledge.scribeDialog.conversations.onceHint"),
      false,
      () => {
        state.mode = "once";
        changed();
      },
      false,
      "scribe-often",
    ),
  );
  const { activeConversations: active, archivedConversations: archived } = detection;
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(el("legend", t("knowledge.scribeDialog.conversations.which")));
  which.append(
    choice(
      "radio",
      "scribe-which-active",
      t("knowledge.scribeDialog.conversations.active"),
      active === undefined
        ? t("knowledge.scribeDialog.conversations.activeHint")
        : t(
            active === 1
              ? "knowledge.scribeDialog.conversations.activeCountOne"
              : "knowledge.scribeDialog.conversations.activeCount",
            { count: active.toLocaleString() },
          ),
      false,
      () => {
        state.scope = "active";
        changed();
      },
      state.scope === "active",
      "scribe-which",
    ),
    choice(
      "radio",
      "scribe-which-all",
      t("knowledge.scribeDialog.conversations.all"),
      active === undefined || archived === undefined
        ? t("knowledge.scribeDialog.conversations.allHint")
        : t(
            active + archived === 1
              ? "knowledge.scribeDialog.conversations.allCountOne"
              : "knowledge.scribeDialog.conversations.allCount",
            { count: (active + archived).toLocaleString() },
          ),
      false,
      () => {
        state.scope = "all";
        changed();
      },
      state.scope === "all",
      "scribe-which",
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const select = el("select", undefined, "scribe-select");
  for (const value of SINCE) {
    const text = t(`knowledge.scribeDialog.conversations.since.${value}`);
    const option = el("option", text);
    option.value = value;
    select.append(option);
  }
  select.addEventListener("change", () => {
    state.since = SINCE.find((value) => value === select.value) ?? "30d";
    changed();
  });
  since.append(
    el("span", t("knowledge.scribeDialog.startingFrom")),
    select,
    el("small", t("knowledge.scribeDialog.conversations.skipped")),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    options: () => ({
      scope: state.scope,
      since: state.since,
      schedule: initial.schedule ?? CONVERSATIONS_SCHEDULE,
    }),
  };
}

const GRANOLA_SINCE: readonly GranolaSince[] = ["7d", "30d", "today"];

export function granolaFields(changed: () => void, initial = defaultOptions("granola")) {
  const state: { mode: ScribeMode; meetings: GranolaMeetings; since: GranolaSince } = {
    mode: "ongoing",
    meetings: initial.meetings,
    since: initial.since,
  };
  const set = (patch: Partial<typeof state>) => () => {
    Object.assign(state, patch);
    changed();
  };
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(
    el("legend", t("knowledge.scribeDialog.howOften")),
    choice(
      "radio",
      "scribe-granola-ongoing",
      t("knowledge.scribeDialog.keepLearning"),
      t("knowledge.scribeDialog.granola.ongoingHint"),
      false,
      set({ mode: "ongoing" }),
      true,
      "scribe-granola-often",
    ),
    choice(
      "radio",
      "scribe-granola-once",
      t("knowledge.scribeDialog.once"),
      t("knowledge.scribeDialog.granola.onceHint"),
      false,
      set({ mode: "once" }),
      false,
      "scribe-granola-often",
    ),
  );
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(
    el("legend", t("knowledge.scribeDialog.granola.which")),
    choice(
      "radio",
      "scribe-granola-mine",
      t("knowledge.scribeDialog.granola.mine"),
      t("knowledge.scribeDialog.granola.mineHint"),
      false,
      set({ meetings: "mine" }),
      state.meetings === "mine",
      "scribe-granola-which",
    ),
    choice(
      "radio",
      "scribe-granola-all",
      t("knowledge.scribeDialog.granola.all"),
      t("knowledge.scribeDialog.granola.allHint"),
      false,
      set({ meetings: "all" }),
      state.meetings === "all",
      "scribe-granola-which",
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const select = el("select", undefined, "scribe-select");
  for (const value of GRANOLA_SINCE) {
    const option = el("option", t(`knowledge.scribeDialog.granola.since.${value}`));
    option.value = value;
    select.append(option);
  }
  select.addEventListener("change", () => {
    state.since = GRANOLA_SINCE.find((value) => value === select.value) ?? "7d";
    changed();
  });
  since.append(
    el("span", t("knowledge.scribeDialog.startingFrom")),
    select,
    el("small", t("knowledge.scribeDialog.granola.skipped")),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    options: () => ({
      meetings: state.meetings,
      since: state.since,
      schedule: initial.schedule ?? GRANOLA_SCHEDULE,
    }),
  };
}

function pluginNotice(input: StartDialogInput) {
  const { scribe } = input;
  const readiness = neededPluginState(scribe, input.detection);
  if (!scribe.plugin || !readiness) {
    return undefined;
  }
  const state = pluginStateText(scribe.plugin, readiness);
  const notice = el("div", undefined, "knowledge-effect");
  notice.append(
    el(
      "p",
      readiness === "ready"
        ? t("knowledge.scribeDialog.plugin.readyNotice", { state, plugin: scribe.plugin.name })
        : t("knowledge.scribeDialog.plugin.blockedNotice", { state }),
    ),
  );
  const checks = runCheckText(scribe.plugin);
  if (checks) {
    notice.append(el("p", checks, "knowledge-muted"));
  }
  if (readiness !== "ready") {
    notice.append(pluginButton(input.basePath, scribe.plugin, readiness));
  }
  return { node: notice, ready: readiness === "ready" };
}

function reviewFields(changed: () => void) {
  let schedule: ReviewSchedule = REVIEW_WEEKLY_SCHEDULE;
  const pick = (value: ReviewSchedule) => () => {
    schedule = value;
    changed();
  };
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(el("legend", t("knowledge.scribeDialog.howOften")));
  often.append(
    choice(
      "radio",
      "scribe-review-weekly",
      t("knowledge.scribeDialog.review.weekly"),
      t("knowledge.scribeDialog.review.weeklyHint"),
      false,
      pick(REVIEW_WEEKLY_SCHEDULE),
      true,
      "scribe-review-often",
    ),
    choice(
      "radio",
      "scribe-review-nightly",
      t("knowledge.scribeDialog.review.nightly"),
      t("knowledge.scribeDialog.review.nightlyHint"),
      false,
      pick(REVIEW_NIGHTLY_SCHEDULE),
      false,
      "scribe-review-often",
    ),
  );
  return { nodes: [often], options: () => ({ schedule }) };
}

function memoryFields(
  { detection, agentName, memorySources, memoryAutomatic }: StartDialogInput,
  changed: () => void,
) {
  const sources = new Set<MemorySource>(memorySources ?? defaultOptions("memory").sources);
  const combined = memorySources === undefined;
  const toggle =
    (...keys: MemorySource[]) =>
    (checked: boolean) => {
      for (const key of keys) {
        if (checked) {
          sources.add(key);
        } else {
          sources.delete(key);
        }
      }
      changed();
    };
  const file = detection.memoryFile;
  const memoryNote =
    file === null
      ? t("knowledge.scribeDialog.memory.notFound", { agent: agentName })
      : file?.size !== undefined
        ? t("knowledge.scribeDialog.memory.size", {
            size: Math.max(1, Math.round(file.size / 1024)).toLocaleString(),
            agent: agentName,
          })
        : t("knowledge.scribeDialog.memory.hint");
  const picks = el("fieldset", undefined, "knowledge-choices");
  picks.append(el("legend", t("knowledge.scribeDialog.memory.what")));
  const saved = combined
    ? undefined
    : choice(
        "checkbox",
        "scribe-memory-saved",
        t("knowledge.scribeDialog.memory.includeSaved"),
        t("knowledge.scribeDialog.memory.includeSavedHint"),
        !sources.has("memory-md"),
        toggle("lancedb"),
        sources.has("lancedb"),
      );
  picks.append(
    choice(
      "checkbox",
      "scribe-memory-md",
      combined ? t("knowledge.scribeDialog.memory.combined") : "MEMORY.md",
      combined ? `${memoryNote} ${t("knowledge.scribeDialog.memory.saved")}` : memoryNote,
      false,
      (checked) => {
        if (saved) {
          const input = saved.querySelector("input")!;
          input.disabled = !checked;
          if (!checked) {
            input.checked = false;
          }
        }
        const update = saved && checked ? toggle("memory-md") : toggle("memory-md", "lancedb");
        update(checked);
      },
      sources.has("memory-md"),
    ),
    ...(saved ? [saved] : []),
    choice(
      "checkbox",
      "scribe-memory-daily",
      t("knowledge.scribeDialog.memory.daily"),
      t("knowledge.scribeDialog.memory.datedHint"),
      false,
      toggle("daily-notes"),
      sources.has("daily-notes"),
    ),
  );
  if (memoryAutomatic || sources.has("sessions")) {
    picks.append(
      choice(
        "checkbox",
        "scribe-memory-sessions",
        t("knowledge.scribeDialog.memory.history"),
        t(
          memoryAutomatic
            ? "knowledge.scribeDialog.memory.historyHint"
            : "knowledge.scribeDialog.memory.historyManualHint",
        ),
        false,
        toggle("sessions"),
        sources.has("sessions"),
      ),
    );
  }
  return {
    nodes: [picks],
    valid: () => sources.size > 0 && (memoryAutomatic === true || !sources.has("sessions")),
    options: () => ({
      sources: (["memory-md", "lancedb", "daily-notes", "sessions"] as const).filter((s) =>
        sources.has(s),
      ),
    }),
  };
}

function effectText(input: StartDialogInput, mode: ScribeMode) {
  const { scribe } = input;
  const effect = el("div", undefined, "knowledge-effect");
  const lead = el("p");
  const [before = "", after = ""] = t(
    mode === "once"
      ? "knowledge.scribeDialog.effect.once"
      : "knowledge.scribeDialog.effect.ongoing",
  ).split("{session}");
  lead.append(before, el("strong", scribeLabel(scribe)), after);
  effect.append(
    lead,
    el(
      "p",
      t(
        mode === "once"
          ? "knowledge.scribeDialog.effect.model"
          : "knowledge.scribeDialog.effect.modelOngoing",
      ),
      "knowledge-muted",
    ),
  );
  return effect;
}

function promptField(generate: () => string, changed: () => void, initial?: string) {
  const details = el("details", undefined, "scribe-prompt");
  const text = el("textarea", undefined, "scribe-prompt-text");
  text.rows = 14;
  text.spellcheck = false;
  text.setAttribute("aria-label", t("knowledge.scribeDialog.prompt"));
  const note = el("small");
  let edited = initial !== undefined;
  text.value = initial ?? "";
  const sync = () => {
    if (!edited) {
      text.value = generate();
    }
    note.textContent = edited
      ? t("knowledge.scribeDialog.promptEdited")
      : t("knowledge.scribeDialog.promptGenerated");
    reset.hidden = !edited;
  };
  const reset = button(
    t("knowledge.scribeDialog.useGenerated"),
    () => {
      edited = false;
      sync();
      changed();
    },
    "knowledge-quiet knowledge-small",
  );
  text.addEventListener("input", () => {
    if (!edited) {
      edited = true;
      sync();
    }
    changed();
  });
  const foot = el("span", undefined, "scribe-prompt-foot");
  foot.append(note, reset);
  details.append(el("summary", t("knowledge.scribeDialog.prompt")), text, foot);
  const discard = () => {
    edited = false;
    sync();
  };
  return { node: details, sync, discard, value: () => text.value, edited: () => edited };
}

export function openStartDialog(input: StartDialogInput) {
  const { scribe } = input;
  const frame = dialogFrame(
    t(`knowledge.scribes.catalog.${scribe.id}.dialogTitle`),
    scribeTile(scribe),
  );
  const effectSlot = el("div");
  const permission = el("p", "", "knowledge-muted");
  let mode: () => ScribeMode = () => scribe.modes[0]!;
  let options: () => ScribeOptions[ScribeId] = () => defaultOptions(scribe.id);
  let valid = () => true;
  let pluginReady = true;
  let starting = false;
  let instructionsUnavailable = input.memoryInstructions === null;
  const submit = button(
    t(`knowledge.scribes.catalog.${scribe.id}.submit`),
    () => void run(),
    "knowledge-button knowledge-primary",
  );
  const ready = () =>
    pluginReady &&
    (prompt.edited()
      ? Boolean(prompt.value().trim()) && (scribe.id !== "memory" || valid())
      : valid());
  const allowed = () => input.canWrite && (input.canAdmin || mode() === "once");
  const refresh = () => {
    if (instructionsUnavailable) {
      if (!prompt.edited() || prompt.value().trim()) {
        instructionsUnavailable = false;
        frame.feedback.textContent = "";
        frame.feedback.classList.remove("knowledge-error");
      } else {
        frame.feedback.textContent = t("knowledge.scribeDialog.promptUnavailable");
        frame.feedback.classList.add("knowledge-error");
      }
    }
    submit.disabled = starting || !allowed() || !ready();
    submit.textContent = t(
      starting
        ? "knowledge.scribeDialog.starting"
        : `knowledge.scribes.catalog.${scribe.id}.submit`,
    );
    effectSlot.replaceChildren(effectText(input, mode()));
    permission.textContent = !input.canWrite
      ? t("knowledge.scribes.needsWrite")
      : allowed()
        ? ""
        : t("knowledge.scribes.needsAdmin");
  };
  const setup = () => scribeSetup(scribe.id, mode(), options());
  const prompt = promptField(
    () =>
      scribe.id === "memory" && input.memoryAutomatic
        ? automaticMemoryPrompt()
        : mode() === "once"
          ? setupPrompt(setup())
          : runPrompt(setup()),
    refresh,
    input.memoryAutomatic
      ? input.memoryInstructions === null
        ? ""
        : input.memoryInstructions
      : undefined,
  );
  let shownMode = mode();
  const changed = () => {
    if (mode() !== shownMode) {
      shownMode = mode();
      prompt.discard();
    }
    prompt.sync();
    refresh();
  };
  frame.body.append(
    el("p", t(`knowledge.scribes.catalog.${scribe.id}.blurb`), "scribe-dialog-blurb"),
  );
  const notice = pluginNotice(input);
  if (notice) {
    frame.body.append(notice.node);
    pluginReady = notice.ready;
  }
  if (scribe.id === "conversations") {
    const fields = conversationFields(input.detection, changed);
    frame.body.append(...fields.nodes);
    mode = fields.mode;
    options = fields.options;
  } else if (scribe.id === "granola") {
    const fields = granolaFields(changed);
    frame.body.append(...fields.nodes);
    mode = fields.mode;
    options = fields.options;
  } else if (scribe.id === "mail") {
    const fields = mailFields(changed);
    frame.body.append(...fields.nodes);
    mode = fields.mode;
    options = fields.options;
  } else if (scribe.id === "notion") {
    const fields = notionFields(changed);
    frame.body.append(...fields.nodes);
    mode = fields.mode;
    options = fields.options;
  } else if (scribe.id === "slack") {
    const fields = slackFields(input.detection, changed);
    frame.body.append(...fields.nodes);
    mode = fields.mode;
    valid = fields.valid;
    options = fields.options;
  } else if (scribe.id === "claim-consolidation") {
    const fields = reviewFields(changed);
    frame.body.append(...fields.nodes);
    options = fields.options;
  } else if (scribe.id === "memory") {
    const fields = memoryFields(input, changed);
    frame.body.append(...fields.nodes);
    valid = fields.valid;
    options = fields.options;
  }
  shownMode = mode();
  prompt.sync();
  frame.body.append(prompt.node, effectSlot, permission);
  async function run() {
    if (starting || submit.disabled) {
      return;
    }
    starting = true;
    refresh();
    frame.feedback.textContent = "";
    frame.feedback.className = "knowledge-dialog-feedback";
    try {
      if (scribe.id === "memory" && input.memoryAutomatic) {
        await input.start(setup(), prompt.value(), {
          automatic: true,
          ...(prompt.edited() && { instructionsFromInput: true }),
        });
      } else {
        await input.start(setup(), prompt.value());
      }
      frame.close();
    } catch (error) {
      frame.feedback.textContent =
        error instanceof ScribeActionError
          ? error.message
          : t("knowledge.scribeDialog.startFailed");
      frame.feedback.classList.add("knowledge-error");
    } finally {
      starting = false;
      if (frame.dialog.open) {
        refresh();
      }
    }
  }
  frame.footer.append(
    button(t("knowledge.common.cancel"), () => frame.close(), "knowledge-quiet"),
    submit,
  );
  show(frame.dialog);
  refresh();
  (frame.dialog.querySelector<HTMLElement>("input:not(:disabled)") ?? submit).focus();
  return frame.dialog;
}

export function openConfirmDialog(
  title: string,
  text: string,
  confirmLabel: string,
  confirm: () => Promise<void>,
  detail?: Node,
) {
  const frame = dialogFrame(title);
  frame.body.append(el("p", text, "scribe-dialog-blurb"), ...(detail ? [detail] : []));
  const submit = button(
    confirmLabel,
    () => {
      submit.disabled = true;
      frame.feedback.textContent = "";
      frame.feedback.className = "knowledge-dialog-feedback";
      confirm().then(
        () => frame.close(),
        () => {
          submit.disabled = false;
          frame.feedback.textContent = t("knowledge.scribes.actionFailed");
          frame.feedback.classList.add("knowledge-error");
        },
      );
    },
    "knowledge-button knowledge-primary",
  );
  frame.footer.append(
    button(t("knowledge.common.cancel"), () => frame.close(), "knowledge-quiet"),
    submit,
  );
  show(frame.dialog);
  submit.focus();
  return frame.dialog;
}

export function changedLines(before: string, after: string) {
  const a = before.split("\n"),
    b = after.split("\n");
  const common = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i]![j] =
        a[i] === b[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const lines: { kind: "removed" | "added"; text: string }[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (i < a.length && (j === b.length || common[i + 1]![j]! >= common[i]![j + 1]!)) {
      lines.push({ kind: "removed", text: a[i++]! });
    } else {
      lines.push({ kind: "added", text: b[j++]! });
    }
  }
  return lines;
}
