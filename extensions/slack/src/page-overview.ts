import type { SlackAdminAccount, SlackAdminCredential } from "./admin.js";
import {
  lookupSlackUsers,
  selectedAccount,
  slackUserLabel,
  type SlackAccountStatus,
  type SlackPageState,
} from "./page-data.js";
import {
  button,
  card,
  el,
  entity,
  errorMessage,
  facts,
  note,
  panel,
  relativeTime,
  setNote,
  stat,
  type Tone,
} from "./page-dom.js";

export const TRANSPORT_LABELS: Record<SlackAdminAccount["mode"], string> = {
  socket: "Socket Mode",
  http: "HTTP Request URL",
  relay: "Relay",
};

export function connectionState(account: SlackAdminAccount, status?: SlackAccountStatus) {
  if (!account.enabled) {
    return { text: "Paused", tone: "muted" as const };
  }
  if (status?.lastError) {
    return { text: "Needs attention", tone: "danger" as const };
  }
  if (status?.connected) {
    return { text: "Connected", tone: "ok" as const };
  }
  if (status?.running) {
    return { text: "Running", tone: "ok" as const };
  }
  return account.configured
    ? { text: "Not running", tone: "warn" as const }
    : { text: "Not configured", tone: "warn" as const };
}

export const CREDENTIAL_LABELS = {
  botToken: "Bot token",
  appToken: "App-level token",
  userToken: "User token",
  signingSecret: "Signing secret",
} as const;

export function requiredCredentials(account: SlackAdminAccount) {
  const primary = account.identity === "user" ? "userToken" : "botToken";
  return new Set<keyof typeof CREDENTIAL_LABELS>([
    primary,
    ...(account.mode === "socket"
      ? (["appToken"] as const)
      : account.mode === "http"
        ? (["signingSecret"] as const)
        : []),
  ]);
}

export function credentialText(credential: SlackAdminCredential, required: boolean): string {
  if (credential.status === "configured_unavailable") {
    return "Configured, but the secret could not be resolved";
  }
  if (credential.status === "missing") {
    return required ? "Missing (required)" : "Not set";
  }
  return credential.source === "env" ? "From environment" : "Set in config";
}

const DM_SUMMARY: Record<string, string> = {
  pairing: "New people ask for access with a pairing code",
  allowlist: "Only allowlisted people",
  open: "Anyone in the workspace",
  disabled: "Off",
};

const CHANNEL_SUMMARY: Record<string, string> = {
  allowlist: "Only listed channels",
  open: "Any channel the app is in",
  disabled: "Off",
};

type Check = { title: string; detail: string; tone: Tone; fix?: [string, string] };

function healthRow(check: Check, state: SlackPageState) {
  const icon = check.tone === "ok" ? "✓" : check.tone === "muted" ? "•" : "!";
  const row = el("li", undefined, `slack-health__row slack-health__row--${check.tone}`);
  const text = el("div", undefined, "slack-health__text");
  text.append(
    el("span", check.title, "slack-health__title"),
    el("span", check.detail, "slack-health__detail"),
  );
  row.append(el("span", icon, "slack-health__icon"), text);
  if (check.fix) {
    const [label, tab] = check.fix;
    row.append(button(label, () => state.show(tab), "slack-button slack-button--ghost"));
  }
  return row;
}

export function renderOverview(state: SlackPageState): HTMLElement {
  const account = selectedAccount(state);
  const root = el("div", undefined, "slack-section");
  if (!account) {
    root.append(note("This Slack account is no longer configured."));
    return root;
  }
  const status = state.status.get(account.accountId);
  const required = requiredCredentials(account);
  const missing = [...required].filter((key) => account.credentials[key].status !== "available");
  const access = account.access;
  const pending = state.pairing.filter((request) => request.accountId === account.accountId);

  const stats = el("div", undefined, "slack-stats");
  stats.append(
    stat("Last message in", relativeTime(status?.lastInboundAt)),
    stat("Last reply out", relativeTime(status?.lastOutboundAt)),
    stat("Transport", TRANSPORT_LABELS[account.mode]),
    stat("Pending requests", String(pending.length), pending.length ? "warn" : undefined),
  );

  const checks: Check[] = [
    missing.length
      ? {
          title: "Credentials",
          detail: `Missing: ${missing.map((key) => CREDENTIAL_LABELS[key]).join(", ")}`,
          tone: "danger",
          fix: ["Add credentials", "connection"],
        }
      : { title: "Credentials", detail: "Everything this transport needs is set", tone: "ok" },
    status?.lastError
      ? {
          title: "Connection",
          detail: status.lastError,
          tone: "danger",
          fix: ["Review", "connection"],
        }
      : status?.connected || status?.running
        ? {
            title: "Connection",
            detail: `Connected ${relativeTime(status.lastConnectedAt).toLowerCase()}`,
            tone: "ok",
          }
        : {
            title: "Connection",
            detail: "Slack is not running for this account",
            tone: "warn",
            fix: ["Review", "connection"],
          },
    {
      title: "Direct messages",
      detail: access.dmEnabled ? (DM_SUMMARY[access.dmPolicy] ?? access.dmPolicy) : "Off",
      tone: access.dmPolicy === "open" ? "warn" : "muted",
      fix: ["Change", "access"],
    },
    {
      title: "Channels",
      detail:
        access.groupPolicy === "allowlist"
          ? `${access.channels.length} listed channel${access.channels.length === 1 ? "" : "s"}${access.requireMention ? ", @mention required" : ""}`
          : `${CHANNEL_SUMMARY[access.groupPolicy] ?? access.groupPolicy}${access.requireMention ? ", @mention required" : ""}`,
      tone: access.groupPolicy === "allowlist" && !access.channels.length ? "warn" : "muted",
      fix: ["Change", "access"],
    },
  ];
  const health = el("ul", undefined, "slack-health");
  health.append(...checks.map((check) => healthRow(check, state)));
  const scopes = el("li", undefined, "slack-health__row slack-health__row--muted");
  scopes.append(
    el("span", "…", "slack-health__icon"),
    el("span", "Checking the Slack app's scopes…", "slack-health__detail"),
  );
  health.append(scopes);
  void state.host
    .request<{ missingScopes: string[] }>("slack.admin.appScopes", { accountId: account.accountId })
    .then(
      (result) =>
        result.missingScopes.length
          ? {
              title: "Slack app scopes",
              detail: `Missing ${result.missingScopes.join(", ")}`,
              tone: "warn" as const,
              fix: ["Fix the app", "app"] as [string, string],
            }
          : {
              title: "Slack app scopes",
              detail: "The app has every scope OpenClaw uses",
              tone: "ok" as const,
            },
      (error) => ({
        title: "Slack app scopes",
        detail: errorMessage(error),
        tone: "warn" as const,
      }),
    )
    .then((check) => {
      if (!state.signal.aborted) {
        scopes.replaceWith(healthRow(check, state));
      }
    });

  root.append(stats, card("Health", health));
  if (pending.length || access.dmPolicy === "pairing") {
    root.append(renderPairing(state, account, pending));
  }
  root.append(
    panel(
      "Credentials",
      "Secret values stay on the Gateway. Replace them on the Connection tab.",
      facts(
        (Object.keys(CREDENTIAL_LABELS) as Array<keyof typeof CREDENTIAL_LABELS>).map((key) => [
          CREDENTIAL_LABELS[key],
          credentialText(account.credentials[key], required.has(key)),
        ]),
      ),
    ),
  );
  return root;
}

function renderPairing(
  state: SlackPageState,
  account: SlackAdminAccount,
  pending: SlackPageState["pairing"],
) {
  const list = el("ul", undefined, "slack-list");
  const message = note(
    pending.length
      ? "These people messaged the agent and are waiting for approval."
      : "No one is waiting. When someone new messages the agent, their request appears here.",
  );
  const act = (method: string, requestId: string, done: string) => {
    setNote(message, "Working…");
    void state.host
      .request(method, {
        channel: "slack",
        accountId: account.accountId,
        requestId,
        ...(method === "channels.pairing.approve" ? { notify: true } : {}),
      })
      .then(
        () => {
          setNote(message, done, "ok");
          return state.reload();
        },
        (error) => setNote(message, errorMessage(error), "danger"),
      );
  };
  const render = (names: Map<string, { avatar?: string }>, labels: Map<string, string>) =>
    list.replaceChildren(
      ...pending.map((request) =>
        entity(
          labels.get(request.senderId) ?? request.senderLabel,
          `Asked ${relativeTime(request.createdAt).toLowerCase()} · ${request.senderId}`,
          {
            avatarUrl: names.get(request.senderId)?.avatar,
            actions: [
              button("Dismiss", () =>
                act("channels.pairing.dismiss", request.requestId, "Dismissed."),
              ),
              button(
                "Approve",
                () =>
                  act(
                    "channels.pairing.approve",
                    request.requestId,
                    "Approved. They can message the agent now.",
                  ),
                "slack-button slack-button--primary",
              ),
            ],
          },
        ),
      ),
    );
  render(new Map(), new Map());
  if (pending.length) {
    void lookupSlackUsers(
      state.host,
      account.accountId,
      pending.map((request) => request.senderId),
    )
      .then((users) =>
        render(users, new Map([...users].map(([id, user]) => [id, slackUserLabel(user, id)]))),
      )
      .catch(() => undefined);
  }
  return panel(
    "Access requests",
    "Approve someone to add them to the direct message allowlist.",
    message,
    list,
  );
}
