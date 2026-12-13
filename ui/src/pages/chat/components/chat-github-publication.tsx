import { createMemo, createUniqueId, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu } from "../../../components/solid/menu.tsx";
import { registerGitHubEnglish } from "../../../i18n/locales/en-github.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  publicationChoices,
  recordedSource,
  type GitHubPublicationView,
} from "../../../lib/sessions/github-publication-owner.ts";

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
  const { result, error, busy, source } = view;
  const { shared, personal } = publicationChoices(view);
  if (busy === "loading") {
    return { label: t("common.loading"), busy: true };
  }
  if (busy) {
    return { label: t("chat.pullRequests.publishing"), busy: true };
  }
  // A failed read retries as a read. An earlier publish whose outcome is unknown resends with
  // its original key and account once that account's workspace is ready.
  if (error) {
    return { label: t("common.retry"), run: view.retry };
  }
  if (view.unconfirmed) {
    return view.source === "personal" && !view.personalReady
      ? { label: t("common.retry") }
      : { label: t("common.retry"), run: view.retry };
  }
  if (result?.status === "requested" || result?.status === "publishing") {
    // My GitHub writes send no publication events; a status read is how another view settles.
    return recordedSource(result) === "personal"
      ? { label: t("githubPublication.checkStatus"), run: view.refresh }
      : { label: t("chat.pullRequests.publishing"), busy: true };
  }
  if (result?.status === "needs_confirmation") {
    const ready = view.confirmation && view.canPublishPersonal && view.personalReady;
    return ready
      ? { label: t("githubPublication.confirm"), run: view.confirm }
      : { label: t("githubPublication.confirm") };
  }
  // The receipt's link is the whole outcome and the action; a new publication needs a new opportunity.
  if (result?.status === "published") {
    return { label: t("chat.pullRequests.openPublishedPr"), href: result.url };
  }
  // Account discovery that may clear on its own (rate limit, unverified) offers a read-only
  // Retry; it never writes.
  const reason = view.options?.sharedUnavailableReason;
  if (!shared && !personal && (reason === "rate_limited" || reason === "unverified")) {
    return { label: t("common.retry"), run: view.refresh };
  }
  if (!source || (source === "personal" && !view.personalReady)) {
    return shared || personal ? { label: publishLabel ?? t("chat.pullRequests.publishPr") } : null;
  }
  // The account the click sends, as captured; naming it when the offer moved on is never a
  // silent substitution.
  const login = view.account ?? "";
  const stale = login !== (source === "personal" ? personal?.account.login : shared?.login);
  const publishAs = t("githubPublication.publishAs", { account: login });
  if (result?.status === "failed") {
    // A different or unavailable original publisher is replaced by the account named here.
    const same = source === recordedSource(result) && login === result.publisher?.login;
    return {
      label: same ? t("common.retry") : publishAs,
      run: view.publish,
    };
  }
  return {
    label:
      stale || (source === "personal" && !shared)
        ? publishAs
        : (publishLabel ?? t("chat.pullRequests.publishPr")),
    run: view.publish,
  };
}

/** The checkpoint being confirmed, plus why Confirm is disabled when the workspace is not ready. */
function confirmationText(view: GitHubPublicationView) {
  const { confirmation } = view;
  const detail = confirmation
    ? `${t("githubPublication.statusConfirm")} · ${t("githubPublication.target", {
        repository: confirmation.repository,
        base: confirmation.baseBranch,
      })} · ${t("githubPublication.pushTarget", {
        repository: confirmation.pushRepository,
        branch: confirmation.branch,
      })} · @${confirmation.account.login} · ${confirmation.sourceHeadCommit.slice(0, 7)} · ${confirmation.workspaceTree.slice(0, 7)}`
    : t("githubPublication.statusConfirm");
  return view.canPublishPersonal && !view.personalReady
    ? `${detail} ${t("githubPublication.personalWorkspace")}`
    : detail;
}

function statusLine(view: GitHubPublicationView) {
  const { result, error, options } = view;
  const { shared, personal } = publicationChoices(view);
  const blocked = view.unconfirmed && view.source === "personal" && !view.personalReady;
  if (error && blocked) {
    return { alert: true, text: `${error} ${t("githubPublication.personalWorkspace")}` };
  }
  if (error) {
    return {
      alert: true,
      text: options ? error : `${t("githubPublication.statusUnavailable")}: ${error}`,
    };
  }
  if (view.unconfirmed && !view.busy) {
    return view.source === "personal" && !view.personalReady
      ? { text: t("githubPublication.personalWorkspace") }
      : { alert: true, text: t("githubPublication.unconfirmed") };
  }
  switch (result?.status) {
    case "failed":
      // The Gateway's message is generic; nextAction names the cause and the remedy.
      return { alert: true, text: `${t("githubPublication.statusFailed")}: ${result.nextAction}` };
    case "requested":
      return { text: t("githubPublication.statusRequested") };
    case "publishing":
      return { text: t("githubPublication.statusPublishing") };
    case "published":
      // Open PR is the action; there is nothing left to report.
      return null;
    case "needs_confirmation":
      // The original account and checkpoint tell apart two requests on the same branch, so the
      // whole line stays readable.
      return {
        full: true,
        text: confirmationText(view),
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
    // A published receipt has no publish action, so it offers no account choice either.
    const locked = props.publication.unconfirmed || (resultStatus && resultStatus !== "failed");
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
            <Show
              when={value().href}
              fallback={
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
              }
            >
              {(href) => (
                <a class="chat-pr__create" href={href()} target="_blank" rel="noopener noreferrer">
                  {value().label}
                </a>
              )}
            </Show>
          )}
        </Show>
        <Show when={accounts().length > 1}>
          <Menu
            id={`github-publication-${id}`}
            class="chat-pr__accounts"
            panelClass="chat-pr__accounts-panel"
            label={`${t("githubPublication.account")}: @${props.publication.account ?? ""}`}
            placement="bottom-end"
            disabled={props.publication.busy !== null || props.publication.error !== null}
            triggerClass="chat-pr__actions-trigger"
            trigger={<Icon name="chevronDown" />}
            items={accounts().map((choice) => ({
              id: choice.source,
              label: `@${choice.login} · ${choice.label}`,
              type: "radio" as const,
              // A captured account the offer no longer names checks no row; picking the
              // replacement is an explicit choice.
              checked:
                props.publication.source === choice.source &&
                props.publication.account === choice.login,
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
            data-full={"full" in line() ? "" : undefined}
            title={line().text}
          >
            {line().text}
          </p>
        )}
      </Show>
    </div>
  );
}
