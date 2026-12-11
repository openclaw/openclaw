import type { JSX } from "@solidjs/web";
import { createMemo, For, Errored, Loading } from "solid-js";
import type { CapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import {
  PLUGIN_DECLARED_SURFACE_GROUPS,
  type PluginDeclaredSurfaceGroup,
} from "../../../../packages/gateway-protocol/src/schema/plugin-declared-surface-groups.js";
import type { PluginInstallSetupReview } from "../../../../packages/gateway-protocol/src/schema/plugin-install-setup.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import "../../components/modal-dialog.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  RetryAction,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { registerPluginConsentEnglish } from "../../i18n/locales/en-plugin-consent.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { formatUnit } from "../../lib/format.ts";
import type {
  PluginInstallRequest,
  PluginDeclaredSurface,
  PluginHookGrant,
  PluginInspectSource,
  PluginOperatorGrants,
  PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { PluginArtTile } from "./presentation.tsx";
import { ReasonedDisabledControl } from "./reasoned-disabled-control.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

registerEnglishCatalog(registerPluginConsentEnglish);

type PluginConsentIntent =
  | { kind: "enable"; pluginId: string; rowKey: string }
  | { kind: "install"; request: PluginInstallRequest; rowKey: string };

type PluginConsentFallback = {
  name: string;
  version?: string;
  official?: boolean;
};

export type PluginConsentState = {
  intent: PluginConsentIntent;
  pluginId: string;
  fallback: PluginConsentFallback;
  details?: CapabilityConsentErrorDetails;
  setupReview?: PluginInstallSetupReview;
};

export type PluginConsentInspectionRead = { result: Promise<string | null> };

type PluginConsentDialogProps = {
  registerIcon?: (readId: () => string) => () => void;
  consent: PluginConsentState;
  inspection: PluginsInspectResult | null;
  inspectionRead: PluginConsentInspectionRead | null;
  loading: boolean;
  error: string | null;
  iconUrl?: string;
  iconLoading?: boolean;
  canMutate: boolean;
  mutationBlockedReason: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onRetry: () => void;
};

function renderPluginMetaRow(label: string, value: JSX.Element | string, warning = false) {
  return (
    <SettingsRow
      info
      title={label}
      control={<span class={{ "plugins-consent__row--warning": warning }}> {value}</span>}
      stackedOnNarrow
      carapace
    />
  );
}

function renderCapabilityItems(items: readonly string[]) {
  return <span class="plugins-consent__items">{items.join(", ")}</span>;
}

const CAPABILITY_GROUP_LABELS = {
  channels: "pluginsPage.categoryChannels",
  providers: "pluginsPage.categoryProviders",
  tools: "pluginsPage.categoryTools",
  contracts: "pluginConsent.contracts",
  hooks: "pluginConsent.hooks",
  mcpServers: "pluginConsent.mcpServers",
  cliCommands: "pluginConsent.cliCommands",
  cliBackends: "pluginConsent.cliBackends",
  skills: "pluginConsent.skills",
  dangerousConfigFlags: "pluginConsent.dangerousFlags",
} as const satisfies Record<PluginDeclaredSurfaceGroup, string>;

function renderCapabilityRows(surface: Partial<PluginDeclaredSurface>, widened = false) {
  return PLUGIN_DECLARED_SURFACE_GROUPS.flatMap((group) => {
    const items = surface[group];
    return items?.length && (widened || group !== "dangerousConfigFlags")
      ? [
          renderPluginMetaRow(
            t(CAPABILITY_GROUP_LABELS[group]),
            renderCapabilityItems(items),
            widened,
          ),
        ]
      : [];
  });
}

function renderPluginDeclaredCapabilities(declared: PluginDeclaredSurface): JSX.Element {
  const rows = renderCapabilityRows(declared);
  return (
    <SettingsSection
      title={t("pluginConsent.declaredTitle")}
      description={t("pluginConsent.declaredDescription")}
      carapace
    >
      {rows.length ? rows : <SettingsRow info title={t("pluginConsent.declaredEmpty")} carapace />}
      {declared.hooks.length === 0
        ? renderPluginMetaRow(t("pluginConsent.hooks"), t("pluginConsent.runtimeHooks"))
        : undefined}
      {declared.dangerousConfigFlags.length > 0
        ? renderPluginMetaRow(
            t("pluginConsent.dangerousFlags"),
            renderCapabilityItems(declared.dangerousConfigFlags),
            true,
          )
        : undefined}
    </SettingsSection>
  );
}

function renderWidenedCapabilities(details: CapabilityConsentErrorDetails) {
  if (!details.widened) {
    return undefined;
  }
  const rows = renderCapabilityRows(details.widened, true);
  if (rows.length === 0) {
    return undefined;
  }
  return (
    <section class="plugins-consent__section oc-section">
      <h3>{t("pluginConsent.widenedTitle")}</h3>
      <p class="plugins-consent__description">
        {t("pluginConsent.widenedDescription")}{" "}
        {details.acceptedAt
          ? t("pluginConsent.previouslyAccepted", { date: details.acceptedAt })
          : undefined}
      </p>
      <div class="plugins-consent__rows">{rows}</div>
    </section>
  );
}

function grantValue(grant: PluginHookGrant, on: string, off: string) {
  return `${t(grant.effective ? on : off)} ${t(
    grant.configured === undefined ? "pluginConsent.grantDefault" : "pluginConsent.grantConfigured",
  )}`;
}

function modelOverrideValue(key: string, allowed: boolean | undefined): string | undefined {
  return allowed === undefined
    ? undefined
    : t(key, { value: t(allowed ? "pluginConsent.allowed" : "pluginConsent.blocked") });
}

function modelOverrideSummary(
  overrides: NonNullable<PluginOperatorGrants["llm"] | PluginOperatorGrants["subagent"]>,
): string {
  const values = [
    modelOverrideValue("pluginConsent.modelOverride", overrides.allowModelOverride),
    overrides.allowedModels?.length
      ? t("pluginConsent.allowedModels", { models: overrides.allowedModels.join(", ") })
      : undefined,
    "allowedCompletionModels" in overrides && overrides.allowedCompletionModels?.length
      ? t("pluginConsent.allowedCompletionModels", {
          models: overrides.allowedCompletionModels.join(", "),
        })
      : undefined,
    "allowAuthProfileOverride" in overrides
      ? modelOverrideValue("pluginConsent.authProfileOverride", overrides.allowAuthProfileOverride)
      : undefined,
    "allowAgentIdOverride" in overrides
      ? modelOverrideValue("pluginConsent.agentIdOverride", overrides.allowAgentIdOverride)
      : undefined,
  ];
  return values.filter(Boolean).join(" · ") || t("pluginConsent.noOverrides");
}

function renderPluginGrants(grants: PluginOperatorGrants, origin?: string): JSX.Element {
  const conversation = grants.hooks.allowConversationAccess;
  return (
    <SettingsSection
      title={t("pluginConsent.grantsTitle")}
      description={t("pluginConsent.grantsDescription")}
      carapace
    >
      <SettingsRow
        info
        title={t("pluginConsent.promptInjection")}
        description={t("pluginConsent.promptInjectionDescription")}
        control={
          <span>
            {grantValue(
              grants.hooks.allowPromptInjection,
              "pluginConsent.allowed",
              "pluginConsent.blocked",
            )}
          </span>
        }
        stackedOnNarrow
        carapace
      />
      {renderPluginMetaRow(
        t("pluginConsent.conversationAccess"),
        <>
          {grantValue(conversation, "pluginConsent.on", "pluginConsent.off")}
          {!conversation.effective &&
          conversation.configured === undefined &&
          origin !== "bundled" ? (
            <span class="plugins-consent__hint">{t("pluginConsent.externalAccessHint")}</span>
          ) : undefined}
        </>,
      )}
      <For each={["llm", "subagent"] as const}>
        {(key) => {
          const overrides = grants[key];
          return overrides
            ? renderPluginMetaRow(
                t(
                  key === "llm"
                    ? "pluginConsent.modelOverrides"
                    : "pluginConsent.subagentModelOverrides",
                ),
                modelOverrideSummary(overrides),
              )
            : undefined;
        }}
      </For>
    </SettingsSection>
  );
}

const SOURCE_KIND_LABELS = {
  bundled: "pluginsPage.included",
  "official-catalog": "pluginsPage.official",
  clawhub: "pluginConsent.sourceClawHub",
  npm: "pluginConsent.sourceNpm",
  git: "pluginConsent.sourceGit",
  path: "pluginConsent.sourcePath",
  archive: "pluginConsent.sourceArchive",
  marketplace: "pluginConsent.sourceMarketplace",
} as const satisfies Record<PluginInspectSource["kind"], string>;

const PLUGIN_ORIGIN_LABELS: Readonly<Record<string, string>> = {
  bundled: "pluginsPage.included",
  global: "pluginsPage.global",
  workspace: "pluginsPage.workspace",
  config: "pluginsPage.config",
  official: "pluginsPage.official",
};

function pluginOriginLabel(origin: string | undefined, official?: boolean): string | null {
  if (official) {
    return t("pluginsPage.official");
  }
  const label =
    origin && Object.hasOwn(PLUGIN_ORIGIN_LABELS, origin)
      ? PLUGIN_ORIGIN_LABELS[origin]
      : undefined;
  return label ? t(label) : (origin ?? (official === false ? t("pluginConsent.community") : null));
}

/** The header names the source kind and package; this adds only a distinct spec and the pin. */
function renderProvenance(source: PluginInspectSource | undefined) {
  const spec = source?.spec && source.spec !== source.packageName ? source.spec : undefined;
  if (!source || (!spec && !source.integrity)) {
    return undefined;
  }
  const integrityLabel =
    source.integrityKind === "sha256"
      ? t("pluginConsent.sha256")
      : source.integrityKind === "git-commit"
        ? t("pluginConsent.commit")
        : t("pluginConsent.integrity");
  return (
    <>
      <div class="plugins-consent__provenance">
        {spec ? <span>{spec}</span> : undefined}
        {source.integrity ? (
          <span title={source.integrity}>
            {integrityLabel}: <code>{source.integrity.slice(0, 20)}…</code>
          </span>
        ) : undefined}
      </div>
      {source.integrity ? (
        <p class="plugins-consent__hint">{t("pluginConsent.pinnedArtifact")}</p>
      ) : undefined}
    </>
  );
}

function renderTrust(trust: PluginsInspectResult["trust"]) {
  if (!trust) {
    return undefined;
  }
  const label = t(
    trust.disposition === "clean"
      ? "pluginConsent.verifiedClean"
      : trust.disposition === "review-recommended"
        ? "pluginConsent.reviewRecommended"
        : trust.disposition === "review-required"
          ? "pluginConsent.reviewRequired"
          : "pluginConsent.trustBlocked",
  );
  const kind =
    trust.disposition === "clean" ? "ok" : trust.disposition === "blocked" ? "danger" : "warn";
  return (
    <section class="plugins-consent__trust">
      <SettingsStatus kind={kind} label={label} carapace />
      {trust.reasons?.length ? (
        <ul>
          <For each={trust.reasons}>{(reason) => <li>{reason}</li>}</For>
        </ul>
      ) : undefined}
      {trust.checkedAt ? (
        <p class="plugins-consent__hint">
          {t("pluginConsent.scanDate", { date: trust.checkedAt })}
        </p>
      ) : undefined}
    </section>
  );
}

export function renderPluginConsentDialog(props: PluginConsentDialogProps): JSX.Element {
  const consent = () => props.consent;
  const inspection = createMemo(() => props.inspection);
  const receipt = createMemo(() => props.inspectionRead);
  const details = () => consent().details;
  const setupReview = () => consent().setupReview;
  const plugin = () => inspection()?.plugin;
  const fallback = () => consent().fallback;
  const slug = () => consent().pluginId;
  const name = () => plugin()?.name ?? fallback().name;
  const version = () => plugin()?.version ?? fallback().version;
  const origin = () => pluginOriginLabel(plugin()?.origin, fallback().official);
  // Origin, source and package once, under the name: "Global · ClawHub · calendar-plus".
  const meta = () => {
    const source = inspection()?.source;
    const parts = [
      origin(),
      source ? t(SOURCE_KIND_LABELS[source.kind]) : undefined,
      source?.packageName,
    ];
    return [...new Set(parts.filter(Boolean))].join(" · ");
  };
  const action = () =>
    props.busy
      ? t("pluginsPage.working")
      : setupReview()
        ? t("pluginsPage.installSetup.confirm")
        : t("pluginConsent.enableNamed", { name: name() });
  const confirmUnavailable = () =>
    !props.canMutate ||
    props.busy ||
    (!setupReview() && (props.loading || Boolean(props.error) || !inspection()));
  const confirm = (
    <button
      type="button"
      class="btn primary"
      disabled={confirmUnavailable() && !props.mutationBlockedReason}
      aria-disabled={!props.canMutate ? "true" : undefined}
      onClick={() => {
        if (confirmUnavailable()) {
          return;
        }
        props.onConfirm();
      }}
    >
      {action()}
    </button>
  );
  function SetupBody() {
    return (
      <>
        <p class="plugins-consent__description">{t("pluginsPage.installSetup.review")}</p>
        <For each={setupReview()?.plugins ?? []}>
          {(entry) => (
            <SettingsSection
              title={formatUiExternalText(entry.name)}
              description={formatUiExternalText(entry.setup.description)}
              carapace
            >
              <For each={entry.setup.downloads}>
                {(download) => (
                  <SettingsRow
                    info
                    title={formatUiExternalText(download.label)}
                    description={formatUiExternalText(download.url)}
                    control={
                      <span>
                        {formatUnit({ value: download.bytes, unit: "byte", unitDisplay: "long" })}
                      </span>
                    }
                    carapace
                  />
                )}
              </For>
              <For each={entry.setup.resources}>
                {(resource) => <SettingsRow info title={formatUiExternalText(resource)} carapace />}
              </For>
              <For each={entry.setup.configChanges}>
                {(change) => (
                  <SettingsRow
                    info
                    title={formatUiExternalText(change.description)}
                    description={formatUiExternalText(change.path)}
                    carapace
                  />
                )}
              </For>
            </SettingsSection>
          )}
        </For>
      </>
    );
  }
  function InspectionBody() {
    const readiness = createMemo(() =>
      receipt()?.result.then((error) => {
        if (error) {
          throw new Error(error);
        }
        return null;
      }),
    );
    return (
      <>
        {readiness()}
        {inspection() ? (
          <>
            {renderProvenance(inspection()!.source)} {renderTrust(inspection()!.trust)}
            {details() ? renderWidenedCapabilities(details()!) : undefined}
            {renderPluginDeclaredCapabilities(inspection()!.declared)}
            {renderPluginGrants(inspection()!.grants, plugin()?.origin)}
          </>
        ) : (
          <p class="plugins-consent__description">{t("pluginConsent.fallback")}</p>
        )}
      </>
    );
  }
  return (
    <openclaw-modal-dialog
      class="plugins-consent-modal"
      label={name()}
      style={{ "--openclaw-modal-width": "min(560px, calc(100vw - 32px))" }}
      onModal-cancel={() => props.onCancel()}
    >
      <section class="oc-dialog plugins-consent" data-plugin-consent={consent().intent.kind}>
        <header class="oc-dialog__header plugins-consent__header">
          <PluginArtTile
            registerIcon={props.registerIcon}
            slug={slug()}
            name={name()}
            iconUrl={props.iconUrl}
            loading={props.iconLoading}
          />
          <div class="plugins-consent__identity">
            <div class="plugins-detail__title">
              <h2>{name()}</h2>
              {version() ? <span class="plugins-version">{`v${version()}`}</span> : undefined}
            </div>
            {meta() ? <p class="plugins-consent__description">{meta()}</p> : undefined}
          </div>
          <IconButton
            size={28}
            class="oc-dialog__close"
            icon="x"
            label={t("common.close")}
            tooltip={false}
            onClick={() => props.onCancel()}
          />
        </header>
        <div class="oc-dialog__body">
          {setupReview() ? (
            <SetupBody />
          ) : (
            <Loading
              on={receipt()}
              fallback={
                <p class="plugins-consent__hint" role="status">
                  {t("pluginConsent.loading")}
                </p>
              }
            >
              <Errored
                fallback={(error, reset) => (
                  <InlineAlert tone="danger" class="plugins-consent__error" role="alert">
                    <span>{formatUiError(error())}</span>
                    <RetryAction
                      type="button"
                      class="btn btn--sm oc-action oc-action-secondary"
                      label={t("pluginsPage.tryAgain")}
                      onRetry={() => {
                        props.onRetry();
                        reset();
                      }}
                    />
                  </InlineAlert>
                )}
              >
                <InspectionBody />
              </Errored>
            </Loading>
          )}
        </div>
        <openclaw-modal-actions class="oc-dialog__footer plugins-consent__actions">
          <button
            type="button"
            class="btn oc-action oc-action-secondary"
            onClick={() => props.onCancel()}
          >
            {t("pluginsPage.cancel")}
          </button>
          <ReasonedDisabledControl reason={props.mutationBlockedReason}>
            {confirm}
          </ReasonedDisabledControl>
        </openclaw-modal-actions>
      </section>
    </openclaw-modal-dialog>
  );
}
