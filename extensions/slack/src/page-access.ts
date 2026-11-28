import {
  lookupSlackChannels,
  lookupSlackUsers,
  selectedAccount,
  slackUserLabel,
  type SlackAdminChannel,
  type SlackAdminUser,
  type SlackPageState,
} from "./page-data.js";
import {
  button,
  choices,
  el,
  entity,
  errorMessage,
  input,
  note,
  panel,
  setNote,
  toggle,
} from "./page-dom.js";
import { settingsForm, type FormControl } from "./page-form.js";

const DM_POLICIES = [
  {
    value: "pairing",
    title: "Ask first",
    description: "New people get a pairing code. You approve them here.",
  },
  {
    value: "allowlist",
    title: "Allowlist",
    description: "Only the people listed below can message the agent.",
  },
  {
    value: "open",
    title: "Anyone",
    description: "Everyone in the workspace can message the agent.",
  },
  { value: "disabled", title: "Off", description: "Ignore direct messages." },
] as const;

const GROUP_POLICIES = [
  { value: "allowlist", title: "Listed channels", description: "Only the channels below." },
  { value: "open", title: "Any channel", description: "Every channel the app is invited to." },
  { value: "disabled", title: "Off", description: "Ignore channel messages." },
] as const;

type ChannelEntry = { enabled?: boolean; requireMention?: boolean } & Record<string, unknown>;

function searchBox<T>(
  placeholder: string,
  search: (query: string) => Promise<T[]>,
  render: (item: T) => HTMLElement,
) {
  const node = el("div", undefined, "slack-search");
  const box = input("", "search", placeholder);
  const results = el("ul", undefined, "slack-list slack-search__results");
  const message = note("");
  let generation = 0;
  const run = async () => {
    const current = ++generation;
    setNote(message, "Searching…");
    try {
      const items = await search(box.value);
      if (current === generation) {
        setNote(message, items.length ? "" : "No matches.");
        results.replaceChildren(...items.map(render));
      }
    } catch (error) {
      if (current === generation) {
        setNote(message, errorMessage(error), "danger");
      }
    }
  };
  box.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void run();
    }
  });
  const row = el("div", undefined, "slack-search__row");
  row.append(
    box,
    button("Search", () => void run()),
  );
  node.append(row, message, results);
  return { node, clear: () => results.replaceChildren() };
}

export function renderAccess(state: SlackPageState): HTMLElement {
  const account = selectedAccount(state);
  const root = el("div", undefined, "slack-section");
  if (!account) {
    return root;
  }
  const settings = account.settings;
  const access = account.access;

  // Direct messages
  const dmPolicy = choices("slack-dm-policy", DM_POLICIES, access.dmPolicy as "pairing");
  const groupDms = toggle(
    "Group DMs",
    "Respond in multi-person direct messages the app is part of.",
    access.groupDmEnabled,
  );
  const initialAllow = ((settings.allowFrom as unknown[] | undefined) ?? []).map(String);
  let allowFrom = [...initialAllow];
  const allowList = el("ul", undefined, "slack-list");
  const users = new Map<string, SlackAdminUser>();
  const renderAllow = () => {
    const visible = allowFrom.filter((entry) => entry !== "*");
    allowList.replaceChildren(
      ...(visible.length
        ? visible.map((entry) =>
            entity(slackUserLabel(users.get(entry), entry), users.get(entry) ? entry : "", {
              avatarUrl: users.get(entry)?.avatar,
              actions: [
                button(
                  "Remove",
                  () => {
                    allowFrom = allowFrom.filter((value) => value !== entry);
                    renderAllow();
                    form.refresh();
                  },
                  "slack-button slack-button--ghost",
                ),
              ],
            }),
          )
        : [el("li", "No one is on the allowlist yet.", "slack-empty")]),
    );
  };
  void lookupSlackUsers(
    state.host,
    account.accountId,
    initialAllow.filter((entry) => /^[UW][A-Z0-9]+$/u.test(entry)),
  )
    .then((found) => {
      for (const [id, user] of found) {
        users.set(id, user);
      }
      renderAllow();
    })
    .catch(() => undefined);
  renderAllow();
  const addPerson = searchBox(
    "Add someone by name or @handle",
    async (query) =>
      (
        await state.host.request<{ members: SlackAdminUser[] }>("slack.admin.members", {
          accountId: account.accountId,
          query,
        })
      ).members.filter((member) => !allowFrom.includes(member.id)),
    (member) =>
      entity(slackUserLabel(member, member.id), member.id, {
        avatarUrl: member.avatar,
        actions: [
          button("Add", () => {
            users.set(member.id, member);
            allowFrom = [...allowFrom, member.id];
            renderAllow();
            addPerson.clear();
            form.refresh();
          }),
        ],
      }),
  );

  // Channels
  const groupPolicy = choices(
    "slack-group-policy",
    GROUP_POLICIES,
    access.groupPolicy as "allowlist",
  );
  const requireMention = toggle(
    "Require an @mention",
    "In channels, only respond when someone mentions the agent.",
    access.requireMention,
  );
  const botThreads = toggle(
    "Follow up in its own threads",
    "In threads the agent started, respond without an @mention.",
    settings.requireMentionInBotThreads === false,
  );
  const initialChannels = (settings.channels as Record<string, ChannelEntry> | undefined) ?? {};
  let channels: Record<string, ChannelEntry | undefined> = structuredClone(initialChannels);
  const names = new Map<string, SlackAdminChannel>();
  const channelList = el("ul", undefined, "slack-list");
  const renderChannels = () => {
    const keys = Object.keys(channels).filter((key) => channels[key]);
    channelList.replaceChildren(
      ...(keys.length
        ? keys.map((key) => {
            const entry = channels[key]!;
            const info = names.get(key);
            const mention = el("input", undefined, "slack-check__input");
            mention.type = "checkbox";
            mention.checked = entry.requireMention ?? access.requireMention;
            mention.addEventListener("change", () => {
              channels[key] = { ...entry, requireMention: mention.checked };
            });
            const mentionLabel = el("label", undefined, "slack-check");
            mentionLabel.append(mention, el("span", "@mention"));
            const on = el("input", undefined, "slack-check__input");
            on.type = "checkbox";
            on.checked = entry.enabled !== false;
            on.addEventListener("change", () => {
              channels[key] = { ...channels[key], enabled: on.checked };
            });
            const onLabel = el("label", undefined, "slack-check");
            onLabel.append(on, el("span", "On"));
            return entity(
              info ? `#${info.name}` : key,
              info
                ? `${info.isPrivate ? "Private" : "Public"}${info.isMember ? "" : " · app not invited yet"}`
                : "",
              {
                mark: info?.isPrivate ? "🔒" : "#",
                actions: [
                  onLabel,
                  mentionLabel,
                  button(
                    "Remove",
                    () => {
                      channels[key] = undefined;
                      renderChannels();
                      form.refresh();
                    },
                    "slack-button slack-button--ghost",
                  ),
                ],
              },
            );
          })
        : [el("li", "No channels are listed.", "slack-empty")]),
    );
  };
  const ids = Object.keys(initialChannels).filter((key) => /^[CG][A-Z0-9]+$/u.test(key));
  if (ids.length) {
    void lookupSlackChannels(state.host, account.accountId, { channelIds: ids })
      .then((result) => {
        for (const channel of result.channels) {
          names.set(channel.id, channel);
        }
        renderChannels();
      })
      .catch(() => undefined);
  }
  renderChannels();
  const addChannel = searchBox(
    "Add a channel by name",
    async (query) =>
      (await lookupSlackChannels(state.host, account.accountId, { query })).channels.filter(
        (channel) => !channels[channel.id],
      ),
    (channel) =>
      entity(
        `#${channel.name}`,
        `${channel.isPrivate ? "Private" : "Public"}${channel.members ? ` · ${channel.members} members` : ""}${channel.isMember ? "" : " · invite the app after adding"}`,
        {
          mark: channel.isPrivate ? "🔒" : "#",
          actions: [
            button("Add", () => {
              names.set(channel.id, channel);
              channels = { ...channels, [channel.id]: { enabled: true } };
              renderChannels();
              addChannel.clear();
              form.refresh();
            }),
          ],
        },
      ),
  );

  const controls = (): FormControl[] => [
    { path: ["dmPolicy"], initial: access.dmPolicy, read: dmPolicy.read },
    {
      path: ["allowFrom"],
      initial: settings.allowFrom === undefined ? undefined : initialAllow,
      read: () => {
        const entries = allowFrom.filter((entry) => entry !== "*");
        // An open policy is spelled as a wildcard entry; the config schema requires it.
        const next = dmPolicy.read() === "open" ? ["*", ...entries] : entries;
        return next.length || settings.allowFrom !== undefined ? next : undefined;
      },
    },
    { path: ["dm", "groupEnabled"], initial: access.groupDmEnabled, read: groupDms.read },
    { path: ["groupPolicy"], initial: access.groupPolicy, read: groupPolicy.read },
    { path: ["requireMention"], initial: access.requireMention, read: requireMention.read },
    {
      path: ["requireMentionInBotThreads"],
      initial: settings.requireMentionInBotThreads,
      read: () =>
        botThreads.read()
          ? false
          : settings.requireMentionInBotThreads === false
            ? undefined
            : settings.requireMentionInBotThreads,
    },
    ...[...new Set([...Object.keys(initialChannels), ...Object.keys(channels)])].map((key) => ({
      path: ["channels", key],
      initial: initialChannels[key],
      read: () => channels[key],
    })),
  ];

  const form = settingsForm(
    state,
    account,
    [
      panel(
        "Direct messages",
        "Who can message the agent one to one.",
        dmPolicy.node,
        groupDms.node,
        el("h3", "Allowlist", "slack-subhead"),
        allowList,
        addPerson.node,
      ),
      panel(
        "Channels",
        "Where the agent listens and when it speaks up.",
        groupPolicy.node,
        requireMention.node,
        botThreads.node,
        el("h3", "Listed channels", "slack-subhead"),
        channelList,
        addChannel.node,
      ),
    ],
    controls,
    "access settings",
  );
  root.append(form.node);
  if (!access.dmEnabled) {
    root.prepend(
      note("Direct messages are turned off for this account (dm.enabled is false).", "warn"),
    );
  }
  return root;
}
