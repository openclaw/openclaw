import { selectedAccount, type SlackPageState } from "./page-data.js";
import { choices, el, field, input, panel, toggle } from "./page-dom.js";
import { readSetting, settingsForm, type FormControl } from "./page-form.js";

const REPLY_MODES = [
  {
    value: "off",
    title: "In the channel",
    description: "Replies go to the channel, not a thread.",
  },
  {
    value: "first",
    title: "Start a thread",
    description: "The first reply opens a thread; follow-ups stay in it.",
  },
  { value: "all", title: "Always thread", description: "Every reply goes into a thread." },
  {
    value: "batched",
    title: "Batched",
    description: "Group replies into a thread when several arrive together.",
  },
] as const;

const STREAMING_MODES = [
  {
    value: "progress",
    title: "Progress card",
    description: "A live task card in the thread, then the final answer.",
  },
  { value: "partial", title: "Live text", description: "Stream the reply as it is written." },
  { value: "block", title: "Chunks", description: "Post the reply in chunks as they finish." },
  { value: "off", title: "Final answer only", description: "No live preview." },
] as const;

const HISTORY_SCOPES = [
  {
    value: "thread",
    title: "Thread only",
    description: "Context comes from the thread being answered.",
  },
  {
    value: "channel",
    title: "Whole channel",
    description: "Thread replies also see recent channel history.",
  },
] as const;

const REACTION_NOTIFICATIONS = [
  {
    value: "own",
    title: "On its messages",
    description: "Tell the agent when people react to its messages.",
  },
  {
    value: "all",
    title: "Everywhere",
    description: "Tell the agent about every reaction it can see.",
  },
  { value: "off", title: "Never", description: "Ignore reactions." },
] as const;

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function renderBehavior(state: SlackPageState): HTMLElement {
  const account = selectedAccount(state);
  const root = el("div", undefined, "slack-section");
  if (!account) {
    return root;
  }
  const settings = account.settings;
  const setting = (...path: string[]) => readSetting(settings, path);

  const replyToMode = choices("slack-reply-mode", REPLY_MODES, account.access.replyToMode as "off");
  const historyScope = choices(
    "slack-history-scope",
    HISTORY_SCOPES,
    account.access.threadHistoryScope as "thread",
  );
  const inheritParent = toggle(
    "Include the thread's first message",
    "Thread sessions start with the message that opened the thread.",
    setting("thread", "inheritParent") === true,
  );
  const streamingMode = choices(
    "slack-streaming-mode",
    STREAMING_MODES,
    (text(setting("streaming", "mode")) || "progress") as "progress",
  );
  const toolProgress = toggle(
    "Show tool activity",
    "Add a row to the progress card for each tool the agent runs.",
    setting("streaming", "progress", "toolProgress") === true,
  );
  const taskCards = toggle(
    "Use Slack's native task cards",
    "Turn off to use OpenClaw's Block Kit card instead.",
    setting("streaming", "progress", "nativeTaskCards") !== false,
  );
  const typingReaction = input(text(setting("typingReaction")), "text", "hourglass_flowing_sand");
  const ackReaction = input(text(setting("ackReaction")), "text", "eyes");
  const reactions = choices(
    "slack-reaction-notifications",
    REACTION_NOTIFICATIONS,
    (text(setting("reactionNotifications")) || "own") as "own",
  );
  const joinIntro = toggle(
    "Introduce itself when invited",
    "Post a short hello when the app joins an allowed channel.",
    setting("joinIntro") !== false,
  );
  const unfurlLinks = toggle(
    "Link previews",
    "Let Slack expand links in the agent's replies.",
    setting("unfurlLinks") === true,
  );

  const optional = (value: string) => value.trim() || undefined;
  const controls = (): FormControl[] => [
    { path: ["replyToMode"], initial: account.access.replyToMode, read: replyToMode.read },
    {
      path: ["thread", "historyScope"],
      initial: account.access.threadHistoryScope,
      read: historyScope.read,
    },
    {
      path: ["thread", "inheritParent"],
      initial: setting("thread", "inheritParent") === true,
      read: inheritParent.read,
    },
    {
      path: ["streaming", "mode"],
      initial: text(setting("streaming", "mode")) || "progress",
      read: streamingMode.read,
    },
    {
      path: ["streaming", "progress", "toolProgress"],
      initial: setting("streaming", "progress", "toolProgress") === true,
      read: toolProgress.read,
    },
    {
      path: ["streaming", "progress", "nativeTaskCards"],
      initial: setting("streaming", "progress", "nativeTaskCards") !== false,
      read: taskCards.read,
    },
    {
      path: ["typingReaction"],
      initial: optional(text(setting("typingReaction"))),
      read: () => optional(typingReaction.value.replace(/:/gu, "")),
    },
    {
      path: ["ackReaction"],
      initial: optional(text(setting("ackReaction"))),
      read: () => optional(ackReaction.value.replace(/:/gu, "")),
    },
    {
      path: ["reactionNotifications"],
      initial: text(setting("reactionNotifications")) || "own",
      read: reactions.read,
    },
    { path: ["joinIntro"], initial: setting("joinIntro") !== false, read: joinIntro.read },
    { path: ["unfurlLinks"], initial: setting("unfurlLinks") === true, read: unfurlLinks.read },
  ];

  const progressOnly = el("div", undefined, "slack-stack");
  progressOnly.append(toolProgress.node, taskCards.node);
  const syncProgress = () => {
    progressOnly.hidden = streamingMode.read() !== "progress";
  };
  streamingMode.node.addEventListener("change", syncProgress);
  syncProgress();

  const emoji = el("div", undefined, "slack-row");
  emoji.append(
    field("While working", typingReaction, "Emoji name added to the message being answered."),
    field("On receipt", ackReaction, "Emoji name added when a message is picked up."),
  );

  const form = settingsForm(
    state,
    account,
    [
      panel(
        "Replies and threads",
        "How the agent's replies are placed in Slack.",
        replyToMode.node,
        el("h3", "Thread context", "slack-subhead"),
        historyScope.node,
        inheritParent.node,
      ),
      panel(
        "While the agent works",
        "What people see between their message and the answer.",
        streamingMode.node,
        progressOnly,
      ),
      panel(
        "Reactions and presence",
        "Small signals that make the agent feel at home.",
        emoji,
        el("h3", "Reaction events", "slack-subhead"),
        reactions.node,
        joinIntro.node,
        unfurlLinks.node,
      ),
    ],
    controls,
    "behavior settings",
  );
  root.append(form.node);
  return root;
}
