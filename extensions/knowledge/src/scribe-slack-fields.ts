import { choice, el } from "./page-dom.js";
import { renderScheduleFields, statePatcher } from "./scribe-schedule-fields.js";
import {
  defaultOptions,
  SLACK_SCHEDULE,
  type ScribeMode,
  type SlackSince,
} from "./scribes-catalog.js";
import type { ScribeDetection } from "./scribes-state.js";

const SLACK_SINCE: readonly SlackSince[] = ["7d", "30d", "today"];
const SLACK_SINCE_LABELS: Record<SlackSince, string> = {
  "7d": "The last 7 days",
  "30d": "The last 30 days",
  today: "Today (new messages only)",
};

export function slackFields(
  detection: ScribeDetection,
  changed: () => void,
  initial = defaultOptions("slack"),
) {
  const state: { mode: ScribeMode; since: SlackSince; userToken: boolean; dms: boolean } = {
    mode: "ongoing",
    since: initial.since,
    userToken: initial.userToken,
    dms: initial.dms,
  };
  const set = statePatcher(state, changed);
  const toggle = (key: "userToken" | "dms") => (checked: boolean) => set({ [key]: checked })();
  const { often, since } = renderScheduleFields({
    group: "scribe-slack-often",
    ongoingId: "scribe-slack-ongoing",
    onceId: "scribe-slack-once",
    ongoingHint: "Checks for new messages on weekdays at 9:30 AM, 1:30 PM and 5:30 PM.",
    onceHint: "Works through the channels below, then stops.",
    onMode: (mode) => set({ mode })(),
    sinceValues: SLACK_SINCE,
    sinceLabel: (value) => SLACK_SINCE_LABELS[value],
    sinceSelected: state.since,
    sinceFallback: "7d",
    sinceNote: "Messages already in Knowledge are skipped.",
    onSince: (sinceValue) => set({ since: sinceValue })(),
  });
  const tokens = detection.tokens?.slack;
  const userOnly = tokens?.bot === false && tokens.user !== false;
  const which = el("fieldset", undefined, "knowledge-choices");
  which.append(
    el("legend", "Which conversations"),
    el(
      "p",
      userOnly
        ? "This Slack account has no bot token, so the scribe can only read as you. Turn on the user token to start."
        : "Every channel your Slack bot is a member of.",
      "knowledge-muted",
    ),
    choice(
      "checkbox",
      "scribe-slack-user-token",
      userOnly ? "Read as you with your user token" : "Also channels your user token can access",
      tokens?.user === false
        ? "No Slack user token is configured for the Slack account."
        : "Uses the Slack user token configured for the Slack account, which can read more than the bot.",
      tokens?.user === false && !state.userToken,
      toggle("userToken"),
      state.userToken,
    ),
    choice(
      "checkbox",
      "scribe-slack-dms",
      "Direct messages and group DMs",
      "Private conversations the token can read. Off by default.",
      false,
      toggle("dms"),
      state.dms,
    ),
  );
  return {
    nodes: [often, which, since],
    which,
    mode: () => state.mode,
    valid: () => !userOnly || state.userToken,
    options: () => ({
      since: state.since,
      userToken: state.userToken,
      dms: state.dms,
      schedule: initial.schedule ?? SLACK_SCHEDULE,
    }),
  };
}
