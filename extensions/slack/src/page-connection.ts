import type { SlackAdminAccount } from "./admin.js";
import { patchSlackConfig, selectedAccount, type SlackPageState } from "./page-data.js";
import {
  button,
  choices,
  el,
  entity,
  errorMessage,
  field,
  input,
  note,
  panel,
  setNote,
  toggle,
} from "./page-dom.js";
import { readSetting, settingsForm, type FormControl } from "./page-form.js";
import {
  CREDENTIAL_LABELS,
  credentialText,
  requiredCredentials,
  TRANSPORT_LABELS,
} from "./page-overview.js";

const CREDENTIAL_HINTS = {
  botToken: ["xoxb-…", "OAuth & Permissions → Bot User OAuth Token"],
  appToken: ["xapp-…", "Basic Information → App-Level Tokens (connections:write)"],
  userToken: ["xoxp-…", "OAuth & Permissions → User OAuth Token"],
  signingSecret: ["Signing secret", "Basic Information → App Credentials"],
} as const;

const ACTIONS = [
  ["messages", "Read and send messages", true],
  ["reactions", "Add reactions", true],
  ["pins", "Pin messages", true],
  ["memberInfo", "Look up people", true],
  ["channelInfo", "Look up channels", true],
  ["emojiList", "List custom emoji", true],
  ["search", "Search messages", true],
  ["permissions", "Check permissions", true],
  ["channels", "Create channels", false],
] as const;

function credentialRow(
  state: SlackPageState,
  account: SlackAdminAccount,
  key: keyof typeof CREDENTIAL_LABELS,
  required: boolean,
) {
  const credential = account.credentials[key];
  const [placeholder, where] = CREDENTIAL_HINTS[key];
  const editor = el("div", undefined, "slack-inline-editor");
  editor.hidden = true;
  const value = input("", "password", placeholder);
  const message = note(`Find it in your Slack app under ${where}.`);
  const save = button(
    "Save",
    () => {
      const secret = value.value.trim();
      if (!secret) {
        setNote(message, "Paste the new value first.", "warn");
        return;
      }
      save.disabled = true;
      setNote(message, key === "signingSecret" ? "Saving…" : "Checking with Slack…");
      const verify =
        key === "signingSecret"
          ? Promise.resolve()
          : state.host.request("slack.admin.verify", {
              identity: key === "userToken" ? "user" : "bot",
              [key]: secret,
            });
      void verify
        .then(() =>
          patchSlackConfig(
            state.host,
            account.configPath,
            { [key]: secret },
            `Slack ${CREDENTIAL_LABELS[key]} from the Slack page`,
          ),
        )
        .then(() => state.reload({ probe: true }))
        .catch((error) => {
          save.disabled = false;
          setNote(message, errorMessage(error), "danger");
        });
    },
    "slack-button slack-button--primary",
  );
  const row = el("div", undefined, "slack-row");
  row.append(value, save);
  editor.append(row, message);
  const tone = credential.status === "available" ? "✓" : required ? "!" : "–";
  const item = entity(CREDENTIAL_LABELS[key], credentialText(credential, required), {
    mark: tone,
    actions: [
      button(credential.status === "missing" ? "Add" : "Replace", () => {
        editor.hidden = !editor.hidden;
        if (!editor.hidden) {
          value.focus();
        }
      }),
    ],
  });
  const wrapper = el("div", undefined, "slack-credential");
  wrapper.append(item, editor);
  return wrapper;
}

export function renderConnection(state: SlackPageState): HTMLElement {
  const account = selectedAccount(state);
  const root = el("div", undefined, "slack-section");
  if (!account) {
    return root;
  }
  const settings = account.settings;
  const setting = (...path: string[]) => readSetting(settings, path);
  const required = requiredCredentials(account);
  const status = state.status.get(account.accountId);
  const probe = status?.probe;

  const check = button("Check connection", () => {
    check.disabled = true;
    check.textContent = "Checking…";
    void state.reload({ probe: true });
  });
  const credentials = el("div", undefined, "slack-list");
  credentials.append(
    ...(Object.keys(CREDENTIAL_LABELS) as Array<keyof typeof CREDENTIAL_LABELS>)
      .filter(
        (key) =>
          required.has(key) || account.credentials[key].status !== "missing" || key === "userToken",
      )
      .map((key) => credentialRow(state, account, key, required.has(key))),
  );

  const enabled = toggle(
    "Connected",
    "Turn off to pause Slack without removing its settings.",
    account.enabled,
  );
  const mode = choices(
    "slack-transport",
    [
      {
        value: "socket",
        title: TRANSPORT_LABELS.socket,
        description: "The Gateway connects out to Slack. No public URL needed.",
      },
      {
        value: "http",
        title: TRANSPORT_LABELS.http,
        description: "Slack calls your Gateway's public URL. Needs the signing secret.",
      },
    ] as const,
    (account.mode === "http" ? "http" : "socket") as "socket",
  );
  const webhookPath = input(account.webhookPath, "text", "/slack/events");
  const identity = choices(
    "slack-identity",
    [
      {
        value: "bot",
        title: "As a bot",
        description: "The agent posts as the Slack app's bot user.",
      },
      {
        value: "user",
        title: "As a person",
        description: "The agent reads and posts as whoever authorized the user token.",
      },
    ] as const,
    account.identity,
  );
  const readOnly = toggle(
    "User token is read-only",
    "Use the user token for reading, and the bot token for posting.",
    setting("userTokenReadOnly") !== false,
  );
  const slashEnabled = toggle(
    "Slash command",
    "Let people talk to the agent with a slash command.",
    account.slashCommand !== null,
  );
  const slashName = input(
    account.slashCommand ?? text(setting("slashCommand", "name")) ?? "openclaw",
    "text",
    "openclaw",
  );
  const slashEphemeral = toggle(
    "Private replies",
    "Only the person who ran the command sees the reply.",
    setting("slashCommand", "ephemeral") !== false,
  );
  const actions = ACTIONS.map(([key, label, fallback]) => {
    const current = setting("actions", key);
    const control = toggle(label, "", typeof current === "boolean" ? current : fallback);
    return { key, fallback, control, initial: typeof current === "boolean" ? current : fallback };
  });

  const controls = (): FormControl[] => [
    { path: ["enabled"], initial: account.enabled, read: enabled.read },
    ...(account.mode === "relay"
      ? []
      : [{ path: ["mode"], initial: account.mode, read: mode.read }]),
    {
      path: ["webhookPath"],
      initial: account.webhookPath,
      read: () => webhookPath.value.trim() || undefined,
    },
    { path: ["postAs"], initial: account.identity, read: identity.read },
    {
      path: ["userTokenReadOnly"],
      initial: setting("userTokenReadOnly") !== false,
      read: readOnly.read,
    },
    {
      path: ["slashCommand", "enabled"],
      initial: account.slashCommand !== null,
      read: slashEnabled.read,
    },
    {
      path: ["slashCommand", "name"],
      initial: account.slashCommand ?? text(setting("slashCommand", "name")) ?? "openclaw",
      read: () => slashName.value.trim().replace(/^\//u, "") || undefined,
    },
    {
      path: ["slashCommand", "ephemeral"],
      initial: setting("slashCommand", "ephemeral") !== false,
      read: slashEphemeral.read,
    },
    ...actions.map(({ key, control, initial }) => ({
      path: ["actions", key],
      initial,
      read: control.read,
    })),
  ];

  const httpOnly = el("div");
  httpOnly.append(
    field("Events path", webhookPath, "Slack calls your public Gateway URL plus this path."),
  );
  const syncMode = () => {
    httpOnly.hidden = mode.read() !== "http";
  };
  mode.node.addEventListener("change", syncMode);
  syncMode();
  const slashDetails = el("div", undefined, "slack-stack");
  slashDetails.append(
    field("Command", slashName, "Add the same command to your Slack app's manifest."),
    slashEphemeral.node,
  );
  const syncSlash = () => {
    slashDetails.hidden = !slashEnabled.read();
  };
  slashEnabled.input.addEventListener("change", syncSlash);
  syncSlash();
  const actionGrid = el("div", undefined, "slack-grid");
  actionGrid.append(...actions.map(({ control }) => control.node));

  const identityLine = el("div", undefined, "slack-row");
  identityLine.append(
    note(
      probe?.ok === false
        ? `Slack rejected the last check: ${probe.error ?? "unknown error"}`
        : probe?.team?.name
          ? `Connected to ${probe.team.name} as @${probe.bot?.name ?? probe.user?.name ?? "unknown"}`
          : "Run a check to confirm the tokens with Slack.",
      probe?.ok === false ? "danger" : probe?.team ? "ok" : "muted",
    ),
    check,
  );

  const form = settingsForm(
    state,
    account,
    [
      panel(
        "Credentials",
        "Slack app secrets. New values are checked with Slack before they are saved.",
        identityLine,
        credentials,
      ),
      panel(
        "Connection",
        "How the Gateway talks to Slack.",
        enabled.node,
        ...(account.mode === "relay"
          ? [
              note(
                "This account receives events through a relay. Edit relay settings on the Advanced tab.",
              ),
            ]
          : [mode.node, httpOnly]),
      ),
      panel(
        "Identity",
        "Who the agent appears as in Slack.",
        identity.node,
        ...(account.credentials.userToken.status !== "missing" ? [readOnly.node] : []),
      ),
      panel(
        "Slash command",
        "A shortcut for talking to the agent from any conversation.",
        slashEnabled.node,
        slashDetails,
      ),
      panel(
        "What the agent can do in Slack",
        "Slack actions available to the agent's message tool.",
        actionGrid,
      ),
    ],
    controls,
    "connection settings",
  );
  root.append(form.node);
  return root;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
