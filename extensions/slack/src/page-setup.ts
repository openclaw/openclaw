import type { SlackAppManifestOptions } from "./app-manifest.js";
import { manifestPanel, publicRequestUrl, SLACK_APPS_URL } from "./page-app.js";
import { patchSlackConfig, type SlackPageState } from "./page-data.js";
import { button, card, el, errorMessage, field, input, link, note, select } from "./page-dom.js";

const WEBHOOK_PATH = "/slack/events";

type Verified = {
  team?: { name?: string };
  identity?: { id?: string; name?: string };
  missingScopes?: string[];
  appToken?: { ok: true } | { ok: false; error: string };
};

/** Guided first connection; saves the default Slack account only after the tokens check out. */
export function renderSetup(state: SlackPageState): HTMLElement {
  const root = el("div", undefined, "slack-section slack-setup");
  const identity = select(
    [
      ["bot", "As a Slack bot (recommended)"],
      ["user", "As me, through my own Slack user token"],
    ] as const,
    "bot",
  );
  const mode = select(
    [
      ["socket", "Socket Mode: no public URL needed (recommended)"],
      ["http", "HTTP Request URL: Slack calls a public Gateway URL"],
    ] as const,
    "socket",
  );
  const appName = input("OpenClaw");
  const base = input(window.location.origin, "url", "https://gateway.example.com");
  const tokens = {
    botToken: input("", "password", "xoxb-…"),
    appToken: input("", "password", "xapp-…"),
    userToken: input("", "password", "xoxp-…"),
    signingSecret: input("", "password", "Signing secret"),
  };
  const dmPolicy = select(
    [
      ["pairing", "Pairing: new people get a code you approve"],
      ["allowlist", "Only me, for now"],
      ["disabled", "Nobody: channels only"],
    ] as const,
    "pairing",
  );
  const groupPolicy = select(
    [
      ["allowlist", "Only channels I add later"],
      ["open", "Any channel the app is invited to"],
      ["disabled", "No channels: direct messages only"],
    ] as const,
    "allowlist",
  );
  const owner = input("", "text", "U0123456789");

  const options = (): SlackAppManifestOptions => ({
    appName: appName.value,
    identity: identity.value === "user" ? "user" : "bot",
    mode: mode.value === "http" ? "http" : "socket",
    requestUrl: publicRequestUrl(base.value, WEBHOOK_PATH),
  });
  const panel = manifestPanel(options);
  let verified: Verified | null = null;
  let step = 0;

  const steps: Array<{ title: string; body: () => Node[]; ready?: () => string | null }> = [
    {
      title: "Choose how OpenClaw connects",
      body: () => [
        field("Post in Slack", identity),
        field("Receive events", mode),
        field("App name", appName),
        ...(mode.value === "http"
          ? [
              field(
                "Public Gateway URL",
                base,
                `Slack will call ${publicRequestUrl(base.value, WEBHOOK_PATH) ?? "this URL"}.`,
              ),
            ]
          : []),
      ],
      ready: () =>
        mode.value === "http" && !publicRequestUrl(base.value, WEBHOOK_PATH)
          ? "Enter the public URL Slack can reach."
          : null,
    },
    {
      title: "Create the Slack app",
      body: () => {
        panel.render();
        const create = link(
          "Create the app in Slack from this manifest",
          `${SLACK_APPS_URL}?new_app=1&manifest_json=${encodeURIComponent(panel.text())}`,
        );
        const checklist = el("ol", undefined, "slack-steps");
        for (const text of [
          "Create the app from the manifest and pick your workspace.",
          "Install it to the workspace, then copy the OAuth token.",
          ...(mode.value === "socket"
            ? ["Under Basic Information, generate an app-level token with connections:write."]
            : ["Under Basic Information, copy the signing secret."]),
        ]) {
          checklist.append(el("li", text));
        }
        return [create, checklist, panel.node];
      },
    },
    {
      title: "Paste the credentials",
      body: () => {
        const result = el("div");
        const verify = button("Check with Slack", () => {
          verify.disabled = true;
          result.replaceChildren(note("Asking Slack…"));
          void state.host
            .request<Verified>("slack.admin.verify", {
              identity: identity.value,
              ...(tokens.botToken.value ? { botToken: tokens.botToken.value } : {}),
              ...(tokens.userToken.value ? { userToken: tokens.userToken.value } : {}),
              ...(mode.value === "socket" && tokens.appToken.value
                ? { appToken: tokens.appToken.value }
                : {}),
            })
            .then(
              (value) => {
                verified = value;
                result.replaceChildren(
                  note(
                    `Connected to ${value.team?.name ?? "your workspace"} as @${value.identity?.name ?? value.identity?.id ?? "unknown"}.`,
                    "ok",
                  ),
                  ...(value.missingScopes?.length
                    ? [
                        note(
                          `Missing scopes: ${value.missingScopes!.join(", ")}. Reinstall the app after updating its manifest.`,
                          "warn",
                        ),
                      ]
                    : []),
                  ...(value.appToken && !value.appToken.ok
                    ? [note(value.appToken.error, "danger")]
                    : []),
                );
                if (value.identity?.id && identity.value === "user" && !owner.value) {
                  owner.value = value.identity.id;
                }
              },
              (error) => {
                verified = null;
                result.replaceChildren(note(errorMessage(error), "danger"));
              },
            )
            .finally(() => {
              verify.disabled = false;
            });
        });
        return [
          ...(identity.value === "user"
            ? [field("User OAuth token", tokens.userToken)]
            : [field("Bot OAuth token", tokens.botToken)]),
          mode.value === "socket"
            ? field("App-level token", tokens.appToken)
            : field("Signing secret", tokens.signingSecret),
          note(
            "Tokens are written to your Gateway config. To use a secret manager instead, replace them under Advanced afterwards.",
          ),
          verify,
          result,
        ];
      },
      ready: () => {
        if (!verified) {
          return "Check the credentials with Slack first.";
        }
        if (mode.value === "socket" && !verified.appToken?.ok) {
          return "The app-level token is missing or was rejected.";
        }
        if (mode.value === "http" && !tokens.signingSecret.value.trim()) {
          return "Paste the signing secret.";
        }
        return null;
      },
    },
    {
      title: "Decide who can talk to the agent",
      body: () => [
        field("Direct messages", dmPolicy),
        ...(dmPolicy.value === "allowlist"
          ? [
              field(
                "Your Slack user ID",
                owner,
                "In Slack: your profile, then More, then Copy member ID.",
              ),
            ]
          : []),
        field("Channels", groupPolicy),
      ],
      ready: () =>
        dmPolicy.value === "allowlist" && !/^[UW][A-Z0-9]+$/u.test(owner.value.trim())
          ? "Enter your Slack member ID (it starts with U)."
          : null,
    },
  ];

  const save = async () => {
    const user = identity.value === "user";
    await patchSlackConfig(
      state.host,
      ["channels", "slack"],
      {
        enabled: true,
        mode: mode.value,
        ...(user ? { postAs: "user", userToken: tokens.userToken.value.trim() } : {}),
        ...(!user ? { botToken: tokens.botToken.value.trim() } : {}),
        ...(mode.value === "socket"
          ? { appToken: tokens.appToken.value.trim() }
          : { signingSecret: tokens.signingSecret.value.trim(), webhookPath: WEBHOOK_PATH }),
        dmPolicy: dmPolicy.value,
        ...(dmPolicy.value === "allowlist" ? { allowFrom: [owner.value.trim()] } : {}),
        groupPolicy: groupPolicy.value,
      },
      "Slack setup from the Slack plugin page",
    );
    await state.reload({ probe: true });
  };

  const render = () => {
    const current = steps[step]!;
    const progress = el("p", `Step ${step + 1} of ${steps.length}`, "slack-muted");
    const message = note("");
    const back = button("Back", () => {
      step -= 1;
      render();
    });
    back.disabled = step === 0;
    const last = step === steps.length - 1;
    const next = button(
      last ? "Save and connect" : "Continue",
      () => {
        const blocked = current.ready?.() ?? null;
        if (blocked) {
          message.textContent = blocked;
          message.className = "slack-note slack-note--warn";
          return;
        }
        if (!last) {
          step += 1;
          render();
          return;
        }
        next.disabled = true;
        message.textContent = "Saving and starting Slack…";
        void save().catch((error) => {
          next.disabled = false;
          message.textContent = `Could not save: ${errorMessage(error)}`;
          message.className = "slack-note slack-note--danger";
        });
      },
      "slack-button slack-button--primary",
    );
    const actions = el("div", undefined, "slack-actions");
    actions.append(back, next, message);
    root.replaceChildren(
      el("p", "Connect Slack so your agents can chat in your workspace.", "slack-muted"),
      card(current.title, progress, ...current.body(), actions),
    );
  };
  for (const control of [identity, mode]) {
    control.addEventListener("change", () => {
      verified = null;
      render();
    });
  }
  dmPolicy.addEventListener("change", render);
  render();
  return root;
}
