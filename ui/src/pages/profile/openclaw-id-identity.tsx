import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import {
  GatewayRequestError,
  resolveGatewayErrorDetailCode,
} from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { clawNameFromHostname } from "../../components/openclaw-id/claw-name.ts";
import { RetryAction, SettingsRow, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { registerProfileEnglish } from "../../i18n/locales/en-profile.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { linkOpenClawIdToProfile } from "../../lib/openclaw-id/link-profile.ts";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { projectApplicationConfig, projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerProfileEnglish);

type Link = { email: string | null; owner: boolean };
type RowState =
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "unavailable" }
  | { kind: "failed" }
  | { kind: "ready"; links: Link[]; claw: string | null; canLink: boolean };

export function OpenClawIdIdentity() {
  const context = useApplication();
  const config = projectApplicationConfig(context.config);
  const gateway = projectGateway(context.gateway);
  return (
    <Show when={config.read().openclawIdEnabled && gateway.read().snapshot.client} keyed>
      {(client) => <OpenClawIdIdentityRow client={client} />}
    </Show>
  );
}

function OpenClawIdIdentityRow(props: { client: GatewayBrowserClient }) {
  const context = useApplication();
  const [state, setState] = createSignal<RowState>({ kind: "loading" });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const client = () => context.gateway.snapshot.client;
  const lifetime = new AbortController();
  const load = async () => {
    if (lifetime.signal.aborted) {
      return;
    }
    const current = props.client;
    const status = await current.request<OpenClawIdStatusResult>("openclawId.status", {});
    if (lifetime.signal.aborted || current !== client()) {
      return;
    }
    if (status.status.state === "off") {
      setState({ kind: "off" });
      return;
    }
    const canLink = status.accountSignIn === "device";
    const { linked } = await current.request<{ linked: Link[] }>("openclawId.account", {
      action: "link_status",
    });
    if (lifetime.signal.aborted || current !== client()) {
      return;
    }
    if (!canLink && linked.length === 0) {
      setState({ kind: "unavailable" });
      return;
    }
    setState({
      kind: "ready",
      links: linked,
      canLink,
      claw: status.link.hostname ? clawNameFromHostname(status.link.hostname) : null,
    });
  };
  const reload = () => {
    setState({ kind: "loading" });
    void load().catch((cause: unknown) =>
      setState({
        kind:
          cause instanceof GatewayRequestError &&
          resolveGatewayErrorDetailCode(cause) === "not_personal_connection"
            ? "unavailable"
            : "failed",
      }),
    );
  };
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await load();
    } catch (cause) {
      setError(
        formatUiError(cause instanceof Error ? cause.message : t("profilePage.openclawId.failed")),
      );
    } finally {
      setBusy(false);
    }
  };
  const link = () =>
    run(async () => {
      const current = client();
      if (!current) {
        return;
      }
      const outcome = await linkOpenClawIdToProfile(current, lifetime.signal);
      if (outcome === "linked_elsewhere") {
        setError(t("profilePage.openclawId.linkedElsewhere"));
      } else if (outcome === "link_approval_required") {
        setError(t("profilePage.openclawId.approvalRequired"));
      } else if (outcome === "profile_linked") {
        setError(t("profilePage.openclawId.profileLinked"));
      } else if (outcome === "owner_profile" || outcome === "profile_changed") {
        setError(t("profilePage.openclawId.failed"));
      }
    });
  const unlink = () =>
    run(async () => {
      await client()?.request("openclawId.account", { action: "unlink" });
    });
  const label = (linked: Link, claw: string | null) => {
    const email = linked.email ?? t("profilePage.openclawId.title");
    return linked.owner && claw ? t("profilePage.openclawId.ownerOf", { email, claw }) : email;
  };
  const ready = () => {
    const current = state();
    return current.kind === "ready" ? current : undefined;
  };
  onSettled(() => {
    reload();
    return () => {
      lifetime.abort();
    };
  });
  const linkButton = (disabled: boolean) => (
    <button
      class="btn btn--sm"
      disabled={disabled}
      aria-label={t("profilePage.openclawId.link")}
      onClick={() => void link()}
    >
      {t("profilePage.openclawId.linkShort")}
    </button>
  );
  return (
    <Show when={state().kind !== "off"}>
      <SettingsRow
        setting="profile.openclawId"
        title={t("profilePage.openclawId.title")}
        description={
          <Switch>
            <Match when={state().kind === "loading"}>
              <SettingsStatus kind="muted" label={t("common.loading")} />
            </Match>
            <Match when={state().kind === "unavailable"}>
              <SettingsStatus kind="muted" label={t("profilePage.openclawId.unavailable")} />
            </Match>
            <Match when={state().kind === "failed"}>
              <SettingsStatus kind="danger" label={t("profilePage.openclawId.loadFailed")} />
            </Match>
            <Match when={ready()}>
              {(current) => (
                <Show
                  when={current().links.length > 0}
                  fallback={
                    <>
                      <SettingsStatus kind="muted" label={t("profilePage.openclawId.notLinked")} />
                      <span> {t("profilePage.openclawId.notLinkedHelp")}</span>
                    </>
                  }
                >
                  <span class="identity-emails">
                    <For each={current().links}>
                      {(linked) => (
                        <span class="identity-account">{label(linked, current().claw)}</span>
                      )}
                    </For>
                  </span>
                </Show>
              )}
            </Match>
          </Switch>
        }
        control={
          <Switch fallback={linkButton(true)}>
            <Match when={state().kind === "failed"}>
              <RetryAction onRetry={reload} />
            </Match>
            <Match when={state().kind === "unavailable"}>{null}</Match>
            <Match when={ready()}>
              {(current) => (
                <Show when={current().canLink}>
                  <Show when={current().links.length > 0} fallback={linkButton(busy())}>
                    <button class="btn btn--sm" disabled={busy()} onClick={() => void unlink()}>
                      {t("profilePage.openclawId.unlink")}
                    </button>
                  </Show>
                </Show>
              )}
            </Match>
          </Switch>
        }
      />
      <Show when={error()}>
        <div class="settings-row identity-error" role="alert" data-settings-info>
          <span class="settings-row__desc">{error()}</span>
        </div>
      </Show>
    </Show>
  );
}
