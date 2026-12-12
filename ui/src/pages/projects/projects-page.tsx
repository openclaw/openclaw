import { createMemo, createSignal, Errored, For, latest, Loading, onSettled, Show } from "solid-js";
import type { ProjectRecord } from "../../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../../../src/shared/search-case.js";
import "../../components/modal-dialog.tsx";
import { titleForRoute } from "../../app-navigation.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { iconButtonClass } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../../components/solid/identity-avatar.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import {
  SettingsEmpty,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsValue,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { Switch } from "../../components/solid/switch.tsx";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { resolveEditableSnapshotConfig } from "../../lib/config/config-state-model.ts";
import { shortenHomePath } from "../../lib/path-display.ts";
import { projectAgentRowContext } from "../../lib/reactive/agent-row-context.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { PlaceBrowser } from "../new-session/place-browser.tsx";
import { sessionHubTabs, type SessionHubTab } from "../sessions/session-hub-tabs.ts";
import { SessionSkeletonRows } from "../sessions/session-skeleton-rows.tsx";
import "../../styles/settings.css";
import "../../styles/hub-tabs.css";
import "../../styles/new-session.css";
import "../../styles/sessions.css";
import {
  readConfiguredRoles,
  roleProjectAccess,
  type ConfiguredRole,
  type RoleProjectAccess,
} from "./project-access.ts";
import { ProjectsModel } from "./projects-model.ts";

const PHONE_LAYOUT_QUERY = "(max-width: 640px)";

export const projectsRouteView = {
  renderSolid: () => (
    <ShellLayoutBoundary
      traits={{ settingsPage: true, settingsWide: true, settingsWorkspace: true }}
    >
      <ProjectsPage />
    </ShellLayoutBoundary>
  ),
};

export function ProjectsPage() {
  const context = useApplication();
  const { owner, view } = projectCallbackOwner(
    (notify) => new ProjectsModel(() => context, notify),
    (model) => model,
  );
  return <openclaw-projects-page>{renderProjectsView(owner, view.read)}</openclaw-projects-page>;
}

function projectType(project: ProjectRecord) {
  return project.source === "workspace"
    ? t("projectsPage.typeWorkspace")
    : project.source === "cloned"
      ? t("projectsPage.typeClone")
      : t("projectsPage.typeCheckout");
}

function accessReason(access: RoleProjectAccess) {
  switch (access.reason) {
    case "admin":
      return t("projectsPage.accessAdmin");
    case "write":
      return t("projectsPage.accessWrite");
    case "all":
      return t("projectsPage.accessAll");
    case "no-sessions":
      return t("projectsPage.accessNoSessions");
    case "agents":
      return t("projectsPage.accessAgents");
    default:
      return undefined;
  }
}

export function renderProjectsView(model: ProjectsModel, view: () => ProjectsModel) {
  model.gateway = useGatewayPage({
    getGateway: () => model.context.gateway,
    onIdentityChange: () =>
      model.update({
        records: [],
        listLoaded: false,
        listError: null,
        accessRecoveryError: null,
        selectedId: null,
      }),
    invalidateRequests: () => model.invalidateRequests(),
    ensureInitialData: () => void model.load(),
  });
  const runtimeConfig = projectRuntimeConfig(model.context.runtimeConfig);
  onSettled(() => {
    void model.context.runtimeConfig.ensureDisplayLoaded();
  });

  const receipt = createMemo(() => view().listRead);
  const listRead = createMemo(() =>
    receipt().result.then(() => {
      if (!model.listLoaded && model.listError) {
        throw new Error(model.listError);
      }
    }),
  );
  const scope = createMemo(() => model.gateway.epoch);
  const canAdmin = () => view().operatorAccess.canAdmin;
  const busy = () => view().operation !== null;
  /** `undefined` until the configuration is readable; `null` when named roles aren't configured. */
  const roles = createMemo<ConfiguredRole[] | null | undefined>(() => {
    const snapshot = runtimeConfig.read().state.configSnapshot;
    return snapshot ? readConfiguredRoles(resolveEditableSnapshotConfig(snapshot)) : undefined;
  });
  const [search, setSearch] = createSignal("");
  const filtered = createMemo(() => {
    const query = foldSearchCase(search().trim().normalize("NFC"));
    const records = view().displayedRecords;
    return query
      ? records.filter((project) =>
          [project.displayName, project.repositoryIdentity, project.repoRoot].some((value) =>
            value ? foldSearchCase(value.normalize("NFC")).includes(query) : false,
          ),
        )
      : records;
  });
  const emptyMessage = () => {
    if (!view().listLoaded) {
      return model.gateway.connected ? t("common.loading") : t("projectsPage.waitingForGateway");
    }
    return view().records.length > 0 ? t("projectsPage.noMatches") : t("projectsPage.empty");
  };
  const accessFor = (project: ProjectRecord) => {
    const configured = roles();
    if (!configured) {
      return configured;
    }
    const pending = view().pendingAccess;
    return configured.map((role) => {
      const access = roleProjectAccess(role, project);
      if (pending && pending.role === role.name && pending.projectId === project.id) {
        access.enabled = pending.enabled;
      }
      return access;
    });
  };

  const agentContext = projectAgentRowContext(model.context);
  const phoneLayout = createMediaQuery(
    PHONE_LAYOUT_QUERY,
    globalThis.matchMedia?.(PHONE_LAYOUT_QUERY).matches ?? false,
  );
  const groups = createMemo(() =>
    (
      [
        ["repositories", "projectsPage.groupRepositories", false],
        ["workspaces", "projectsPage.groupWorkspaces", true],
      ] as const
    )
      .map(([id, label, workspace]) => ({
        id,
        label: t(label),
        rows: filtered().filter((project) => (project.source === "workspace") === workspace),
      }))
      .filter((group) => group.rows.length > 0),
  );

  const ProjectRow = (props: { project: ProjectRecord }) => {
    const [menuOpen, setMenuOpen] = createSignal(false);
    const workspace = () => props.project.source === "workspace";
    const hasMenu = () => canAdmin() && !workspace();
    const agent = createMemo(() => {
      const id = props.project.agentId;
      if (!workspace() || !id) {
        return null;
      }
      const app = agentContext.read();
      const entry = app?.agents.state.agentsList?.agents.find((row) => row.id === id) ?? { id };
      const identity = app?.agentIdentity.get(id);
      return {
        id,
        name: normalizeAgentLabel(entry, identity),
        avatar: resolveAgentAvatarUrl(entry, identity),
        textAvatar: resolveAgentTextAvatar(entry, identity),
      };
    });
    const facts = createMemo(() =>
      [
        props.project.repositoryIdentity,
        agent()?.name,
        props.project.source === "cloned" ? t("projectsPage.cloned") : undefined,
      ].filter((fact): fact is string => Boolean(fact)),
    );
    const shared = createMemo(() => {
      const access = accessFor(props.project);
      return access === null
        ? t("projectsPage.accessEveryone")
        : (access
            ?.filter((entry) => entry.enabled)
            .map((entry) => entry.role)
            .join(", ") ?? "");
    });
    const factsId = () => "project-facts-" + encodeURIComponent(props.project.id);
    return (
      <div class="session-row-item" role="listitem">
        <div
          class={["session-row", { "session-row--menu-open": menuOpen() }]}
          data-project-id={props.project.id}
        >
          <span class="session-row__lead">
            <Show
              when={agent()}
              fallback={
                <span class="session-row__agent projects-row__icon">
                  <Icon name="folder" />
                </span>
              }
            >
              {(identity) => <AgentIdentityAvatar agent={identity()} class="session-row__agent" />}
            </Show>
          </span>
          <button
            type="button"
            class="session-row__main projects-row__main"
            aria-label={props.project.displayName}
            aria-describedby={factsId()}
            onClick={() => model.select(props.project.id)}
          >
            <span class="session-row__title">{props.project.displayName}</span>
            <span class="session-row__facts" id={factsId()}>
              <For each={facts()}>{(fact) => <span class="session-row__fact">{fact}</span>}</For>
              <Show when={props.project.repoRoot}>
                {(root) => (
                  <span class="session-row__fact session-row__fact--mono">
                    {shortenHomePath(root())}
                  </span>
                )}
              </Show>
            </span>
          </button>
          <span class="session-row__end">
            <Show when={shared()}>
              <span
                class={[
                  "session-row__fact projects-row__shared",
                  { "session-row__state": hasMenu() },
                ]}
              >
                <Icon name="users" aria-label={t("projectsPage.sharedWith")} />
                {shared()}
              </span>
            </Show>
            <Show when={hasMenu()}>
              <span class="session-row__actions">
                <Menu
                  id={"project-menu-" + encodeURIComponent(props.project.id)}
                  lazy
                  label={t("projectsPage.projectMenu") + ": " + props.project.displayName}
                  placement="bottom-end"
                  triggerClass={[iconButtonClass({ size: 28, glyph: "row" })]}
                  trigger={<Icon name="moreHorizontal" />}
                  disabled={!model.gateway.connected || busy()}
                  items={[
                    { id: "rename", label: t("projectsPage.rename"), icon: <Icon name="pencil" /> },
                    {
                      id: "remove",
                      label: t("projectsPage.remove"),
                      icon: <Icon name="trash" />,
                      variant: "danger",
                    },
                  ]}
                  onOpenChange={setMenuOpen}
                  onSelect={(item) =>
                    void (item.id === "rename"
                      ? model.rename(props.project)
                      : model.remove(props.project))
                  }
                />
              </span>
            </Show>
          </span>
        </div>
      </div>
    );
  };

  const RegisterMenu = () => (
    <Menu
      id="projects-register"
      lazy
      label={t("projectsPage.register")}
      placement="bottom-end"
      triggerClass="btn primary projects-register"
      trigger={
        <>
          <Icon name="plus" />
          <Show when={!phoneLayout()}>
            <span class="projects-register__label">
              {t("projectsPage.register")}
              <Icon name="chevronDown" />
            </span>
          </Show>
        </>
      }
      disabled={!model.gateway.connected || busy()}
      items={[
        { id: "browse", label: t("projectsPage.registerBrowse"), icon: <Icon name="folder" /> },
        ...(view().canClone
          ? [{ id: "clone", label: t("projectsPage.registerClone"), icon: <Icon name="github" /> }]
          : []),
      ]}
      onSelect={(item) => {
        if (item.id === "browse") {
          model.openBrowser();
        } else if (item.id === "clone") {
          void model.cloneFromGitHub();
        }
      }}
    />
  );

  return (
    <>
      <HubPageHeader<SessionHubTab>
        active="projects"
        title={
          <>
            {t("tabs.sessions")}
            <span class="sr-only"> – {titleForRoute("projects")}</span>
          </>
        }
        tabs={sessionHubTabs("projects", (tab) => model.context.navigate(tab))}
        subtitle=""
        class="sessions-hub-header"
      />
      <SettingsWorkspace id="sessions-hub-panel">
        <SettingsPage wide>
          <Show when={!canAdmin()}>
            <InlineAlert tone="info" role="note">
              {t("projectsPage.adminRequired")}
            </InlineAlert>
          </Show>
          <Show when={!view().selectedId && (view().accessRecoveryError || view().listError)}>
            {(error) => (
              <InlineAlert tone="danger" role="alert">
                {error()}
              </InlineAlert>
            )}
          </Show>
          <section class="sessions-hub" aria-label={titleForRoute("projects")}>
            <div class="sessions-controls">
              <div class="sessions-search">
                <span class="sessions-search__icon" aria-hidden="true">
                  <Icon name="search" />
                </span>
                <input
                  type="search"
                  class="sessions-search__input"
                  aria-label={t("projectsPage.search")}
                  placeholder={t("projectsPage.search")}
                  value={search()}
                  onInput={(event) => setSearch(event.currentTarget.value)}
                />
              </div>
              <span class="sessions-controls__fill" />
              <Show when={canAdmin()}>
                <RegisterMenu />
              </Show>
            </div>
            <Errored
              fallback={(_error, reset) => (
                <div class="sessions-empty">
                  <button
                    class="btn btn--ghost"
                    onClick={() => {
                      void model.load();
                      reset();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
            >
              <Loading on={latest(scope)} fallback={<SessionSkeletonRows />}>
                {(latest(listRead), null)}
                <Show
                  when={groups().length > 0}
                  fallback={
                    <Show
                      when={view().listLoaded}
                      fallback={
                        <div class="sessions-empty" role="status">
                          <div class="sessions-empty__message">{emptyMessage()}</div>
                        </div>
                      }
                    >
                      <div class="sessions-empty sessions-empty--page">
                        <PanelEmptyState
                          icon={<Icon name="folder" />}
                          heading={emptyMessage()}
                          description=""
                        />
                      </div>
                    </Show>
                  }
                >
                  <div class="session-list">
                    <For each={groups()} keyed={(group) => group.id}>
                      {(group) => (
                        <section class="session-list__group" aria-label={group().label}>
                          <div class="session-list__heading" aria-hidden="true">
                            {group().label}
                            <span class="projects-group__count">{group().rows.length}</span>
                          </div>
                          <div class="session-list__rows" role="list">
                            <For each={group().rows} keyed={(project) => project.id}>
                              {(project) => <ProjectRow project={project()} />}
                            </For>
                          </div>
                        </section>
                      )}
                    </For>
                  </div>
                </Show>
              </Loading>
            </Errored>
          </section>
        </SettingsPage>
      </SettingsWorkspace>
      <Show when={view().selected}>
        {(project) => (
          <ProjectDetails
            model={model}
            view={view}
            project={project()}
            access={accessFor(project())}
          />
        )}
      </Show>
      <Show when={view().browserOpen}>
        <openclaw-modal-dialog
          label={t("projectsPage.browseTitle")}
          style={{ "--openclaw-modal-width": "560px" }}
          onModal-cancel={(event: Event) => {
            event.preventDefault();
            model.closeBrowser();
          }}
        >
          <div class="oc-dialog projects-browse">
            {/* The folder browser carries its own close control. */}
            <DialogHeader title={t("projectsPage.browseTitle")} />
            <div class="oc-dialog__body">
              <PlaceBrowser
                registeringProject={view().operation === "register"}
                params={{
                  browser: view().browser,
                  id: "projects-place-browser",
                  label: t("projectsPage.browseLabel"),
                  registerProjectPath: null,
                  onBack: () => model.closeBrowser(),
                  onRegisterProject: () => undefined,
                  onClose: () => model.closeBrowser(),
                  onApplyFolder: (path) => void model.registerFolder(path),
                }}
              />
            </div>
          </div>
        </openclaw-modal-dialog>
      </Show>
    </>
  );
}

function ProjectDetails(props: {
  model: ProjectsModel;
  view: () => ProjectsModel;
  project: ProjectRecord;
  access: RoleProjectAccess[] | null | undefined;
}) {
  const canAdmin = () => props.view().operatorAccess.canAdmin;
  const workspace = () => props.project.source === "workspace";
  const readOnly = () => props.model.context.config.current.readOnlyConfig;
  const facts = createMemo(() =>
    [
      [t("projectsPage.sourceType"), projectType(props.project)],
      [t("projectsPage.sourceRepository"), props.project.repositoryIdentity],
      [t("projectsPage.sourceOrigin"), props.project.originUrl],
      [t("projectsPage.sourceLocation"), props.project.repoRoot],
      [t("projectsPage.sourceAgent"), props.project.agentId],
      [t("projectsPage.sourceId"), props.project.id],
    ].filter((fact): fact is [string, string] => Boolean(fact[1])),
  );
  return (
    <openclaw-modal-dialog
      label={props.project.displayName}
      style={{ "--openclaw-modal-width": "620px" }}
      onModal-cancel={(event: Event) => {
        event.preventDefault();
        props.model.select(null);
      }}
    >
      <div class="oc-dialog projects-detail">
        <DialogHeader title={props.project.displayName} onClose={() => props.model.select(null)} />
        <div class="oc-dialog__body">
          <Show when={props.view().accessRecoveryError || props.view().listError}>
            {(error) => (
              <InlineAlert tone="danger" role="alert">
                {error()}
              </InlineAlert>
            )}
          </Show>
          <SettingsSection title={t("projectsPage.sourceHeading")}>
            <For each={facts()} keyed={false}>
              {(fact) => (
                <SettingsRow title={fact()[0]} control={<SettingsValue value={fact()[1]} />} />
              )}
            </For>
          </SettingsSection>
          <SettingsSection
            title={t("projectsPage.accessHeading")}
            notice={
              <>
                <Show when={readOnly()}>
                  {(notice) => (
                    <InlineAlert tone="info" role="note">
                      <strong>{t("nav.gateway.configReadOnly")}</strong>{" "}
                      {notice().message || t("nav.gateway.configReadOnlyHint")}
                    </InlineAlert>
                  )}
                </Show>
                <Show when={!canAdmin()}>
                  <span class="muted">{t("projectsPage.accessAdminRequired")}</span>
                </Show>
                <Show when={workspace()}>
                  <span class="muted">{t("projectsPage.accessAgentsNote")}</span>
                </Show>
              </>
            }
          >
            <Show
              when={props.access !== undefined}
              fallback={<SettingsEmpty message={t("projectsPage.accessUnavailable")} />}
            >
              <Show
                when={props.access}
                fallback={<SettingsEmpty message={t("projectsPage.accessNoRoles")} />}
              >
                {(entries) => (
                  <>
                    <For each={entries()} keyed={(entry) => entry.role}>
                      {(entry) => (
                        <SettingsRow
                          title={entry().role}
                          description={accessReason(entry())}
                          control={
                            <Switch
                              ariaLabel={entry().role}
                              checked={entry().enabled}
                              disabled={entry().reason !== null || !props.view().canEditAccess}
                              saving={props.view().operation !== null}
                              onChange={(enabled) =>
                                void props.model.setRoleAccess(entry().role, props.project, enabled)
                              }
                            />
                          }
                        />
                      )}
                    </For>
                  </>
                )}
              </Show>
            </Show>
          </SettingsSection>
          <span class="muted">{t("projectsPage.accessPublicNote")}</span>
          <span class="muted">{t("projectsPage.accessWorktreeNote")}</span>
        </div>
        <Show when={canAdmin() && !workspace()}>
          <openclaw-modal-actions class="oc-dialog__footer">
            <button
              type="button"
              class="btn danger"
              disabled={!props.model.gateway.connected || props.view().operation !== null}
              onClick={() => void props.model.remove(props.project)}
            >
              {t("projectsPage.remove")}
            </button>
            <button
              type="button"
              class="btn"
              disabled={
                !props.model.gateway.connected ||
                (props.view().operation !== null && props.view().operation !== "rename")
              }
              aria-disabled={props.view().operation === "rename" ? "true" : undefined}
              onClick={() => void props.model.rename(props.project)}
            >
              {props.view().pendingRename?.projectId === props.project.id
                ? t("common.saving")
                : t("projectsPage.rename")}
            </button>
          </openclaw-modal-actions>
        </Show>
      </div>
    </openclaw-modal-dialog>
  );
}
