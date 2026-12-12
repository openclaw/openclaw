import { createMemo, createUniqueId, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu } from "../../../components/solid/menu.tsx";
import { registerGitHubEnglish } from "../../../i18n/locales/en-github.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  publicationChoices,
  type GitHubPublicationView,
} from "../../../lib/sessions/session-github-publication.ts";

registerGitHubEnglish();

function sourceLabel(source: string): string {
  return t(
    source === "personal"
      ? "githubPublication.personal"
      : source === "agent-override"
        ? "githubPublication.agent"
        : "githubPublication.system",
  );
}

function primaryAction(view: GitHubPublicationView, publishLabel: string | undefined) {
  const { result, error, options, busy, source } = view;
  const { shared, personal } = publicationChoices(view);
  if (busy === "loading") {
    return { label: t("common.loading"), busy: true };
  }
  if (busy || result?.status === "requested" || result?.status === "publishing") {
    return { label: t("chat.pullRequests.publishing"), busy: true };
  }
  if (result?.status === "needs_confirmation") {
    const ready = view.confirmation && view.canPublishPersonal && view.personalReady;
    return ready
      ? { label: t("githubPublication.confirm"), run: view.confirm }
      : { label: t("githubPublication.confirm") };
  }
  if (error && !options) {
    return { label: t("common.retry"), run: view.refresh };
  }
  if (!source || (source === "personal" && !view.personalReady)) {
    return shared || personal ? { label: publishLabel ?? t("chat.pullRequests.publishPr") } : null;
  }
  if (error || result?.status === "failed") {
    return { label: t("common.retry"), run: view.publish };
  }
  return {
    label:
      source === "personal" && !shared && personal
        ? t("githubPublication.publishAs", { account: personal.account.login })
        : (publishLabel ?? t("chat.pullRequests.publishPr")),
    run: view.publish,
  };
}

function statusLine(view: GitHubPublicationView) {
  const { result, error, options, confirmation } = view;
  const { shared, personal } = publicationChoices(view);
  if (error) {
    return {
      alert: true,
      text: options ? error : `${t("githubPublication.statusUnavailable")}: ${error}`,
    };
  }
  switch (result?.status) {
    case "failed":
      return { alert: true, text: `${t("githubPublication.statusFailed")}: ${result.message}` };
    case "requested":
      return { text: t("githubPublication.statusRequested") };
    case "publishing":
      return { text: t("githubPublication.statusPublishing") };
    case "published":
      return { text: "", url: result.url };
    case "needs_confirmation":
      return {
        text: confirmation
          ? `${t("githubPublication.statusConfirm")} · ${t("githubPublication.target", {
              repository: confirmation.repository,
              base: confirmation.baseBranch,
            })} · ${t("githubPublication.pushTarget", {
              repository: confirmation.pushRepository,
              branch: confirmation.branch,
            })}`
          : t("githubPublication.statusConfirm"),
      };
    case undefined:
      break;
  }
  if (view.source === "personal" && !view.personalReady) {
    return { text: t("githubPublication.personalWorkspace") };
  }
  if (options && !shared && !personal && (view.canPublishShared || view.canPublishPersonal)) {
    const reason = t(
      `githubPublication.sharedUnavailable.${options.sharedUnavailableReason ?? "unknown"}`,
    );
    return {
      alert: true,
      text: options.personal === null ? `${reason} ${t("githubPublication.unidentified")}` : reason,
    };
  }
  return null;
}

/** One Publish control and one status line; every outcome is the Gateway's. */
export function GitHubPublication(props: {
  publication: GitHubPublicationView;
  publishLabel?: string;
  hideLabel?: string;
  onHide?: () => void;
}) {
  const id = createUniqueId();
  const action = createMemo(() => primaryAction(props.publication, props.publishLabel));
  const status = createMemo(() => statusLine(props.publication));
  const accounts = createMemo(() => {
    const { shared, personal } = publicationChoices(props.publication);
    const resultStatus = props.publication.result?.status;
    const locked = resultStatus && resultStatus !== "published" && resultStatus !== "failed";
    return shared && personal && !locked
      ? [
          { source: "shared" as const, login: shared.login, label: sourceLabel(shared.source) },
          {
            source: "personal" as const,
            login: personal.account.login,
            label: sourceLabel("personal"),
          },
        ]
      : [];
  });
  return (
    <div class="github-publication">
      <div class="chat-pr__publication-actions">
        <Show when={action()}>
          {(value) => (
            <button
              class="chat-pr__create"
              type="button"
              aria-busy={value().busy ? "true" : undefined}
              disabled={!value().run}
              onClick={() => value().run?.()}
            >
              <Show when={value().busy}>
                <span class="btn__spinner" aria-hidden="true" />
              </Show>
              {value().label}
            </button>
          )}
        </Show>
        <Show when={accounts().length > 1}>
          <Menu
            id={`github-publication-${id}`}
            class="chat-pr__accounts"
            panelClass="chat-pr__accounts-panel"
            label={`${t("githubPublication.account")}: @${
              accounts().find((choice) => choice.source === props.publication.source)?.login ?? ""
            }`}
            placement="bottom-end"
            disabled={props.publication.busy !== null}
            triggerClass="chat-pr__actions-trigger"
            trigger={<Icon name="chevronDown" />}
            items={accounts().map((choice) => ({
              id: choice.source,
              label: `@${choice.login} · ${choice.label}`,
              type: "radio" as const,
              checked: props.publication.source === choice.source,
            }))}
            onSelect={(item) => {
              if (item.id === "shared" || item.id === "personal") {
                props.publication.select(item.id);
              }
            }}
          />
        </Show>
        <Show when={props.onHide}>
          {(hide) => (
            <button
              class="chat-pr__actions-trigger"
              type="button"
              aria-label={props.hideLabel ?? t("chat.pullRequests.hide")}
              title={props.hideLabel ?? t("chat.pullRequests.hide")}
              disabled={props.publication.busy !== null}
              onClick={() => hide()()}
            >
              <Icon name="eyeOff" />
            </button>
          )}
        </Show>
      </div>
      <Show when={status()}>
        {(line) => (
          <p
            class="chat-pr__publication-status"
            role={line().alert ? "alert" : "status"}
            title={line().text || undefined}
          >
            <Show when={line().url} fallback={line().text}>
              {(url) => (
                <a href={url()} target="_blank" rel="noopener noreferrer">
                  {t("chat.pullRequests.openPublishedPr")}
                </a>
              )}
            </Show>
          </p>
        )}
      </Show>
    </div>
  );
}
