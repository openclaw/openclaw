import { buildSlackAppManifest, type SlackAppManifestOptions } from "./app-manifest.js";
import { selectedAccount, type SlackPageState } from "./page-data.js";
import { button, card, el, errorMessage, field, input, link, note } from "./page-dom.js";

export const SLACK_APPS_URL = "https://api.slack.com/apps";

/** Manifest text with copy and download controls; `options` is read on every change. */
export function manifestPanel(options: () => SlackAppManifestOptions) {
  const code = el("pre", undefined, "slack-code");
  const status = note("");
  const render = () => {
    code.textContent = JSON.stringify(buildSlackAppManifest(options()), null, 2);
  };
  const copy = button("Copy manifest", () => {
    void navigator.clipboard.writeText(code.textContent ?? "").then(
      () => {
        status.textContent = "Copied. Paste it into Slack under App Manifest.";
      },
      (error) => {
        status.textContent = `Copy failed: ${errorMessage(error)}`;
      },
    );
  });
  const download = button("Download", () => {
    const url = URL.createObjectURL(
      new Blob([code.textContent ?? ""], { type: "application/json" }),
    );
    const anchor = el("a");
    anchor.href = url;
    anchor.download = "slack-app-manifest.json";
    anchor.click();
    URL.revokeObjectURL(url);
  });
  const actions = el("div", undefined, "slack-actions");
  actions.append(copy, download, status);
  render();
  const node = el("div", undefined, "slack-manifest");
  node.append(actions, code);
  return { node, render, text: () => code.textContent ?? "" };
}

export function publicRequestUrl(base: string, path: string): string | undefined {
  const trimmed = base.trim().replace(/\/+$/u, "");
  return trimmed ? `${trimmed}${path}` : undefined;
}

export function renderApp(state: SlackPageState): HTMLElement {
  const root = el("div", undefined, "slack-section");
  const account = selectedAccount(state);
  if (!account) {
    return root;
  }
  const appName = input("OpenClaw");
  const base = input(window.location.origin, "url", "https://gateway.example.com");
  const panel = manifestPanel(() => ({
    appName: appName.value,
    identity: account.identity,
    mode: account.mode,
    requestUrl: publicRequestUrl(base.value, account.webhookPath),
    slashCommand: account.slashCommand,
  }));
  appName.addEventListener("input", panel.render);
  base.addEventListener("input", panel.render);
  const controls = el("div", undefined, "slack-row");
  controls.append(field("App name", appName));
  if (account.mode !== "socket") {
    controls.append(
      field(
        "Public Gateway URL",
        base,
        `Slack sends events to this URL plus ${account.webhookPath}. It must be reachable from the internet.`,
      ),
    );
  }

  const scopes = el("div");
  const check = button("Check granted scopes", () => {
    check.disabled = true;
    scopes.replaceChildren(note("Asking Slack…"));
    void state.host
      .request<{
        team: { name?: string };
        grantedScopes: string[];
        missingScopes: string[];
      }>("slack.admin.appScopes", { accountId: account.accountId })
      .then(
        (result) => {
          scopes.replaceChildren(
            result.missingScopes.length
              ? note(
                  `Missing ${result.missingScopes.length} scope${result.missingScopes.length === 1 ? "" : "s"}: ${result.missingScopes.join(", ")}. Paste the manifest above into your Slack app, then reinstall it to the workspace.`,
                  "warn",
                )
              : note(
                  `All ${result.grantedScopes.length} granted scopes cover what OpenClaw needs${result.team.name ? ` in ${result.team.name}` : ""}.`,
                  "ok",
                ),
          );
        },
        (error) => scopes.replaceChildren(note(errorMessage(error), "danger")),
      )
      .finally(() => {
        check.disabled = false;
      });
  });

  root.append(
    card(
      "Slack app manifest",
      note(
        "This manifest matches this connection's settings. Slack does not update apps automatically: paste it under App Manifest in your app's settings and reinstall when scopes change.",
      ),
      controls,
      panel.node,
      link("Open your Slack apps", SLACK_APPS_URL),
    ),
    card(
      "Scopes",
      note("Compare the token's granted scopes with what OpenClaw uses."),
      check,
      scopes,
    ),
  );
  return root;
}
