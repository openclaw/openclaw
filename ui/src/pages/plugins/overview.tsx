import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import {
  PLUGIN_UI_CAPABILITIES,
  type PluginUiCapability,
} from "../../../../packages/gateway-protocol/src/plugin-ui-capabilities.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { MiddleTruncated, splitTail } from "../../components/solid/middle-truncated.tsx";
import { SettingsSection } from "../../components/solid/settings-ui.tsx";
import "../../components/tooltip.ts";
import { askBrandLabel } from "../../components/theme-brand-label.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatDateMs } from "../../lib/format.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryDetailResult,
  PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { PLUGIN_CAPABILITY_FAMILIES, PluginCapabilityIcon } from "./capability-families.tsx";
import { formatCompactCount } from "./catalog-results.tsx";
import { ExtensionIcon } from "./extension-icons.tsx";
import type { PluginMcpPreview } from "./mcp-preview.tsx";
import { renderPluginAuthor, renderPluginOfficialBadge } from "./plugin-card.tsx";
import { renderPluginRowMessage } from "./plugin-row-message.tsx";
import { PluginPreviewIcon } from "./preview-identity.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

function securityTone(status: string): "pass" | "warning" | "danger" | "unknown" {
  if (/^(?:clean|pass|safe|benign|cleared)$/iu.test(status)) {
    return "pass";
  }
  if (/^(?:suspicious|warning|review)$/iu.test(status)) {
    return "warning";
  }
  if (/^(?:blocked|danger|fail|malicious)$/iu.test(status)) {
    return "danger";
  }
  return "unknown";
}

function renderPluginSecurityAudit(status: string, auditUrl: string | null | undefined) {
  const { tone, bars, verdict } = securityVerdict(status);
  return (
    <section
      class={["plugin-catalog-detail__security", `plugin-catalog-detail__security--${tone}`]}
    >
      <div class="plugin-catalog-detail__security-heading">
        <h2 class="settings-section__heading oc-settings-section-title">
          {t("pluginsPage.detailSecurity")}
        </h2>
        {}
        <openclaw-tooltip
          prop:content={t("pluginsPage.detailSecurityInfo")}
          prop:describe={false}
          open-on-click
        >
          <button
            type="button"
            class="oc-icon-button oc-icon-button--28"
            aria-label={t("pluginsPage.detailSecurityInfo")}
          >
            <Icon name="info" />
          </button>
        </openclaw-tooltip>
      </div>
      <a
        class="plugin-catalog-detail__security-score"
        href={auditUrl ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${t("pluginsPage.detailSecurity")}: ${verdict}`}
        title={t("pluginsPage.detailSecurityAudit")}
      >
        <strong>{verdict}</strong>
        <For each={[0, 1, 2]}>
          {(index) => <span class={{ "is-filled": index < bars }} aria-hidden="true" />}
        </For>
      </a>
    </section>
  );
}

export function renderPluginCompatibilityNotices(
  notices: PluginCatalogItem["compatibilityNotices"],
  showApis = false,
): JSX.Element {
  return (
    <For each={notices}>
      {(notice) =>
        renderPluginRowMessage({
          kind: "info",
          get text() {
            return notice.removalDate
              ? t("pluginsPage.compatibilityDeprecatedDated", {
                  date: formatDateMs(Date.parse(`${notice.removalDate}T00:00:00Z`), {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                    timeZone: "UTC",
                  }),
                })
              : t("pluginsPage.compatibilityDeprecatedUndated");
          },
          link: notice.migrationGuideUrl
            ? {
                href: notice.migrationGuideUrl,
                get text() {
                  return t("pluginsPage.compatibilityDetails");
                },
              }
            : undefined,
          details:
            showApis && notice.apis.length ? (
              <dl class="plugin-compatibility-apis" aria-label={t("pluginsPage.compatibilityApis")}>
                <For each={notice.apis}>
                  {(api) => (
                    <div>
                      <dt>
                        <code>{api.displayName}</code>
                      </dt>
                      <dd>{api.replacement}</dd>
                    </div>
                  )}
                </For>
              </dl>
            ) : undefined,
        })
      }
    </For>
  );
}

function pluginWebUrl(value: string | undefined): URL | null {
  const url = value ? URL.parse(value) : null;
  return url && /^https?:$/u.test(url.protocol) && !url.username && !url.password ? url : null;
}

function pluginRepository(
  value: string | undefined,
): { href: string; name: string; github: boolean } | null {
  if (!value) {
    return null;
  }
  const source = /^[\w.-]+\/[\w.-]+$/u.test(value)
    ? `https://github.com/${value}`
    : value.replace(/^git\+/u, "");
  const url = pluginWebUrl(source);
  if (!url) {
    return null;
  }
  const github = url.hostname === "github.com";
  const [owner, repository] = url.pathname.split("/").filter(Boolean);
  if (github && owner && repository) {
    const name = `${owner}/${repository.replace(/\.git$/u, "")}`;
    return { href: `https://github.com/${name}`, name, github };
  }
  return { href: url.href, name: url.hostname + url.pathname.replace(/\/$/u, ""), github };
}

export function renderPublisherIdentity(options: {
  name?: string;
  handle?: string;
  official?: boolean;
  catalogOfficial?: boolean;
}): JSX.Element | undefined {
  const { name, handle, official, catalogOfficial } = options;
  if (!name && !handle && !catalogOfficial) {
    return undefined;
  }
  return (
    <div class="plugin-catalog-detail__publisher">
      {catalogOfficial ? renderPluginOfficialBadge() : undefined}
      {name || handle ? (
        <span class="plugin-catalog-detail__publisher-name">
          {name ? <strong>{name}</strong> : renderPluginAuthor(handle)}
          {official ? renderPluginOfficialBadge() : undefined}
        </span>
      ) : undefined}
      {name ? renderPluginAuthor(handle) : undefined}
    </div>
  );
}

export function renderPluginPublisher(
  result: PluginDiscoveryDetailResult | undefined,
  localName?: string,
): JSX.Element | undefined {
  const author = result?.detail.author;
  return renderPublisherIdentity({
    name: author?.displayName ?? localName,
    handle: author?.handle ?? result?.plugin.catalog.author,
    official: author?.official === true,
  });
}

function securityVerdict(status: string) {
  const tone = securityTone(status);
  return {
    tone,
    bars: { pass: 3, warning: 2, danger: 1, unknown: 0 }[tone],
    verdict:
      tone === "pass"
        ? t("pluginsPage.auditClean")
        : tone === "warning"
          ? t("pluginsPage.auditReview")
          : status,
  };
}

function renderPackageRail(
  options: Parameters<typeof renderPackageMetadata>[0],
  date: (value: number | undefined) => string | undefined,
  links: JSX.Element,
): JSX.Element {
  const placeholder = () => (
    <span class="plugin-metadata__placeholder skeleton" aria-hidden="true" />
  );
  const values: Array<[string, string | undefined]> = [
    [
      t(options.installed ? "pluginsPage.detailInstalledVersion" : "pluginsPage.version"),
      options.version,
    ],
    [t("pluginsPage.detailUpdated"), date(options.updatedAt)],
    [t("pluginsPage.detailPublished"), date(options.createdAt)],
    [
      t("pluginsPage.catalogDownloadsColumn"),
      options.downloads === undefined ? undefined : formatCompactCount(options.downloads),
    ],
  ];
  const security = () => {
    const value = options.security;
    return value ? { ...securityVerdict(value.verdict ?? "unknown"), url: value.auditUrl } : null;
  };
  const categories = options.categories ?? [];
  return (
    <>
      {options.loading ? (
        <section
          class="plugin-metadata__loading"
          role="status"
          aria-label={t("pluginsPage.detailLoading")}
        >
          {placeholder()}
        </section>
      ) : undefined}
      <dl class="plugin-metadata__facts plugin-metadata__facts--rail">
        {security() ? (
          <div
            class={[
              "plugin-catalog-detail__security",
              `plugin-catalog-detail__security--${security()!.tone}`,
            ]}
          >
            <dt>
              {t("pluginsPage.detailSecurity")}
              <openclaw-tooltip
                prop:content={t("pluginsPage.detailSecurityInfo")}
                prop:describe={false}
                open-on-click
              >
                <button
                  type="button"
                  class="oc-icon-button oc-icon-button--28"
                  aria-label={t("pluginsPage.detailSecurityInfo")}
                >
                  <Icon name="info" />
                </button>
              </openclaw-tooltip>
            </dt>
            <dd>
              <span class="plugin-catalog-detail__security-score">
                <span class="plugin-catalog-detail__security-verdict">{security()!.verdict}</span>
                <span class="plugin-catalog-detail__security-bars" aria-hidden="true">
                  <For each={[0, 1, 2]}>
                    {(index) => <span class={{ "is-filled": index < security()!.bars }} />}
                  </For>
                </span>
              </span>
              {security()!.url ? (
                <a
                  class="plugin-metadata__audit-link"
                  href={security()!.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t("pluginsPage.detailSecurityAudit")}
                  title={t("pluginsPage.detailSecurityAudit")}
                >
                  <span>{t("pluginsPage.detailSecurityAuditLink")}</span>
                  <Icon name="arrowUpRight" />
                </a>
              ) : undefined}
            </dd>
          </div>
        ) : undefined}
        <For each={values.filter(([, value]) => options.loading || value !== undefined)}>
          {([label, value]) => (
            <div>
              <dt>{label}</dt>
              <dd>{value ?? placeholder()}</dd>
            </div>
          )}
        </For>
        {categories.length ? (
          <div class="plugin-metadata__section">
            <dt>{t("pluginsPage.detailCategories")}</dt>
            <dd class="plugin-metadata__categories">
              <For each={categories}>{(category) => <span class="chip">{category}</span>}</For>
            </dd>
          </div>
        ) : undefined}
        {links}
      </dl>
    </>
  );
}

export function renderPackageMetadata(options: {
  loading?: boolean;
  security?: { verdict?: string; auditUrl?: string };
  version?: string;
  installed?: boolean;
  updatedAt?: number;
  createdAt?: number;
  downloads?: number;
  categories?: readonly string[];
  rail?: { links: JSX.Element };
}): JSX.Element {
  const date = (value: number | undefined) =>
    value === undefined ? undefined : formatDateMs(value, { dateStyle: "medium" });
  if (options.rail) {
    return renderPackageRail(options, date, options.rail.links);
  }
  const values: Array<[string, string | undefined]> = [
    [
      t(options.installed ? "pluginsPage.detailInstalledVersion" : "pluginsPage.version"),
      options.version,
    ],
    [t("pluginsPage.detailUpdated"), date(options.updatedAt)],
    [t("pluginsPage.detailPublished"), date(options.createdAt)],
    [
      t("pluginsPage.catalogDownloadsColumn"),
      options.downloads === undefined ? undefined : formatCompactCount(options.downloads),
    ],
  ];
  const categories = options.categories ?? [];
  const placeholder = () => (
    <span class="plugin-metadata__placeholder skeleton" aria-hidden="true" />
  );
  return (
    <>
      {options.loading ? (
        <section
          class="plugin-metadata__loading"
          role="status"
          aria-label={t("pluginsPage.detailLoading")}
        >
          <span class="plugin-metadata__placeholder skeleton" aria-hidden="true" />
          {placeholder()}
        </section>
      ) : undefined}
      {options.security
        ? renderPluginSecurityAudit(
            options.security.verdict ?? "unknown",
            options.security.auditUrl,
          )
        : undefined}
      {options.loading || values.some(([, value]) => value !== undefined) ? (
        <dl class="plugin-metadata__facts">
          <For each={values.filter(([, value]) => options.loading || value !== undefined)}>
            {([label, value]) => (
              <div>
                <dt>{label}</dt>
                <dd>{value ?? placeholder()}</dd>
              </div>
            )}
          </For>
        </dl>
      ) : undefined}
      {categories.length ? (
        <section class="plugin-metadata__section">
          <h2 class="settings-section__heading oc-settings-section-title">
            {t("pluginsPage.detailCategories")}
          </h2>
          <div class="plugin-metadata__categories">
            <For each={categories}>{(category) => <span class="chip">{category}</span>}</For>
          </div>
        </section>
      ) : undefined}
    </>
  );
}

export function renderPluginMetadata(
  result: PluginDiscoveryDetailResult | undefined,
  installedVersion?: string,
  local?: PluginsInspectResult["overview"],
  loading = false,
): JSX.Element {
  const detail = result?.detail;
  const catalog = result?.plugin.catalog;
  const repository = pluginRepository(
    local?.repositoryUrl ?? detail?.repositoryUrl ?? detail?.verification?.sourceRepo,
  );
  const documentation = pluginWebUrl(local?.documentationUrl ?? detail?.documentationUrl);
  const documentationText = documentation
    ? `${documentation.hostname}${documentation.pathname.replace(/\/$/u, "")}`
    : "";
  return renderPackageMetadata({
    loading,
    security: detail?.security,
    version: installedVersion ?? catalog?.latestVersion,
    installed: Boolean(installedVersion),
    updatedAt: detail?.updatedAt,
    createdAt: detail?.createdAt,
    downloads: catalog?.downloads,
    categories: catalog?.categories,
    rail: {
      links: (
        <>
          {repository ? (
            <div>
              <dt>{t("pluginsPage.detailRepository")}</dt>
              <dd class="plugin-metadata__link-value">
                <a
                  class="plugin-metadata__link plugin-metadata__repository"
                  href={repository.href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {repository.github ? <Icon name="github" /> : undefined}
                  <MiddleTruncated {...splitTail(repository.name)} />
                  <Icon name="arrowUpRight" />
                </a>
              </dd>
            </div>
          ) : undefined}
          {documentation ? (
            <div>
              <dt>{t("pluginsPage.detailDocumentation")}</dt>
              <dd class="plugin-metadata__link-value">
                <a
                  class="plugin-metadata__link"
                  href={documentation.href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <MiddleTruncated {...splitTail(documentationText)} />
                  <Icon name="arrowUpRight" />
                </a>
              </dd>
            </div>
          ) : undefined}
        </>
      ),
    },
  });
}

type PluginCapabilityRow = {
  icon?: () => JSX.Element;
  name: JSX.Element;
  description?: string;
  onOpen?: () => void;
  trailing?: JSX.Element;
  details?: JSX.Element;
};

function PluginCapabilityRowText(props: { value: PluginCapabilityRow }) {
  return (
    <div class="settings-row__text oc-settings-row-content">
      <span class="settings-row__title oc-settings-row-title">{props.value.name}</span>
      {props.value.description ? (
        <span class="settings-row__desc oc-settings-row-description">
          {props.value.description}
        </span>
      ) : undefined}
    </div>
  );
}

function PluginCapabilityRowControl(props: { value: PluginCapabilityRow; chevron: boolean }) {
  return (
    <Show when={props.chevron || props.value.trailing}>
      <div class="settings-row__control oc-settings-row-control">
        {props.value.trailing}
        {props.chevron ? (
          <span class="settings-row__chevron" aria-hidden="true">
            <Icon name="chevronRight" />
          </span>
        ) : undefined}
      </div>
    </Show>
  );
}

export function renderPluginCapabilitySection(
  title: string,
  values: PluginCapabilityRow[],
  icon?: () => JSX.Element,
  description?: string,
): JSX.Element {
  return values.length ? (
    <div class="plugin-capabilities">
      <SettingsSection title={title} description={description} carapace>
        <For each={values}>
          {(value) => {
            const content = (chevron: boolean) => (
              <>
                <span class="plugin-capability__icon" aria-hidden="true">
                  {value.icon?.() ?? icon?.()}
                </span>
                <PluginCapabilityRowText value={value} />
                <PluginCapabilityRowControl value={value} chevron={chevron} />
              </>
            );
            return value.details ? (
              <details class="plugin-capability__disclosure">
                <summary class="settings-row settings-row--nav oc-settings-row" data-settings-info>
                  {content(true)}
                </summary>
                <div class="plugin-capability__details">{value.details}</div>
              </details>
            ) : value.onOpen ? (
              <button
                type="button"
                class="settings-row settings-row--nav oc-settings-row"
                data-settings-info
                onClick={value.onOpen}
              >
                {content(true)}
              </button>
            ) : (
              <div class="settings-row oc-settings-row" data-settings-info>
                {content(false)}
              </div>
            );
          }}
        </For>
      </SettingsSection>
    </div>
  ) : undefined;
}

function renderPluginMcpServers(
  names: readonly string[],
  details: PluginDiscoveryDetailResult["detail"]["mcpServerDetails"],
  plugin: PluginMcpPreview["app"],
  onOpen: (server: PluginMcpPreview) => void,
): JSX.Element {
  const app = names.length === 1 ? plugin : undefined;
  return renderPluginCapabilitySection(
    t("pluginsPage.detailApps"),
    names.map((name) => ({
      name: app?.name.trim() || name,
      description: app?.description?.trim(),
      onOpen: () => onOpen({ ...details?.find((entry) => entry.name === name), name, app }),
    })),
    () => <PluginPreviewIcon icon="server" iconUrl={app?.iconUrl} />,
  );
}

function renderPluginDeclaredCapabilities(
  contracts: Readonly<Record<string, readonly string[]>> | undefined,
): JSX.Element {
  return renderPluginCapabilitySection(
    t("pluginsPage.detailCapabilities"),
    PLUGIN_CAPABILITY_FAMILIES.filter(({ family }) => contracts?.[family]?.length).map(
      ({ family, path }) => ({
        icon: () => <PluginCapabilityIcon path={path} />,
        name: t(`pluginsPage.capabilityFamilies.${family}.name`),
        description: t(`pluginsPage.capabilityFamilies.${family}.description`),
      }),
    ),
  );
}

export function renderPluginContentCapabilities(params: {
  contracts: Readonly<Record<string, readonly string[]>> | undefined;
  uiCapabilities?: readonly PluginUiCapability[];
  skillsSection?: JSX.Element;
  skills: Array<{ name: string; description?: string }>;
  tools: PluginCapabilityRow[];
  toolsDescription?: string;
  mcpServers: readonly string[];
  mcpServerDetails?: PluginDiscoveryDetailResult["detail"]["mcpServerDetails"];
  plugin?: PluginMcpPreview["app"];
  onOpenMcpServer: (server: PluginMcpPreview) => void;
}): JSX.Element {
  return (
    <>
      {renderPluginDeclaredCapabilities(params.contracts)}
      {renderPluginCapabilitySection(
        t("pluginsPage.detailExtensions"),
        PLUGIN_UI_CAPABILITIES.filter((capability) =>
          params.uiCapabilities?.includes(capability),
        ).map((capability) => ({
          icon: () => <ExtensionIcon capability={capability} />,
          name: t(`pluginsPage.uiCapabilities.${capability}.name`),
          description: t(`pluginsPage.uiCapabilities.${capability}.description`),
        })),
      )}
      {params.skillsSection ??
        renderPluginCapabilitySection(t("pluginsPage.detailTabs.skills"), params.skills, () => (
          <Icon name="bookOpenText" />
        ))}
      {renderPluginCapabilitySection(
        t("pluginsPage.detailTools"),
        params.tools,
        () => (
          <Icon name="wrench" />
        ),
        params.toolsDescription,
      )}
      {renderPluginMcpServers(
        params.mcpServers,
        params.mcpServerDetails,
        params.plugin,
        params.onOpenMcpServer,
      )}
    </>
  );
}

export function renderPluginAskAction(onAsk?: () => void, primary = true) {
  return onAsk ? (
    <button
      type="button"
      class={["btn oc-action", { primary, "oc-action-secondary": !primary }]}
      onClick={onAsk}
    >
      {askBrandLabel(t)}
    </button>
  ) : undefined;
}
