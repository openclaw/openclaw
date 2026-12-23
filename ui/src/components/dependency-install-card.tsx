import { For, Show } from "solid-js";
import { registerPluginManagementEnglish } from "../i18n/locales/en-plugin-management.ts";
import type { DependencyInstallProgress, PluginDependency } from "../lib/plugins/dependencies.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import "../styles/components/dependency-install-card.css";

registerEnglishCatalog(registerPluginManagementEnglish);

export type DependencyInstallRow = {
  id: string;
  name: string;
  kind?: "plugin" | "cli";
  description: string;
  status: "ready" | "installed" | "installing" | "blocked";
  onDetails?: () => void;
};

export function presentPluginDependencies(
  dependencies: readonly PluginDependency[],
  progress: Pick<DependencyInstallProgress, "active" | "completed" | "reviewedRows"> | undefined,
  openDetails: (catalogId: string) => void,
): DependencyInstallRow[] {
  return dependencies.map((dependency): DependencyInstallRow => {
    const catalogId = dependency.kind === "plugin" ? dependency.catalogId : undefined;
    return {
      id: dependency.id,
      name: dependency.name,
      kind: dependency.kind === "plugin" ? "plugin" : "cli",
      description: dependency.blocked ?? dependency.description ?? dependency.bins.join(", "),
      status:
        dependency.installed ||
        (progress?.reviewedRows === dependencies && progress.completed.has(dependency.id))
          ? "installed"
          : dependency.blocked
            ? "blocked"
            : progress?.active === dependency.id
              ? "installing"
              : "ready",
      onDetails: catalogId ? () => openDetails(catalogId) : undefined,
    };
  });
}

export function DependencyInstallCard(props: {
  name: string;
  packageName: string;
  kind?: "plugin" | "skill";
  installed?: boolean;
  group?: boolean;
  rows: readonly DependencyInstallRow[];
  busy: boolean;
  checking?: boolean;
  disabled?: boolean;
  error?: string;
  warnings?: readonly string[];
  onInstall: () => void;
  onInstallOnly?: () => void;
  onDetails?: () => void;
}) {
  const count = () =>
    (props.installed || props.group ? 0 : 1) +
    props.rows.filter((row) => row.status !== "installed").length;
  const title = () =>
    t(
      props.installed ? "chat.clawhub.installRequirements" : "chat.clawhub.installWithDependencies",
      { name: props.name },
    );
  const actionLabel = () =>
    props.checking
      ? t("chat.clawhub.checkingDependencies")
      : count() === 0
        ? t("pluginsPage.installed")
        : props.busy
          ? t("chat.clawhub.installing")
          : props.error
            ? t("common.retry")
            : count() === 1
              ? t("chat.clawhub.installItem")
              : t("chat.clawhub.installItems", { count: String(count()) });
  return (
    <section
      class="card dependency-install-card"
      aria-label={title()}
      aria-busy={props.busy || props.checking ? "true" : "false"}
    >
      <header class="dependency-install-card__header">
        <span class="dependency-install-card__icon" aria-hidden="true">
          <Icon name={props.kind === "skill" ? "sparkles" : "plug"} />
        </span>
        <div>
          <h3>{title()}</h3>
          <p class="muted">{t("chat.clawhub.currentAgent")}</p>
        </div>
      </header>
      <div class="dependency-install-card__rows">
        <Show when={!props.group}>
          <div class="dependency-install-card__row">
            <Show
              when={props.installed}
              fallback={<input type="checkbox" checked disabled aria-label={props.name} />}
            >
              <Icon name="check" />
            </Show>
            <span>
              <strong>{props.name}</strong>
              <small>{props.packageName}</small>
            </span>
            <span class="chip">
              {t(props.kind === "skill" ? "chat.clawhub.skill" : "chat.clawhub.plugin")}
            </span>
          </div>
        </Show>
        <For each={props.rows} keyed={(row) => row.id}>
          {(row) => (
            <div class="dependency-install-card__row">
              <Show
                when={row().status === "installed"}
                fallback={
                  <input
                    type="checkbox"
                    checked
                    disabled
                    aria-label={t("chat.clawhub.requiredNamed", { name: row().name })}
                  />
                }
              >
                <Icon name="check" />
              </Show>
              <span>
                <strong>
                  <Show when={row().onDetails} fallback={row().name}>
                    <button
                      type="button"
                      class="dependency-install-card__details"
                      aria-label={t("chat.clawhub.dependencyDetails", { name: row().name })}
                      onClick={() => row().onDetails?.()}
                    >
                      {row().name}
                    </button>
                  </Show>
                </strong>
                <small>{row().description}</small>
              </span>
              <span
                class={[
                  "dependency-install-card__status",
                  { "dependency-install-card__status--ok": row().status === "installed" },
                ]}
              >
                <Show when={row().status === "installing"}>
                  <span class="btn__spinner" aria-hidden="true" />
                </Show>
                {t(
                  "chat.clawhub.dependencyStatus." +
                    (row().status === "ready" && row().kind === "plugin" ? "plugin" : row().status),
                )}
              </span>
            </div>
          )}
        </For>
      </div>
      <Show when={props.error}>
        {(error) => <InlineAlert tone="danger">{error()}</InlineAlert>}
      </Show>
      <Show when={props.warnings?.length}>
        <InlineAlert tone="warning">{props.warnings?.join("\n")}</InlineAlert>
      </Show>
      <footer class="dependency-install-card__footer">
        <p class="muted">{t("chat.clawhub.installHostNotice")}</p>
        <div class="row">
          <Show
            when={
              props.onInstallOnly &&
              (props.error || props.rows.some((row) => row.status === "blocked"))
            }
          >
            <button
              type="button"
              class="btn"
              disabled={props.busy || props.checking || props.disabled}
              onClick={() => props.onInstallOnly?.()}
            >
              {t("chat.clawhub.installPluginOnly")}
            </button>
          </Show>
          <Show when={props.onDetails}>
            <button type="button" class="btn" onClick={() => props.onDetails?.()}>
              {t("chat.clawhub.details")}
            </button>
          </Show>
          <button
            type="button"
            class="btn primary"
            disabled={
              props.busy ||
              props.checking ||
              props.disabled ||
              count() === 0 ||
              props.rows.some((row) => row.status === "blocked")
            }
            onClick={() => props.onInstall()}
          >
            {actionLabel()}
          </button>
        </div>
      </footer>
    </section>
  );
}
