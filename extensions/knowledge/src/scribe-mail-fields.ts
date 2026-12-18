import { choice, el } from "./page-dom.js";
import { renderScheduleFields, statePatcher } from "./scribe-schedule-fields.js";
import {
  defaultOptions,
  MAIL_SCHEDULE,
  type MailSince,
  type ScribeMode,
} from "./scribes-catalog.js";

const MAIL_SINCE: readonly MailSince[] = ["7d", "30d", "today"];
const MAIL_SINCE_LABELS: Record<MailSince, string> = {
  "7d": "The last 7 days",
  "30d": "The last 30 days",
  today: "Today (new mail only)",
};

export function mailFields(changed: () => void, initial = defaultOptions("mail")) {
  const state: { mode: ScribeMode; since: MailSince; sent: boolean } = {
    mode: "ongoing",
    since: initial.since,
    sent: initial.sent,
  };
  const set = statePatcher(state, changed);
  const { often, since } = renderScheduleFields({
    group: "scribe-mail-often",
    ongoingId: "scribe-mail-ongoing",
    onceId: "scribe-mail-once",
    ongoingHint: "Checks for new mail on weekdays at 8 AM, 12 PM and 4 PM.",
    onceHint: "Works through the mail below, then stops.",
    onMode: (mode) => set({ mode })(),
    sinceValues: MAIL_SINCE,
    sinceLabel: (value) => MAIL_SINCE_LABELS[value],
    sinceSelected: state.since,
    sinceFallback: "7d",
    sinceNote: "Threads already in Knowledge are read again only when they get new mail.",
    onSince: (sinceValue) => set({ since: sinceValue })(),
  });
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(
    el("legend", "Which mail"),
    el(
      "p",
      "Threads in the Gmail account linked in Composio. Promotions, social and forums mail, mailing lists and automated senders are left out; a decision model, when the agent has one, picks which of the rest are worth remembering.",
      "knowledge-muted",
    ),
    choice(
      "checkbox",
      "scribe-mail-sent",
      "Also threads you wrote in",
      "Lists threads with mail you sent, so your own requests and promises are read, even where nobody has replied yet.",
      false,
      (sent: boolean) => set({ sent })(),
      state.sent,
    ),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    options: () => ({
      since: state.since,
      sent: state.sent,
      schedule: initial.schedule ?? MAIL_SCHEDULE,
    }),
  };
}
