import type { JSX } from "@solidjs/web";
import { Errored, Loading, Show, createMemo, createSignal, isPending, onSettled } from "solid-js";
import { isKnownCoreToolId } from "../../../../src/agents/tool-catalog.js";
import { createToolPolicyMatcher } from "../../../../src/agents/tool-policy-match.js";
import { normalizeToolPolicyName } from "../../../../src/agents/tool-policy-shared.js";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { analyzeConfigSchema } from "../../components/config-form.analyze.ts";
import { flattenConfigLeafFields } from "../../components/config-form.leaf-fields.ts";
import { resolveConfigObjectFields } from "../../components/config-form.node.collection.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsSection,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { Switch } from "../../components/solid/switch.tsx";
import type { JsonSchema } from "../../lib/config-form-utils.ts";
import { configSecretFields } from "../../lib/config/config-secret-fields.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import type { PluginDiscoveryDetailResult, PluginsInspectResult } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { renderPluginReadme } from "./catalog-detail.tsx";
import {
  renderPluginDetailBreadcrumb,
  renderPluginDetailShell as PluginDetailShell,
} from "./detail-shell.tsx";
import "./custom-elements.ts";
import type { InstalledPluginDetailTab } from "./detail-tabs.ts";
import { PluginInstallAction, type PluginInstallActionProps } from "./install-action.tsx";
import type { PluginInstallProgress } from "./install-progress.ts";
import type { PluginMcpPreview } from "./mcp-preview.tsx";
import {
  renderPluginCapabilitySection,
  renderPluginContentCapabilities,
  renderPluginMetadata,
  renderPluginPublisher,
  renderPluginAskAction,
} from "./overview.tsx";
import {
  pluginRowKey,
  renderPluginRowMessage,
  type PluginRowMessage,
} from "./plugin-row-message.tsx";
import type { PluginDetailRead } from "./plugins-detail-reads.ts";
import {
  canRecoverInstalledClawHubRelease,
  installedClawHubFamily,
  presentedInstalledPlugin,
  type InspectedClawHubRelease,
  type PluginMutationAction,
} from "./plugins-page-model.ts";
import { PluginArtTile } from "./presentation.tsx";
import { PluginRecommendedPrompts } from "./recommended-prompts.tsx";
import {
  pluginSettingsNodeOptions,
  PluginSettingsEditor,
  type PluginSettingsEditorProps,
  type PluginSettingsField,
} from "./settings-editor.tsx";
import { PluginLifecycle } from "./settings-lifecycle.tsx";
import {
  pluginConfigSchema,
  pluginEntryValue,
  pluginHostControlsSchema,
  type PluginSettingsEditorModel,
} from "./settings-model.ts";
import { PluginRetryError } from "./settings-retry-error.tsx";
import type { PluginToolPreview } from "./tool-preview.tsx";
export type PluginSettingsTab = "installed" | "advanced";
type PreparedConfigKeys = "configSchema" | "configUnsupportedPaths" | "configSecretFields";
type SharedProps = Omit<
  PluginSettingsEditorModel,
  "pluginId" | PreparedConfigKeys | "backHref" | "onBack"
> & {
  rawConfigSchema: unknown;
  settingsContext: Parameters<typeof configSecretFields>[0];
  registerRemovalHeading?: (heading: HTMLHeadingElement) => () => void;
  registerInstallAction?: PluginInstallActionProps["registerInstallAction"];
  registerIcon?: (readId: () => string) => () => void;
  loading: boolean;
  error: string | null;
  busy: Readonly<Record<string, PluginMutationAction>>;
  presentedEnabled?: (pluginId: string) => boolean | undefined;
  messages: Readonly<Record<string, PluginRowMessage>>;
  iconUrls: Readonly<Record<string, string>>;
  iconLoading?: (pluginId: string) => boolean;
  canMutate: boolean;
  mutationBlockedReason: string | null;
  onIconError: (pluginId: string) => void;
  onSetEnabled: (pluginId: string, enabled: boolean, rowKey: string) => void;
  onUninstall: (pluginId: string, rowKey: string) => void;
  onConfigReload: () => void;
  onRefresh: () => void;
};
export type InventoryProps = SharedProps & {
  tab: PluginSettingsTab;
  query: string;
  onTabChange: (tab: PluginSettingsTab) => void;
  onQueryChange: (query: string) => void;
  pluginHref: (pluginId: string) => string;
  onOpenPlugin: (pluginId: string) => void;
};
export type DetailProps = SharedProps &
  Pick<PluginSettingsEditorModel, "pluginId" | "backHref" | "onBack"> & {
    resolveCredential?: PluginSettingsEditorProps["resolveCredential"];
    onAskPlugin?: () => void;
    onConnectProvider?: () => void;
    prompts?: readonly string[];
    onSelectPrompt?: (prompt: string) => void;
    promptBusy?: boolean;
    promptBlockedReason?: string | null;
    mcpLoginBusy?: boolean;
    canMcpLogin?: boolean;
    onMcpLogin?: (serverName: string) => void;
    canMcpLogout?: boolean;
    onMcpLogout?: (serverName: string) => void;
    installProgress?: PluginInstallProgress;
    onAskSetting?: (field: PluginSettingsField) => void;
    skillsSection?: JSX.Element;
    tools?: PluginToolPreview[];
    toolBlocks?: {
      entries: readonly string[] | null;
      saving: boolean;
      set: (name: string, blocked: boolean) => void;
    };
    onOpenTool?: (tool: PluginToolPreview) => void;
    onOpenMcpServer: (server: PluginMcpPreview) => void;
    settingsHref?: string;
    inspection: PluginsInspectResult | null;
    release?: InspectedClawHubRelease;
    inspectionRead: PluginDetailRead;
    catalog?: PluginDiscoveryDetailResult;
    catalogLoading?: boolean;
    catalogIconUrls?: Readonly<Record<string, string>>;
    catalogIconLoading?: (url: string) => boolean;
    backLabel: string;
    tab: InstalledPluginDetailTab;
    onRetryInspection: () => void;
    onTabChange: (tab: InstalledPluginDetailTab) => void;
  };
const CONNECTION_VERBS = { Account: ["connect", "signOut"], Credential: ["configure", "edit"] };
function PluginConnectionAction(props: {
  kind: "Account" | "Credential";
  ready: boolean;
  name: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const verb = () => CONNECTION_VERBS[props.kind][props.ready ? 1 : 0];
  return (
    <>
      {props.ready ? (
        <span class="plugin-connection-status" role="status">
          <Icon name="check" />
          {t(
            props.kind === "Account" ? "pluginsPage.auth.connected" : "pluginsPage.auth.configured",
          )}
        </span>
      ) : null}
      <button
        type="button"
        class="btn btn--sm oc-action oc-action-secondary"
        aria-label={t(`pluginsPage.auth.${verb()}${props.kind}`, { name: props.name })}
        disabled={props.disabled}
        onClick={() => props.onClick()}
      >
        {t(`pluginsPage.auth.${verb()}`)}
      </button>
    </>
  );
}
function permissionSettings(
  options: DetailProps,
  model: PluginSettingsEditorModel,
  hostControlsSchema: JsonSchema | null,
): PluginSettingsEditorProps["permissions"] {
  if (!options.inspection) {
    return {
      fields: [],
      known: false,
      loading: isPending(options.inspectionRead.value),
    };
  }
  const fields: PluginSettingsField[] =
    hostControlsSchema && options.configValue
      ? resolveConfigObjectFields({
          schema: hostControlsSchema,
          value: pluginEntryValue(options.configValue, options.pluginId),
          path: ["plugins", "entries", options.pluginId],
          ...pluginSettingsNodeOptions(model),
        }).fields.flatMap((field) => flattenConfigLeafFields(field, String(field.path.at(-1))))
      : [];
  for (const field of fields) {
    const key = field.path[4];
    if (
      field.path[3] !== "hooks" ||
      field.path.length !== 5 ||
      (key !== "allowPromptModification" && key !== "allowConversationAccess")
    ) {
      continue;
    }
    const labelKey =
      key === "allowPromptModification" ? "promptContextAccess" : "conversationAccess";
    field.label = t(`pluginsPage.${labelKey}`);
    field.help = t(`pluginsPage.${labelKey}Description`);
    field.effectiveValue =
      options.inspection.grants.hooks[
        key === "allowPromptModification" ? "allowPromptInjection" : key
      ].effective;
  }
  return {
    fields,
  };
}
function PluginInspectionStatus(props: DetailProps) {
  const source = createMemo(() => props.inspectionRead);
  const receipt = createMemo(() => source().receipt());
  const read = () => source().value();
  const placeholder = () =>
    !props.inspection && !props.catalog ? (
      <SettingsLoadingSkeleton rows={2} carapace={true} />
    ) : null;
  return (
    <Loading on={receipt()} fallback={placeholder()}>
      <Errored
        fallback={(error, reset) => (
          <PluginRetryError
            error={formatUiError(error())}
            onRetry={() => {
              props.onRetryInspection();
              reset();
            }}
          />
        )}
      >
        {read()}
      </Errored>
    </Loading>
  );
}

function PluginNotices(props: DetailProps & { separateInspection?: boolean }) {
  const plugin = createMemo(() =>
    props.result?.plugins.find((entry) => entry.id === props.pluginId),
  );
  return (
    <>
      {props.error ? <PluginRetryError error={props.error} onRetry={props.onRefresh} /> : null}
      {props.separateInspection ? null : <PluginInspectionStatus {...props} />}
      {plugin()?.error ? (
        <InlineAlert tone="danger">{formatUiExternalText(plugin()!.error!)}</InlineAlert>
      ) : null}
      {renderPluginRowMessage(props.messages[pluginRowKey(props.pluginId)])}
    </>
  );
}
export function renderPluginSettingsDetail(props: DetailProps): JSX.Element {
  const rawConfigSchema = createMemo(() => props.rawConfigSchema);
  const analysis = createMemo(() => analyzeConfigSchema(rawConfigSchema()), { lazy: true });
  const model = createMemo<PluginSettingsEditorModel>(() => ({
    ...props,
    configSchema: pluginConfigSchema(analysis().schema, props.pluginId),
    configUnsupportedPaths: analysis().unsupportedPaths,
    configSecretFields: configSecretFields(props.settingsContext),
  }));
  const plugin = createMemo(() =>
    props.result?.plugins.find((entry) => entry.id === props.pluginId),
  );
  const canConnectProvider = () =>
    plugin()?.enabled &&
    props.presentedEnabled?.(props.pluginId) !== false &&
    !props.busy[pluginRowKey(props.pluginId)] &&
    !props.installProgress;
  return (
    <>
      {!props.connected && !props.result ? (
        <SettingsPage carapace={true}>
          <SettingsSection carapace={true}>
            <SettingsUnavailable message={t("pluginsPage.connectToManage")} />
          </SettingsSection>
        </SettingsPage>
      ) : props.error && !props.result ? (
        <SettingsPage carapace={true}>
          <PluginRetryError error={props.error} onRetry={props.onRefresh} />
        </SettingsPage>
      ) : !props.result ? (
        <SettingsPage carapace={true}>
          <SettingsLoadingSkeleton rows={5} carapace={true} />
        </SettingsPage>
      ) : !plugin()?.installed ? (
        <SettingsPage carapace={true}>
          <a
            class="btn btn--sm oc-action oc-action-secondary plugins-settings-back"
            href={props.backHref}
            onClick={(event) => {
              event.preventDefault();
              props.onBack();
            }}
          >
            <Icon name="chevronLeft" /> {props.backLabel}
          </a>
          <SettingsEmpty message={t("pluginsPage.pluginNotFound")} carapace={true} />
        </SettingsPage>
      ) : props.tab === "configuration" ? (
        <SettingsPage wide={true} carapace={true}>
          <PluginNotices {...props} />
          {}
          <Show
            when={hasOperatorAdminAccess(
              props.settingsContext.gateway.snapshot.hello?.auth ?? null,
            )}
            fallback={
              <>
                {renderPluginDetailBreadcrumb({
                  name: t("pluginsPage.detailSettings"),
                  backHref: props.backHref,
                  backLabel: plugin()?.name ?? props.pluginId,
                  onBack: props.onBack,
                })}
                <SettingsSection carapace={true}>
                  <SettingsUnavailable message={t("configView.readRestricted")} />
                </SettingsSection>
              </>
            }
          >
            <PluginSettingsEditor
              model={model()}
              onConnectProvider={canConnectProvider() ? props.onConnectProvider : undefined}
              resolveCredential={props.resolveCredential}
              onAskSetting={props.onAskSetting}
              permissions={permissionSettings(
                props,
                model(),
                pluginHostControlsSchema(analysis().schema, props.pluginId),
              )}
            />
          </Show>
        </SettingsPage>
      ) : (
        <PluginOverview {...props} />
      )}
    </>
  );
}
function PluginOverview(props: DetailProps): JSX.Element {
  const inventoryPlugin = createMemo(() =>
    props.result!.plugins.find((entry) => entry.id === props.pluginId)!,
  );
  const plugin = createMemo(() => presentedInstalledPlugin(inventoryPlugin(), props.release));
  // Keep the initial content first: neither late examples nor a longer summary
  // should push existing controls down during release recovery.
  const recoveryLayout = () => {
    const owner = inventoryPlugin();
    if (owner.origin === "bundled" || owner.clawhubFamily === "code-plugin") {
      return false;
    }
    // A public listing alone does not identify the install source (e.g. npm).
    if (owner.clawhubFamily === "bundle-plugin" || owner.clawhubRelease) {
      return true;
    }
    const inspection = props.inspection;
    return Boolean(
      inspection &&
      canRecoverInstalledClawHubRelease(owner, inspection) &&
      installedClawHubFamily(owner, props.catalog ?? inspection.catalog, inspection) !==
        "code-plugin",
    );
  };
  // Only placement belongs to the mounted install. Release recovery may change
  // the version and prompt count in subsequent snapshots of that same install.
  const layout = createMemo(
    () => {
      const owner = inventoryPlugin();
      return {
        id: owner.id,
        installedAt: owner.installedAt,
        origin: owner.origin,
        packageName: owner.clawhubPackage,
        examples: owner.recommendedPrompts?.length ?? 0,
        earlySummary: Boolean(
          owner.description &&
          (owner.clawhubFamily === "bundle-plugin" ||
            owner.clawhubRelease ||
            !owner.version ||
            owner.recommendedPrompts?.length),
        ),
      };
    },
    {
      equals: (previous, next) =>
        previous.id === next.id &&
        previous.installedAt === next.installedAt &&
        previous.origin === next.origin &&
        previous.packageName === next.packageName,
    },
  );
  // Keep an already painted description ahead of newly discovered examples.
  const [summaryShown, setSummaryShown] = createSignal(false);
  onSettled(() => {
    const frame = requestAnimationFrame(() => setSummaryShown(true));
    return () => cancelAnimationFrame(frame);
  });
  // Only examples available at first inspection can precede local documentation.
  const firstInspection = createMemo(
    () => ({
      owner: layout(),
      inspected: Boolean(props.inspection),
      examples: Boolean(props.prompts?.length),
      afterSummary: layout().earlySummary && summaryShown(),
    }),
    { equals: (previous, next) => previous.owner === next.owner && previous.inspected },
  );
  const leadingExamples = () =>
    layout().examples || (firstInspection().examples && !firstInspection().afterSummary ? 1 : 0);
  const catalog = createMemo(() => props.catalog ?? props.inspection?.catalog);
  const components = createMemo(() => props.inspection?.components);
  const installedCatalogFallback = () =>
    installedClawHubFamily(plugin(), catalog(), props.inspection) === "bundle-plugin"
      ? undefined
      : catalog();
  const detailDescription = () =>
    props.inspection?.source?.kind === "clawhub" &&
    props.inspection.plugin.id === plugin().id &&
    props.inspection.plugin.version === plugin().version
      ? props.inspection.plugin.description
      : undefined;
  const summary = () =>
    detailDescription() ||
    plugin().description ||
    installedCatalogFallback()?.plugin.catalog.summary;
  const renderSummary = () => (
    <Show when={summary()}>{(text) => <p class="plugin-catalog-detail__summary">{text()}</p>}</Show>
  );
  const catalogIcon = () => {
    const url = installedCatalogFallback()?.plugin.catalog.imageUrl;
    return {
      src: url ? props.catalogIconUrls?.[url] : undefined,
      loading: Boolean(url && props.catalogIconLoading?.(url)),
    };
  };
  const authorIcon = () => {
    const url = installedCatalogFallback()?.detail.author?.imageUrl;
    return {
      src: url ? props.catalogIconUrls?.[url] : undefined,
      loading: Boolean(url && props.catalogIconLoading?.(url)),
    };
  };
  const skills = createMemo(() =>
    (components()?.skills ?? []).map((name) => ({
      name,
      description: catalog()?.detail.skills.find((skill) => skill.name === name)?.description,
    })),
  );
  const tools = createMemo<PluginToolPreview[]>(
    () =>
      props.tools ??
      (props.inspection?.declared.tools ?? catalog()?.detail.contracts?.tools ?? []).map((id) => ({
        id,
        label: id,
      })),
  );
  const toolsByLabel = createMemo(() => Map.groupBy(tools(), (tool) => tool.label));
  function toolRow(tool: PluginToolPreview) {
    const { label, description, parameters } = tool;
    const disambiguate = label !== tool.id && toolsByLabel().get(label)!.length > 1;
    const name = disambiguate ? `${label} (${tool.id})` : label;
    const openTool = props.onOpenTool;
    const onOpen =
      openTool && (description?.trim() || parameters?.length) ? () => openTool(tool) : undefined;
    const id = normalizeToolPolicyName(tool.id);
    if (
      !props.toolBlocks ||
      !/^[a-z0-9_-]+$/iu.test(tool.id) ||
      isKnownCoreToolId(id) ||
      props.result?.plugins.some((p) => p.id.toLowerCase() === id)
    ) {
      return { name, description, onOpen };
    }
    const matches = (entry: string) => normalizeToolPolicyName(entry) === id;
    const broaderBlock = createMemo(() => {
      const others = props.toolBlocks?.entries?.filter((entry) => !matches(entry)) ?? [];
      return (
        others.some((entry) =>
          ["group:plugins", props.pluginId.toLowerCase()].includes(normalizeToolPolicyName(entry)),
        ) || !createToolPolicyMatcher({ deny: others })(id)
      );
    });
    return {
      name,
      description,
      trailing: (
        <>
          {onOpen && (
            <button
              type="button"
              class="btn btn--sm oc-action oc-action-secondary"
              aria-label={t("pluginsPage.toolDetailsFor", { name })}
              onClick={onOpen}
            >
              {t("pluginsPage.toolDetails")}
            </button>
          )}
          {broaderBlock() ? (
            <span class="muted">{t("pluginsPage.toolBlockedByRule")}</span>
          ) : (
            <Switch
              ariaLabel={t("pluginsPage.allowTool", { name })}
              checked={Boolean(
                props.toolBlocks?.entries && !props.toolBlocks.entries.some(matches),
              )}
              pending={!props.toolBlocks?.entries && !props.configError}
              saving={props.toolBlocks?.saving}
              disabled={
                !props.toolBlocks?.entries || props.configBusy || Boolean(props.configError)
              }
              onChange={(allowed) => {
                props.toolBlocks?.set(id, !allowed);
                return false;
              }}
            />
          )}
        </>
      ),
    };
  }
  const renderExamples = () => (
    <PluginRecommendedPrompts
      compactName={recoveryLayout()}
      id={plugin().id}
      name={plugin().name}
      prompts={props.prompts}
      iconUrl={props.iconUrls[plugin().id] ?? catalogIcon().src}
      registerIcon={props.registerIcon}
      onIconError={() => props.onIconError(plugin().id)}
      busy={Boolean(props.busy[pluginRowKey(plugin().id)]) || props.promptBusy}
      disabled={Boolean(props.promptBlockedReason)}
      disabledReason={props.promptBlockedReason}
      onSelect={props.onSelectPrompt}
    />
  );
  const signInServer = createMemo(() =>
    props.canMcpLogin && props.onMcpLogin
      ? props.inspection?.mcpAuth?.find((entry) => entry.state !== "authorized")?.serverName
      : undefined,
  );
  return (
    <SettingsPage wide={true} carapace={true}>
      <PluginDetailShell
        registerHeading={props.registerRemovalHeading}
        id={"plugin-installed-detail"}
        recoveryLayout={recoveryLayout()}
        summary={recoveryLayout() ? undefined : summary()}
        name={plugin().name}
        backHref={props.backHref}
        backLabel={props.backLabel}
        onBack={props.onBack}
        icon={
          <PluginArtTile
            neutralFallback
            registerIcon={props.registerIcon}
            slug={plugin().id}
            name={plugin().name}
            iconUrl={props.iconUrls[plugin().id] ?? catalogIcon().src}
            onIconError={() => props.onIconError(plugin().id)}
            authorIconUrl={authorIcon().src}
            loading={
              props.iconLoading?.(plugin().id) ||
              props.catalogLoading ||
              catalogIcon().loading ||
              authorIcon().loading
            }
          />
        }
        identity={renderPluginPublisher(catalog(), props.inspection?.overview?.publisherName)}
        recommendations={
          recoveryLayout() ? (
            <>
              <Show when={leadingExamples()}>
                {/* Size from inventory, never from a later replacement list. */}
                <div
                  style={{
                    "block-size": `${2 + 6 * Math.min(3, leadingExamples())}rem`,
                    "overflow-y": "auto",
                  }}
                >
                  {renderExamples()}
                </div>
              </Show>
              <Show when={layout().earlySummary}>
                <div style={{ "block-size": "4.5rem", "overflow-y": "auto" }}>
                  {renderSummary()}
                </div>
              </Show>
            </>
          ) : (
            renderExamples()
          )
        }
        afterPanel={
          <Show when={recoveryLayout()}>
            <Show when={!leadingExamples() && firstInspection().examples}>
              <div style={{ "block-size": "8rem", "overflow-y": "auto" }}>{renderExamples()}</div>
            </Show>
            <Show when={!layout().earlySummary}>
              <div style={{ "block-size": "4.5rem", "overflow-y": "auto" }}>{renderSummary()}</div>
            </Show>
            <PluginInspectionStatus {...props} />
          </Show>
        }
        deferredRecommendations={
          <Show when={recoveryLayout() && !layout().examples && !firstInspection().examples}>
            {renderExamples()}
          </Show>
        }
        titleAction={
          <Show
            when={Boolean(props.installProgress)}
            fallback={
              <PluginLifecycle
                {...props}
                signInServer={signInServer()}
                settingsHref={props.settingsHref ?? "#configuration"}
                onSettings={() => props.onTabChange("configuration")}
                plugin={plugin()}
              />
            }
          >
            {renderPluginAskAction(props.onAskPlugin, false)}
            <PluginInstallAction
              registerInstallAction={props.registerInstallAction}
              buttonClass="btn oc-action plugin-catalog-detail__install"
              primary={true}
              progress={props.installProgress}
            />
          </Show>
        }
        sidebar={
          (catalog() || plugin().version || props.inspection?.overview || props.catalogLoading) &&
          (!recoveryLayout() ||
            props.inspection ||
            catalog() ||
            (props.inspectionRead.receipt() && !isPending(props.inspectionRead.value)))
            ? renderPluginMetadata(
                catalog(),
                plugin().version,
                props.inspection?.overview,
                props.catalogLoading,
              )
            : undefined
        }
        notices={<PluginNotices {...props} separateInspection={recoveryLayout()} />}
        panel={
          <>
            {renderPluginCapabilitySection(
              t("pluginsPage.auth.accounts"),
              (props.inspection?.mcpAuth ?? []).map((server) => ({
                name: server.serverName,
                trailing: (
                  <PluginConnectionAction
                    kind="Account"
                    name={server.serverName}
                    ready={server.state === "authorized"}
                    disabled={
                      props.mcpLoginBusy ||
                      (server.state === "authorized"
                        ? !props.canMcpLogout || !props.onMcpLogout
                        : !props.canMcpLogin || !props.onMcpLogin)
                    }
                    onClick={() =>
                      server.state === "authorized"
                        ? props.onMcpLogout?.(server.serverName)
                        : props.onMcpLogin?.(server.serverName)
                    }
                  />
                ),
              })),
              () => (
                <Icon name="circleUser" />
              ),
            )}
            {renderPluginCapabilitySection(
              t("pluginsPage.auth.credentials"),
              (props.inspection?.credentials ?? []).map((credential) => ({
                name: credential.envVars.join(" / ") || credential.label,
                trailing: (
                  <PluginConnectionAction
                    kind="Credential"
                    name={credential.label}
                    ready={credential.status === "configured"}
                    onClick={() => props.onTabChange("configuration")}
                  />
                ),
              })),
              () => (
                <Icon name="key" />
              ),
            )}
            {props.toolBlocks && props.configError ? (
              <PluginRetryError
                error={props.configError}
                onRetry={
                  props.toolBlocks.entries ? props.onConfigWriteRetry : props.onConfigReadRetry
                }
              />
            ) : null}
            {renderPluginContentCapabilities({
              contracts: props.inspection?.overview?.capabilities?.contracts,
              uiCapabilities: props.inspection?.overview?.capabilities?.ui,
              skillsSection: props.skillsSection,
              skills: skills(),
              tools: tools().map(toolRow),
              toolsDescription: props.toolBlocks ? t("pluginsPage.toolBlockHint") : undefined,
              mcpServers: components()?.mcpServers ?? catalog()?.detail.mcpServers ?? [],
              mcpServerDetails: catalog()?.detail.mcpServerDetails,
              plugin:
                (props.inspection?.declared.mcpServers.length ?? 0) > 1 ||
                components()?.unavailable.mcpServers.length
                  ? undefined
                  : {
                      name: plugin().name,
                      description:
                        plugin().description?.trim() ||
                        installedCatalogFallback()?.plugin.catalog.summary,
                      iconUrl: props.iconUrls[plugin().id] ?? catalogIcon().src,
                    },
              onOpenMcpServer: props.onOpenMcpServer,
            })}
          </>
        }
        readme={
          props.inspection?.overview?.readme || catalog()?.detail.readme
            ? renderPluginReadme(props.inspection?.overview?.readme ?? catalog()?.detail.readme)
            : undefined
        }
      />
    </SettingsPage>
  );
}
