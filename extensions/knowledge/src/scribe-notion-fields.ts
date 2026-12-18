import { t } from "./i18n/index.js";
import { choice, el } from "./page-dom.js";
import { renderScheduleFields, statePatcher } from "./scribe-schedule-fields.js";
import {
  defaultOptions,
  NOTION_SCHEDULE,
  type NotionCoverage,
  type NotionSince,
  type ScribeMode,
} from "./scribes-catalog.js";

const NOTION_SINCE: readonly NotionSince[] = ["7d", "30d", "today"];

export function notionFields(changed: () => void, initial = defaultOptions("notion")) {
  const state: { mode: ScribeMode; coverage: NotionCoverage; since: NotionSince } = {
    mode: "ongoing",
    coverage: initial.coverage,
    since: initial.since,
  };
  const set = statePatcher(state, changed);
  const { often, since } = renderScheduleFields({
    localized: true,
    group: "scribe-notion-often",
    ongoingId: "scribe-notion-ongoing",
    onceId: "scribe-notion-once",
    ongoingHint: t("knowledge.scribeDialog.notion.ongoingHint"),
    onceHint: t("knowledge.scribeDialog.notion.onceHint"),
    onMode: (mode) => set({ mode })(),
    sinceValues: NOTION_SINCE,
    sinceLabel: (value) => t(`knowledge.scribeDialog.notion.since.${value}`),
    sinceSelected: state.since,
    sinceFallback: "7d",
    sinceNote: t("knowledge.scribeDialog.notion.sinceHint"),
    onSince: (sinceValue) => set({ since: sinceValue })(),
  });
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
