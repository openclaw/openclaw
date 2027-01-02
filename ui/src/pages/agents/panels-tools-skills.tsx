import { Errored, For, Loading, Show, createMemo, createSignal, onSettled } from "solid-js";
import { ALL_SSH_MACHINES } from "../../../../src/shared/ssh-nodes.ts";
import type { ToolsCatalogResult } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsSection,
  SettingsRow,
  SettingsSegmented,
  SettingsToggleRow,
  SettingsLoadingSkeleton,
} from "../../components/solid/settings-ui.tsx";
import { Switch } from "../../components/solid/switch.tsx";
import { GitHubIdentity } from "../../features/github-connections/github-identity-view.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { resolveAgentConfig } from "../../lib/agents/display.ts";
import {
  resolveToolProfileOptions,
  resolveToolSections,
  type AgentToolEntry,
} from "../../lib/agents/tool-catalog.ts";
import { agentToolSettingsPolicy } from "../../lib/agents/tool-settings-policy.ts";
import { resolveAgentConfigEntryTarget } from "../../lib/config/config-state-model.ts";
import { i18nRevision, t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { createSettingsTargetId } from "../../lib/reactive/settings-target-arrival.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import type { AgentsPageView } from "./agents-page-state.ts";
import { AgentPanelAction, renderAgentPanelFacts, type AgentConfigState } from "./panel-ui.tsx";
import {
  buildToolPresentation,
  renderToolMetaBadges,
  resolvePreviewTools,
  toToolAnchorId,
  ToolListed,
  ToolPreview,
  ToolRuntime,
  type EffectivePreview,
} from "./tools-preview.tsx";

registerSettingsEnglish();

export function AgentTools(
  params: AgentConfigState &
    AgentsPageView["tools"] &
    Pick<AgentsPageView, "readData"> & {
      agentId: string;
      configForm: Record<string, unknown> | null;
      canReadConfig: boolean;
    },
) {
  const targetId = createSettingsTargetId();
  const linkedTool = createMemo(() => {
    const target = targetId();
    return target?.startsWith("agent.tools.access.")
      ? target.slice("agent.tools.access.".length)
      : undefined;
  });
  const [toolGroups, setToolGroups] = createSignal<
    { readonly tools: AgentToolEntry[]; reveal: (anchorId: string) => void }[]
  >([]);
  const groupForAnchor = (anchorId: string) =>
    toolGroups().find((entry) => entry.tools.some((tool) => toToolAnchorId(tool.id) === anchorId));
  createPendingFocus(
    () => {
      const id = params.targetAnchorId;
      return { id, group: id ? groupForAnchor(id) : undefined };
    },
    {
      requested: (next, prev) => next.id !== prev?.id || next.group !== prev?.group,
      focus: ({ id, group }) => group?.reveal(id),
    },
  );
  const config = createMemo(() => resolveAgentConfig(params.configForm, params.agentId));
  const agentTools = () => config().entry?.tools ?? {};
  const globalTools = () => config().globalTools ?? {};
  const profile = () => agentTools().profile ?? globalTools().profile ?? "full";
  const profileSource = () =>
    agentTools().profile
      ? t("agentTools.profileSourceAgent")
      : globalTools().profile
        ? t("agentTools.profileSourceGlobal")
        : t("agentTools.profileSourceDefault");
  const hasAgentAllow = () => {
    const tools = agentTools();
    return Array.isArray(tools.allow) && tools.allow.length > 0;
  };
  const hasGlobalAllow = () => {
    const tools = globalTools();
    return Array.isArray(tools.allow) && tools.allow.length > 0;
  };
  const hasConfig = () => params.canReadConfig && params.configForm !== null;
  const canWrite = () => hasConfig() && params.canUpdateConfig && !params.rawDraftPending;
  const canEdit = () => canWrite() && !hasAgentAllow();
  const editable = () => canEdit() && !params.configLoading && !params.configSaving;
  const catalogPolicy = (catalog: ToolsCatalogResult | null) =>
    agentToolSettingsPolicy(globalTools(), agentTools(), catalog);
  const effectivePreviewTools = createMemo(() => resolvePreviewTools(params.effectiveTools.result));
  const preview = createMemo((): EffectivePreview => {
    if (!params.runtimeSessionMatchesSelectedAgent) {
      return { status: "otherAgent", empty: "switchAgent", result: null };
    }
    const { result, pending, failed } = params.effectiveTools;
    if (failed) {
      return { status: "previewUnavailable", empty: "previewError", result: null };
    }
    if (pending) {
      return {
        result,
        facts: effectivePreviewTools(),
        status: "previewLoading",
        empty: "loadingPreview",
      };
    }
    return {
      result,
      facts: effectivePreviewTools(),
      status: result ? null : "previewNotLoaded",
      empty: result ? null : "previewNotLoaded",
    };
  });

  function updateTools(
    policy: ReturnType<typeof agentToolSettingsPolicy>,
    ids: string[],
    enabled: boolean,
  ) {
    const { alsoAllow, deny } = policy.change(ids, enabled);
    params.onOverridesChange(params.agentId, alsoAllow, deny);
  }

  function MachineAccess() {
    const saved = () => config().ssh;
    const own = () => agentTools().exec?.allowMachines;
    const allowed = () => own() ?? globalTools().exec?.allowMachines ?? [];
    const allowsAll = () => allowed().includes(ALL_SSH_MACHINES);
    const names = createMemo(() =>
      [...new Set([...Object.keys(saved() ?? {}), ...allowed()])].toSorted(),
    );
    const disabled = () => !canWrite() || params.configLoading || params.configSaving;
    const hint = () => {
      const inherited = own() === undefined;
      if (allowsAll()) {
        return t(inherited ? "agentTools.sshDefaultAll" : "agentTools.sshAllHint");
      }
      if (allowed().some((name) => Object.hasOwn(saved() ?? {}, name))) {
        return t(inherited ? "agentTools.sshDefaultSelected" : "agentTools.sshSelectedHint");
      }
      return t(inherited ? "agentTools.sshDefaultNone" : "agentTools.sshNone");
    };
    return (
      <SettingsSection title={t("agentTools.sshMachines")}>
        <SettingsRow
          setting="agent.tools.ssh"
          title={t("agentTools.sshAccess")}
          description={hint()}
          stackedOnNarrow
          control={
            <SettingsSegmented
              mode="buttons"
              ariaLabel={t("agentTools.sshAccess")}
              value={own() === undefined ? "default" : allowsAll() ? "all" : "selected"}
              options={[
                { value: "default", label: t("agentTools.sshDefault") },
                { value: "all", label: t("agentTools.sshAll") },
                { value: "selected", label: t("agentTools.sshSelected") },
              ]}
              disabled={disabled()}
              onChange={(mode) =>
                params.onMachinesChange(
                  params.agentId,
                  mode === "default" ? undefined : mode === "all" ? [ALL_SSH_MACHINES] : [],
                )
              }
            />
          }
        />
        <Show when={!allowsAll()}>
          <For each={names()}>
            {(name) => (
              <SettingsToggleRow
                setting={`agent.tools.ssh.${encodeURIComponent(name)}`}
                title={<bdi translate="no">{name}</bdi>}
                description={
                  Object.hasOwn(saved() ?? {}, name) ? undefined : t("agentTools.sshRemoved")
                }
                checked={allowed().includes(name)}
                disabled={disabled()}
                onChange={(enabled) =>
                  params.onMachinesChange(
                    params.agentId,
                    enabled ? [...allowed(), name] : allowed().filter((entry) => entry !== name),
                  )
                }
              />
            )}
          </For>
        </Show>
      </SettingsSection>
    );
  }

  function Configuration(props: {
    catalog: ToolsCatalogResult | null;
    pending?: boolean;
    failed?: boolean;
  }) {
    const policy = createMemo(() => catalogPolicy(props.catalog));
    const profileOptions = createMemo(() => {
      i18nRevision();
      return resolveToolProfileOptions(props.catalog);
    });
    const toolIds = createMemo(() =>
      resolveToolSections(props.catalog).flatMap((section) => section.tools.map((tool) => tool.id)),
    );
    const enabledCount = createMemo(
      () => toolIds().filter((toolId) => policy().resolve(toolId).allowed).length,
    );
    return (
      <>
        <For
          each={
            [
              [
                hasAgentAllow(),
                "agentTools.explicitAllowlist",
                resolveAgentConfigEntryTarget(params.configForm, params.agentId)
                  ?.path.concat("tools", "allow")
                  .join("."),
              ],
              [hasGlobalAllow(), "agentTools.globalAllowlist", "tools.allow"],
              [params.rawDraftPending, "configView.rawDraftBlocksApply", undefined],
              [props.failed, "agentTools.catalogFallback", undefined],
            ] as const
          }
        >
          {(entry) =>
            entry[0] ? (
              <InlineAlert tone="info">
                {t(entry[1])}
                {entry[2] ? (
                  <>
                    {" "}
                    <code>{entry[2]}</code>
                  </>
                ) : undefined}
              </InlineAlert>
            ) : undefined
          }
        </For>
        <SettingsSection
          title={t("agentTools.title")}
          description={
            <>
              {t("agentTools.subtitle")}{" "}
              <span class="mono">
                {t("agentTools.enabledSummary", {
                  enabled: String(enabledCount()),
                  total: String(toolIds().length),
                })}
              </span>
            </>
          }
          actions={
            <>
              <Show when={props.failed}>
                <AgentPanelAction
                  label={t("common.retry")}
                  disabled={false}
                  onClick={() => params.onRetryCatalog()}
                />
              </Show>
              <Show when={canEdit()}>
                <For each={[true, false]}>
                  {(enabled) => (
                    <AgentPanelAction
                      label={t(enabled ? "agentTools.enableAll" : "agentTools.disableAll")}
                      disabled={!editable() || (props.pending ?? false)}
                      onClick={() => updateTools(policy(), toolIds(), enabled)}
                    />
                  )}
                </For>
              </Show>
            </>
          }
        >
          {renderAgentPanelFacts(
            [
              ["agentTools.profile", <code>{profile()}</code>],
              ["agentTools.source", profileSource()],
              [
                "agentTools.enabled",
                <code>
                  {enabledCount()}/{toolIds().length}
                </code>,
              ],
              ["agentTools.listed", <ToolListed preview={preview()} />],
            ],
            "agent-tool-access-facts",
          )}
          <Show when={canEdit()}>
            <SettingsRow
              setting="agent.tools.profile"
              title={t("agentTools.quickPresets")}
              stackedOnNarrow
              control={
                <div class="agent-tools-buttons">
                  <SettingsSegmented
                    mode="buttons"
                    ariaLabel={t("agentTools.quickPresets")}
                    value={profile()}
                    options={profileOptions().map((option) => ({
                      value: option.id,
                      label: option.label,
                    }))}
                    disabled={!editable() || props.pending}
                    onChange={(id) => params.onProfileChange(params.agentId, id, true)}
                    onReselect={(id) => params.onProfileChange(params.agentId, id, true)}
                  />
                  <AgentPanelAction
                    label={t("agentTools.inherit")}
                    disabled={!editable() || (props.pending ?? false)}
                    onClick={() => params.onProfileChange(params.agentId, null, false)}
                  />
                </div>
              }
            />
          </Show>
        </SettingsSection>
      </>
    );
  }

  function Catalog(props: { catalog: ToolsCatalogResult | null }) {
    const policy = createMemo(() => catalogPolicy(props.catalog));
    const toolSections = createMemo(() => {
      i18nRevision();
      return resolveToolSections(props.catalog);
    });
    return (
      <SettingsSection title={t("agentTools.catalogTitle")}>
        <div class="agents-panel-body agent-tools-grid">
          <For each={toolSections()} keyed={(section) => section.id}>
            {(section) => {
              let group!: HTMLDetailsElement;
              const [expanded, setExpanded] = createSignal(false);
              const toolDetails = new Map<HTMLDetailsElement, HTMLElement>();
              const groupToggled = () => {
                setExpanded(group.open);
                if (!group.open) {
                  for (const details of toolDetails.keys()) {
                    details.open = false;
                  }
                }
              };
              onSettled(() => {
                const entry = {
                  get tools() {
                    return section().tools;
                  },
                  reveal(anchorId: string) {
                    group.open = true;
                    setExpanded(true);
                    onSettled(() => {
                      for (const [details, summary] of toolDetails) {
                        if (details.id === anchorId && details.isConnected) {
                          details.open = true;
                          details.scrollIntoView?.({
                            block: "center",
                            behavior: resolveScrollBehavior(),
                          });
                          summary.focus({ preventScroll: true });
                          break;
                        }
                      }
                    });
                  },
                };
                setToolGroups((current) => [...current, entry]);
                return () => setToolGroups((current) => current.filter((item) => item !== entry));
              });
              const sortedTools = createMemo(() =>
                section().tools.toSorted((left, right) => left.label.localeCompare(right.label)),
              );
              const enabledSectionCount = createMemo(
                () => section().tools.filter((tool) => policy().resolve(tool.id).allowed).length,
              );
              const previewTools = createMemo(() => sortedTools().slice(0, 4));
              const remainingPreviewCount = () => sortedTools().length - previewTools().length;
              return (
                <details
                  ref={(element) => (group = element)}
                  class="agent-tools-group"
                  onToggle={groupToggled}
                >
                  <summary class="agent-tools-group__summary">
                    <Icon name="chevronRight" class="agent-tools-chevron" />
                    <span class="agent-tools-group__summary-main">
                      <span class="agent-tools-group__title">
                        {section().label}
                        <Show when={section().source === "plugin" && section().pluginId} keyed>
                          {(pluginId) => (
                            <span class="settings-row__value">
                              {t("agentTools.plugin", { id: pluginId })}
                            </span>
                          )}
                        </Show>
                      </span>
                      <span
                        class="agent-tools-group__preview"
                        aria-label={t("agentTools.toolPreview")}
                      >
                        <For each={previewTools()}>
                          {(tool) => (
                            <span class="mono" translate="no" title={tool.label}>
                              {tool.label}
                            </span>
                          )}
                        </For>
                        {remainingPreviewCount() > 0 ? (
                          <span>
                            {t("agentTools.more", {
                              count: String(remainingPreviewCount()),
                            })}
                          </span>
                        ) : undefined}
                      </span>
                    </span>
                    <span class="agent-tools-group__counts">
                      <span
                        title={t("agentTools.enabledSummary", {
                          enabled: String(enabledSectionCount()),
                          total: String(section().tools.length),
                        })}
                      >
                        {enabledSectionCount()}/{section().tools.length}
                      </span>
                    </span>
                  </summary>
                  <Show
                    when={
                      expanded() ||
                      (linkedTool() && section().tools.some((tool) => tool.id === linkedTool()))
                    }
                  >
                    <div class="agent-tools-list">
                      <For each={sortedTools()} keyed={(tool) => tool.id}>
                        {(tool) => {
                          let details!: HTMLDetailsElement;
                          onSettled(() => () => {
                            toolDetails.delete(details);
                          });
                          const anchorId = () => toToolAnchorId(tool().id);
                          const resolved = createMemo(() => policy().resolve(tool().id));
                          const defaultProfiles = () => tool().defaultProfiles ?? [];
                          const sourceLabel = () =>
                            buildToolPresentation(section(), tool()).sourceLabel;
                          const globalStatus = () =>
                            resolved().blocked
                              ? t("agentTools.blockedGlobally")
                              : resolved().inherited
                                ? t("agentTools.allowedGlobally")
                                : undefined;
                          const policyState = createMemo(() => {
                            const { denied, allowed, baseAllowed } = resolved();
                            return t(
                              denied
                                ? "agentTools.disabledByOverride"
                                : allowed
                                  ? baseAllowed
                                    ? "agentTools.enabledByProfile"
                                    : "agentTools.enabledByOverride"
                                  : "agentTools.notIncluded",
                            );
                          });
                          function PreviewPart(partProps: { part: "details" | "policy" }) {
                            return (
                              <ToolPreview
                                preview={preview()}
                                tool={tool()}
                                configDirty={params.configDirty}
                                part={partProps.part}
                              />
                            );
                          }
                          return (
                            <details
                              ref={(element) => (details = element)}
                              class="agent-tool-card"
                              id={anchorId()}
                            >
                              <summary
                                ref={(summary) => {
                                  toolDetails.set(details, summary);
                                }}
                                class="agent-tool-summary"
                                id={`agent.tools.access.${tool().id}`}
                              >
                                <Icon name="chevronRight" class="agent-tools-chevron" />
                                <div class="agent-tool-summary__main">
                                  <span class="agent-tool-title mono" translate="no">
                                    {tool().label}
                                  </span>
                                  <div class="agent-tool-sub" title={tool().description}>
                                    {tool().description}
                                  </div>
                                  <Show when={globalStatus()} keyed>
                                    {(label) => <span class="settings-row__value">{label}</span>}
                                  </Show>
                                </div>
                                <Show when={canEdit() && !resolved().blocked}>
                                  <span
                                    class="agent-tool-toggle"
                                    onClick={(event: Event) => event.stopPropagation()}
                                    onKeyDown={(event: KeyboardEvent) => event.stopPropagation()}
                                  >
                                    <Switch
                                      checked={resolved().allowed}
                                      disabled={!editable()}
                                      ariaLabel={t(
                                        resolved().allowed
                                          ? "agentTools.disableNamed"
                                          : "agentTools.enableNamed",
                                        { name: tool().label },
                                      )}
                                      onChange={(checked) =>
                                        updateTools(policy(), [tool().id], checked)
                                      }
                                    />
                                  </span>
                                </Show>
                              </summary>
                              <div class="agent-tool-details">
                                {renderAgentPanelFacts([
                                  globalStatus() ? null : ["agentTools.access", policyState()],
                                  [
                                    "agentTools.source",
                                    tool().optional
                                      ? `${sourceLabel()} · ${t("agentTools.optional")}`
                                      : sourceLabel(),
                                  ],
                                  defaultProfiles().length > 0
                                    ? [
                                        "agentTools.defaultPresets",
                                        renderToolMetaBadges(defaultProfiles()),
                                      ]
                                    : null,
                                  ["agentTools.previewTitle", <PreviewPart part="details" />],
                                ])}
                                <PreviewPart part="policy" />
                                <a class="agent-tool-jump" href={`#${anchorId()}`}>
                                  {t("agentTools.linkTool")}
                                </a>
                              </div>
                            </details>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </details>
              );
            }}
          </For>
        </div>
      </SettingsSection>
    );
  }

  return (
    <>
      <Show
        when={hasConfig() && (params.catalogRequest ?? params.agentId)}
        keyed
        fallback={
          params.canReadConfig && params.configLoading ? (
            <SettingsSection title={t("agentTools.title")}>
              <SettingsLoadingSkeleton label={t("common.loading")} />
            </SettingsSection>
          ) : undefined
        }
      >
        <Errored fallback={(_error) => <Configuration catalog={null} failed />}>
          <Loading fallback={<Configuration catalog={null} pending />}>
            <Configuration catalog={params.readCatalog()} />
          </Loading>
        </Errored>
      </Show>
      <Show when={hasConfig()}>
        <MachineAccess />
      </Show>
      <ToolRuntime
        preview={preview()}
        sessionKey={params.runtimeSessionMatchesSelectedAgent ? params.runtimeSessionKey : ""}
        sessionTitle={params.runtimeSessionTitle}
        resolveJump={(id) => groupForAnchor(id)?.reveal}
      />
      <GitHubIdentity
        identity={params.githubIdentity}
        onOpenConnections={params.onOpenGitHubConnections}
      />
      <Show when={hasConfig() && (params.catalogRequest ?? params.agentId)} keyed>
        <Errored fallback={(_error) => <Catalog catalog={null} />}>
          <Loading
            fallback={
              <SettingsSection title={t("agentTools.catalogTitle")}>
                <SettingsLoadingSkeleton label={t("agentTools.loadingCatalog")} />
              </SettingsSection>
            }
          >
            <Catalog catalog={params.readCatalog()} />
          </Loading>
        </Errored>
      </Show>
    </>
  );
}
