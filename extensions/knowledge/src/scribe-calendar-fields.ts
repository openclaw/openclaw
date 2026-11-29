/** The Calendar scribe's start dialog choices: how often, which calendars and meetings, and how far back. */
import { choice, el } from "./page-dom.js";
import {
  CALENDAR_SCHEDULE,
  type CalendarSince,
  defaultOptions,
  type ScribeMode,
} from "./scribes-catalog.js";

const CALENDAR_SINCE: readonly CalendarSince[] = ["7d", "30d", "today"];

/**
 * "How often", "Which meetings" and "Starting from" for the Calendar scribe, from `initial`
 * options when given (upcoming meetings prepared and the primary calendar only by default).
 */
export function calendarFields(changed: () => void, initial = defaultOptions("calendar")) {
  const state: { mode: ScribeMode; since: CalendarSince; upcoming: boolean; others: boolean } = {
    mode: "ongoing",
    since: initial.since,
    upcoming: initial.upcoming,
    others: initial.others,
  };
  const set = (patch: Partial<typeof state>) => () => {
    Object.assign(state, patch);
    changed();
  };
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(
    el("legend", "How often"),
    choice(
      "radio",
      "scribe-calendar-ongoing",
      "Keep learning",
      "Checks your calendar on weekdays at 7 AM and 5 PM.",
      false,
      set({ mode: "ongoing" }),
      true,
      "scribe-calendar-often",
    ),
    choice(
      "radio",
      "scribe-calendar-once",
      "Once",
      "Works through the meetings below, then stops.",
      false,
      set({ mode: "once" }),
      false,
      "scribe-calendar-often",
    ),
  );
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(
    el("legend", "Which meetings"),
    el(
      "p",
      "Events in the Google Calendar linked in Composio. Declined, cancelled, focus time, out-of-office and solo events are left out; a decision model, when the agent has one, picks which of the rest are worth a meeting page.",
      "knowledge-muted",
    ),
    choice(
      "checkbox",
      "scribe-calendar-upcoming",
      "Also prepare upcoming meetings",
      "Makes a page for each meeting in the next 2 days, with what Knowledge knows about the people in it.",
      false,
      (checked: boolean) => {
        state.upcoming = checked;
        changed();
      },
      state.upcoming,
    ),
    choice(
      "checkbox",
      "scribe-calendar-others",
      "Also your other calendars",
      "Reads the other calendars shown in Google Calendar too, leaving out holiday and birthday calendars.",
      false,
      (checked: boolean) => {
        state.others = checked;
        changed();
      },
      state.others,
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const select = el("select", undefined, "scribe-select");
  const labels: Record<CalendarSince, string> = {
    "7d": "The last 7 days",
    "30d": "The last 30 days",
    today: "Today (new meetings only)",
  };
  for (const value of CALENDAR_SINCE) {
    const option = el("option", labels[value]);
    option.value = value;
    option.selected = value === state.since;
    select.append(option);
  }
  select.addEventListener("change", () => {
    state.since = CALENDAR_SINCE.find((value) => value === select.value) ?? "7d";
    changed();
  });
  since.append(
    el("span", "Starting from"),
    select,
    el("small", "Meetings already in Knowledge are read again only when their event changes."),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    options: () => ({
      since: state.since,
      upcoming: state.upcoming,
      others: state.others,
      schedule: initial.schedule ?? CALENDAR_SCHEDULE,
    }),
  };
}
