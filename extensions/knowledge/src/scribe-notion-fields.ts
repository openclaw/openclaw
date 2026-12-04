/** The Notion scribe's start dialog choices: how often, which pages, and how far back. */
import { t } from "./i18n/index.js";
import { choice, el } from "./page-dom.js";
import {
  defaultOptions,
  NOTION_SCHEDULE,
  type NotionCoverage,
  type NotionSince,
  type ScribeMode,
} from "./scribes-catalog.js";

const NOTION_SINCE: readonly NotionSince[] = ["7d", "30d", "today"];

/**
 * How often, which pages and the start date for the Notion scribe, from `initial` options when
 * given (pages the owner edited by default).
 */
export function notionFields(changed: () => void, initial = defaultOptions("notion")) {
  const state: { mode: ScribeMode; coverage: NotionCoverage; since: NotionSince } = {
    mode: "ongoing",
    coverage: initial.coverage,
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
      "scribe-notion-ongoing",
      t("knowledge.scribeDialog.keepLearning"),
      t("knowledge.scribeDialog.notion.ongoingHint"),
      false,
      set({ mode: "ongoing" }),
      true,
      "scribe-notion-often",
    ),
    choice(
      "radio",
      "scribe-notion-once",
      t("knowledge.scribeDialog.once"),
      t("knowledge.scribeDialog.notion.onceHint"),
      false,
      set({ mode: "once" }),
      false,
      "scribe-notion-often",
    ),
  );
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(
    el("legend", t("knowledge.scribeDialog.notion.which")),
    el("p", t("knowledge.scribeDialog.notion.connection"), "knowledge-muted"),
    choice(
      "radio",
      "scribe-notion-edited",
      t("knowledge.scribeDialog.notion.edited"),
      t("knowledge.scribeDialog.notion.editedHint"),
      false,
      set({ coverage: "edited" }),
      state.coverage === "edited",
      "scribe-notion-which",
    ),
    choice(
      "radio",
      "scribe-notion-created",
      t("knowledge.scribeDialog.notion.created"),
      t("knowledge.scribeDialog.notion.createdHint"),
      false,
      set({ coverage: "created" }),
      state.coverage === "created",
      "scribe-notion-which",
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const select = el("select", undefined, "scribe-select");
  for (const value of NOTION_SINCE) {
    const option = el("option", t(`knowledge.scribeDialog.notion.since.${value}`));
    option.value = value;
    option.selected = value === state.since;
    select.append(option);
  }
  select.addEventListener("change", () => {
    state.since = NOTION_SINCE.find((value) => value === select.value) ?? "7d";
    changed();
  });
  since.append(
    el("span", t("knowledge.scribeDialog.startingFrom")),
    select,
    el("small", t("knowledge.scribeDialog.notion.sinceHint")),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    options: () => ({
      coverage: state.coverage,
      since: state.since,
      schedule: initial.schedule ?? NOTION_SCHEDULE,
    }),
  };
}
