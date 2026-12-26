import { createDeferred } from "@solidjs/signals";
import {
  action,
  affects,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  For,
  Loading,
  onSettled,
  refresh,
  Show,
  useContext,
} from "solid-js";
import type { ProjectRecord } from "../../../../packages/gateway-protocol/src/index.js";
import { pathForRoute } from "../../app-route-paths.ts";
import { HeaderSearch } from "../../components/solid/header-search.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { isComposingKeyboardEvent, recordCompositionEnd } from "../../lib/ime.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../../lib/reactive/observers.ts";
import { SessionMenuItem } from "./cloud-target-view.tsx";
import { findBrowsableDeviceFolderHost } from "./device-placement.ts";
import type { BrowserProjectRegistration } from "./draft-place-browser.ts";
import {
  isAbsolutePath,
  isKnownWorkspacePath,
  parentFolderDisplayName,
  sameAbsolutePath,
} from "./path.ts";
import { PickerNavigation, pickerOptionRef } from "./picker-navigation.ts";
import { createPickerScrollRef, PickerSkeleton } from "./picker.tsx";
import { PlaceBrowser } from "./place-browser.tsx";
import { disambiguate } from "./place-labels.ts";
import { isRemoteProjectQuery, projectCloneInput, remoteFolderPath } from "./project-chip.ts";
import type { ProjectChipProps } from "./project-chip.tsx";
import { ProjectFolderIcon } from "./project-folder-icon.tsx";
import { ProjectIcon } from "./project-icon.tsx";

function ProjectRowIcon(props: Parameters<typeof ProjectIcon>[0]) {
  const [visible, setVisible] = createSignal(typeof IntersectionObserver === "undefined");
  let glyph!: HTMLSpanElement;
  createIntersectionObserver(
    () => (visible() ? [] : [glyph]),
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
      }
    },
  );
  return (
    <span
      class="project-picker-icon"
      ref={(element) => {
        glyph = element;
      }}
    >
      <Show when={visible()} fallback={<ProjectFolderIcon />}>
        <ProjectIcon context={props.context} projectId={props.projectId} />
      </Show>
    </span>
  );
}

function DevicePathEntry(props: ProjectChipProps) {
  const terminalFolder = () => props.nativeTerminal && props.params.place.terminalOnNode;
  const selectedPath = createMemo(
    () => remoteFolderPath(props.params.place, props.nativeTerminal) ?? "",
  );
  // Reset the draft only when the selected folder changes, not on inventory refreshes.
  const [path, setPath] = createSignal(selectedPath);
  const canUse = () =>
    isAbsolutePath(path().trim()) &&
    (terminalFolder() || props.params.place.deviceFolderAvailable) &&
    !props.params.submitting &&
    !props.params.pendingPlacement;
  let input!: HTMLInputElement;
  onSettled(() => {
    if (terminalFolder() && props.params.place.browser.popoverOpen("project")) {
      input.focus({ preventScroll: true });
    }
  });
  return (
    <form
      data-chat-autotype-exempt
      onSubmit={(event) => {
        event.preventDefault();
        if (!canUse()) {
          return;
        }
        if (terminalFolder()) {
          props.params.place.applyFolder(path().trim());
          props.params.place.browser.close();
        } else {
          props.params.place.selectDeviceFolder(path().trim());
        }
      }}
    >
      <label class="new-session-page__device-path-entry">
        <span>{t("newSession.deviceFolderPath")}</span>
        <input
          type="text"
          class="input"
          autofocus={terminalFolder()}
          value={path()}
          placeholder={t("newSession.deviceFolderPathPlaceholder")}
          ref={(node) => {
            input = node;
            if (props.focus) {
              props.focus.path = node;
            }
          }}
          onInput={(event) => setPath(event.currentTarget.value)}
        />
      </label>
      <div class="new-session-page__browser-actions">
        <Show when={!terminalFolder()}>
          <button
            type="button"
            class="new-session-page__browser-register"
            onClick={() => props.params.place.browser.showRoot()}
          >
            {t("common.back")}
          </button>
        </Show>
        <button type="submit" class="new-session-page__browser-use" disabled={!canUse()}>
          {t("newSession.browserUse")}
        </button>
      </div>
    </form>
  );
}

export function ProjectPickerContent(props: ProjectChipProps) {
  const navigation = useContext(PickerNavigation);
  const browseRef = pickerOptionRef();
  const applyFolder = (folder: string) => {
    if (!props.params.place.browser.browserNodeId) {
      props.params.place.applyFolder(folder);
    } else if (folder) {
      props.params.place.selectDeviceFolder(folder);
    }
  };
  const selectClone = (cloneUrl: string) =>
    props.params.place.selectRemoteProject({ identity: cloneUrl, cloneUrl });
  const [sort, setSort] = createSignal<"recent" | "name" | "reverse">("recent");
  const byName = (a: { displayName: string }, b: { displayName: string }) =>
    a.displayName.localeCompare(b.displayName) * (sort() === "reverse" ? -1 : 1);
  const newWorkspaceIcon = <Icon name="folder" />;
  const deviceFolderIcon = <Icon name="folder" />;
  const cloneIcon = <Icon name="book" />;
  const view = createMemo(() => {
    const folder = props.params.place.folder.trim();
    const workspace = props.params.place.workspacePath();
    const cloneInput = projectCloneInput(props.params.place.browser.projectQuery);
    const query = props.params.place.browser.projectQuery.trim();
    const browseNeedsAdmin = !props.params.place.browseAvailable() && !props.params.place.isAdmin();
    const recentItems = cloneInput
      ? []
      : props.state.recentItems(sort() === "recent" ? undefined : byName);
    const recentSuffixes = disambiguate(recentItems, (recent) => recent.displayName, [
      (recent) => (recent.kind === "folder" ? parentFolderDisplayName(recent.folder) : undefined),
      (recent) => (recent.kind === "folder" ? recent.folder : undefined),
      (recent) => (recent.kind === "folder" ? recent.folder : recent.url),
    ]);
    const place = props.params.place;
    const deviceBrowse =
      place.deviceFolderAvailable && place.isAdmin()
        ? findBrowsableDeviceFolderHost(place.deviceId, place.devices())
        : undefined;
    const deviceLabel =
      place.devices().find((device) => device.deviceId === place.deviceId)?.label ?? place.deviceId;
    const browserNodeId = place.browser.browserNodeId;
    const gatewayName = props.params.gateway.gatewayName;
    const browserLabel = browserNodeId
      ? (deviceBrowse?.label ?? browserNodeId)
      : gatewayName
        ? t("newSession.gatewayNamed", { name: gatewayName })
        : t("newSession.gateway");
    const projectSearchAvailable =
      !props.nativeTerminal &&
      canCallGatewayMethod(
        props.params.context?.gateway.snapshot,
        "projects.searchRemote",
        "operator.write",
      );
    const projectAddAvailable =
      !props.nativeTerminal &&
      canCallGatewayMethod(
        props.params.context?.gateway.snapshot,
        "sessions.create",
        "operator.write",
      );
    return {
      selectedFolder: sameAbsolutePath(folder, workspace) ? workspace : folder,
      workspace,
      cloneInput,
      query,
      browseNeedsAdmin,
      recentItems,
      recentSuffixes,
      deviceBrowse,
      deviceLabel,
      browserLabel,
      projectSearchAvailable,
      projectAddAvailable,
    };
  });
  const projectSource = createMemo(
    () => {
      const browser = props.params.place.browser;
      const projects = browser.projects;
      return { browser, pending: browser.projectRead, projects };
    },
    {
      equals: (previous, next) =>
        previous.browser === next.browser &&
        previous.pending === next.pending &&
        (next.pending !== null || previous.projects === next.projects),
    },
  );
  const projectsReady = createMemo(() => props.params.place.browser.projectsReady);
  const projectCatalogError = createMemo(() => props.params.place.browser.projectCatalogError);
  const projects = createDeferred<readonly ProjectRecord[]>((previous) => {
    const source = projectSource();
    if (previous === undefined && projectsReady()) {
      return source.projects;
    }
    return source.pending ? source.pending.then(() => source.browser.projects) : source.projects;
  });
  const browser = createMemo(() => props.params.place.browser);
  const connectionEpoch = createMemo(() => props.params.gateway.connectionEpoch);
  const registration = createMemo(() => {
    const owner = browser();
    const epoch = connectionEpoch();
    const [saving, setSaving] = createOptimistic(false);
    return { browser: owner, epoch, projects, saving, setSaving };
  });
  const presentRegistration = action(function* (
    presentation: ReturnType<typeof registration>,
    pending: Promise<void>,
    receipt: BrowserProjectRegistration,
  ) {
    if (
      presentation.browser === props.params.place.browser &&
      presentation.epoch === props.params.gateway.connectionEpoch &&
      receipt.isCurrent()
    ) {
      presentation.setSaving(true);
      affects(presentation.projects);
    }
    yield Promise.race([pending, receipt.retired]);
    if (
      presentation.browser === props.params.place.browser &&
      presentation.epoch === props.params.gateway.connectionEpoch &&
      props.params.gateway.connected &&
      presentation.browser.projectsReady &&
      presentation.browser.projectRead === null
    ) {
      yield refresh(presentation.projects);
    }
  });
  const registerProject = async (path: string) => {
    const presentation = registration();
    let receipt: BrowserProjectRegistration | undefined;
    const pending = presentation.browser.registerBrowserProject(path, (started) => {
      receipt = started;
    });
    if (!receipt) {
      return pending;
    }
    await Promise.resolve();
    try {
      await presentRegistration(presentation, pending, receipt);
    } catch (error) {
      if (
        presentation.browser === props.params.place.browser &&
        presentation.epoch === props.params.gateway.connectionEpoch &&
        receipt.isCurrent()
      ) {
        presentation.browser.browser.error = formatUiError(error);
        props.params.onChange();
      }
    }
  };
  const acceptedProjects = createMemo(() =>
    !props.nativeTerminal && projectsReady() ? projects() : undefined,
  );
  const projectRecents = createMemo(() => props.params.place.browser.projectRecents);
  const sortedProjects = createMemo(() => {
    const rows = acceptedProjects() ?? [];
    if (sort() !== "recent") {
      return rows.toSorted(byName);
    }
    const rank = new Map<string, number>();
    for (const recent of projectRecents() ?? []) {
      if (recent.kind === "project") {
        rank.set(recent.projectId, rank.size);
      }
    }
    return rank.size
      ? rows.toSorted((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size))
      : rows;
  });
  const search = createMemo(() => props.state.search, {
    equals: (previous, next) => previous.needle === next.needle,
  });
  const localProjects = createMemo(() =>
    search().needle ? sortedProjects().filter(search().matchesProject) : sortedProjects(),
  );
  const checkoutDetail = (project: ProjectRecord) =>
    search().matches(project.displayName, project.repositoryIdentity)
      ? project.repositoryIdentity
      : project.repoRoot;
  const checkoutSuffixes = createMemo(() =>
    disambiguate(localProjects(), (p) => JSON.stringify([p.displayName, checkoutDetail(p)]), [
      (p) => p.repoRoot,
      (p) => p.id,
    ]),
  );
  const projectSearchRead = createMemo(() => props.params.place.browser.projectSearchRead);
  const projectSearchResult = createMemo(() => {
    const read = projectSearchRead();
    return read
      ? read.completed.then((outcome) => {
          if (outcome && "error" in outcome) {
            throw outcome.error;
          }
          return outcome?.result ?? null;
        })
      : null;
  });
  const remoteProjects = createMemo(() => {
    const localIdentities = new Set(
      localProjects().map((project) => project.repositoryIdentity?.toLowerCase()),
    );
    return (projectSearchResult()?.projects ?? []).filter(
      (project) => !localIdentities.has(project.fullName.toLowerCase()),
    );
  });
  const searchSettled = createMemo(() => projectSearchRead()?.completed);
  const scrollRef = createPickerScrollRef(
    () => props.params.place.browser.popoverOpen("project"),
    () => [view(), props.params.place.browser.projects, searchSettled()],
  );
  const browseButton = () => (
    <button
      type="button"
      class="session-menu__item"
      data-value="browse"
      aria-pressed="false"
      aria-disabled={view().browseNeedsAdmin ? "true" : undefined}
      disabled={
        props.params.submitting ||
        props.params.pendingPlacement ||
        (!props.params.place.browseAvailable() && !view().browseNeedsAdmin)
      }
      ref={[browseRef, (node) => props.focus && (props.focus.browse = node)]}
      onClick={() => {
        if (
          props.params.place.browseAvailable() &&
          !props.params.submitting &&
          !props.params.pendingPlacement
        ) {
          const place = props.params.place;
          const projectRoot =
            !props.nativeTerminal && !place.remotePlacement
              ? place.browser.selectedProject()?.repoRoot
              : undefined;
          place.browser.selectGatewayBrowser(
            projectRoot &&
              (place.isAdmin() || isKnownWorkspacePath(place.knownWorkspaceRoots(), projectRoot))
              ? projectRoot
              : place.folder.trim() || view().workspace,
          );
        }
      }}
    >
      <span class="session-menu__icon" aria-hidden="true">
        <Icon name="folder" />
      </span>
      <span class="session-menu__text">{t("newSession.browse")}</span>
      <span class="new-session-page__menu-chevron" aria-hidden="true">
        <Icon name="chevronRight" />
      </span>
    </button>
  );

  return (
    <>
      {props.params.place.browser.devicePathEntryOpen ||
      (props.nativeTerminal && props.params.place.terminalOnNode) ? (
        <DevicePathEntry {...props} />
      ) : props.params.place.browser.browserOpen ? (
        <PlaceBrowser
          pathRef={(node) => props.focus && (props.focus.path = node)}
          registeringProject={
            registration().saving() || props.params.place.browser.browserRegistering
          }
          params={{
            browser: props.params.place.browser.browser,
            id: "new-session-place-browser",
            label: view().browserLabel,
            registerProjectPath: props.params.place.browser.browserProjectPath,
            onBack: () => props.params.place.browser.showRoot(),
            onRegisterProject: (path) => void registerProject(path),
            onClose: () => props.params.place.browser.close(),
            onApplyFolder: applyFolder,
          }}
        />
      ) : (
        <div
          class="new-session-page__environment-layout new-session-page__picker-navigation"
          data-chat-autotype-exempt
        >
          <HeaderSearch
            class="new-session-page__project-search"
            label={t("newSession.projectSearchPlaceholder")}
            query={props.params.place.browser.projectQuery}
            autofocus="popover"
            trailing={
              <select
                class="btn btn--xs btn--ghost"
                aria-label={t("newSession.sortProjects")}
                disabled={props.params.submitting || props.params.pendingPlacement}
                value={sort()}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === "recent" || value === "name" || value === "reverse") {
                    navigation?.clear();
                    setSort(value);
                  }
                }}
              >
                <option value="recent">{t("newSession.sortRecent")}</option>
                <option value="name">{t("newSession.sortName")}</option>
                <option value="reverse">{t("newSession.sortNameReverse")}</option>
              </select>
            }
            disabled={props.params.submitting || props.params.pendingPlacement}
            inputProps={{ onCompositionEnd: recordCompositionEnd }}
            inputRef={(node) => {
              navigation?.inputRef(node);
              if (props.focus) {
                props.focus.search = node;
              }
            }}
            onQueryChange={(query) => {
              navigation?.clear();
              props.params.place.browser.changeProjectQuery(query);
            }}
            onInputKeyDown={(event) => {
              if (navigation?.keydown(event)) {
                return;
              }
              if (
                event.key === "Enter" &&
                !isComposingKeyboardEvent(event) &&
                view().cloneInput &&
                view().projectAddAvailable
              ) {
                event.preventDefault();
                selectClone(view().cloneInput!);
              }
            }}
          />
          <div
            class="new-session-page__picker-root new-session-page__picker-scroll"
            ref={scrollRef}
          >
            {props.params.place.remotePlacement && !view().query ? (
              <SessionMenuItem
                item={{
                  value: "new-workspace",
                  label: t("newSession.newWorkspace"),
                  icon: newWorkspaceIcon,
                  title: t("newSession.newWorkspaceDescription"),
                  checked: props.params.place.freshWorkspace,
                  onSelect: () => props.params.place.selectNewWorkspace(),
                }}
                submitting={props.params.submitting || props.params.pendingPlacement}
              />
            ) : undefined}
            {props.params.place.deviceFolderOffered && !view().query ? (
              <SessionMenuItem
                item={{
                  value: "device-folder",
                  label: t("newSession.deviceFolderOn", { device: view().deviceLabel }),
                  icon: deviceFolderIcon,
                  sub: props.params.place.deviceFolderRuntimeUnsupportedReason
                    ? t("newSession.deviceFolderModelUnsupported")
                    : undefined,
                  disabled: Boolean(props.params.place.deviceFolderRuntimeUnsupportedReason),
                  title:
                    props.params.place.deviceFolderRuntimeUnsupportedReason ??
                    t("newSession.deviceFolderDescription"),
                  checked: Boolean(props.params.place.deviceFolder),
                  hasSubmenu: true,
                  keepOpen: true,
                  onSelect: () =>
                    view().deviceBrowse
                      ? props.params.place.browser.selectDeviceBrowser(
                          props.params.place.deviceId,
                          props.params.place.deviceFolder?.path.trim() || undefined,
                        )
                      : props.params.place.browser.enterDevicePath(props.params.place.deviceId),
                }}
                submitting={props.params.submitting || props.params.pendingPlacement}
              />
            ) : undefined}
            {view().recentItems.length > 0 ? (
              <>
                <MenuHeading
                  class="new-session-page__menu-title"
                  label={t("newSession.recentFolders")}
                />
                <For
                  each={view().recentItems}
                  keyed={(recent) =>
                    recent.kind === "repository"
                      ? `repository:${recent.url}`
                      : `folder:${recent.folder}`
                  }
                >
                  {(recent, index) => {
                    const icon = <Icon name={recent().kind === "folder" ? "folder" : "github"} />;
                    const item = createMemo(() => {
                      const row = recent();
                      return {
                        value:
                          row.kind === "repository"
                            ? `repository:${row.url}`
                            : row.folder === view().workspace
                              ? "workspace"
                              : `recent:${row.folder}`,
                        label: row.displayName,
                        icon,
                        sub: !search().matches(row.displayName)
                          ? row.kind === "folder"
                            ? row.folder
                            : row.url
                          : view().recentSuffixes[index()],
                        checked:
                          row.kind === "repository"
                            ? props.params.place.browser.remoteProject?.cloneUrl === row.url
                            : !props.params.place.freshWorkspace &&
                              !props.params.place.browser.projectId &&
                              view().selectedFolder === row.folder,
                        title: row.kind === "repository" ? row.url : row.folder,
                        onSelect: () => {
                          const selected = recent();
                          if (selected.kind === "repository") {
                            props.params.place.selectRemoteProject({
                              identity: selected.displayName,
                              cloneUrl: selected.url,
                            });
                          } else {
                            applyFolder(selected.folder);
                          }
                        },
                      };
                    });
                    return <SessionMenuItem item={item()} submitting={props.params.submitting} />;
                  }}
                </For>
              </>
            ) : undefined}
            <Show when={projectCatalogError()}>
              <div class="new-session-page__project-error" role="alert">
                {formatUiError(projectCatalogError())}
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={
                    props.params.submitting ||
                    props.params.pendingPlacement ||
                    props.params.place.browser.projectsLoading
                  }
                  onClick={() => void props.params.place.browser.refreshProjects()}
                >
                  {t("common.retry")}
                </button>
              </div>
            </Show>
            <Show when={!props.nativeTerminal && !view().cloneInput}>
              <MenuHeading
                class="new-session-page__menu-title"
                label={t("newSession.localProjects")}
              />
              <Show when={!projectsReady() && !projectCatalogError()}>
                <PickerSkeleton />
              </Show>
              <Loading on={projectsReady()}>
                <For
                  each={localProjects()}
                  keyed={(project) => project.id}
                  fallback={
                    <Show when={projectsReady() && !projectCatalogError()}>
                      {}
                      {!props.params.place.canWrite() &&
                      props.params.place.browser.projects.length === 0 ? (
                        <div class="new-session-page__menu-note">
                          {t("newSession.noSharedProjects")}
                        </div>
                      ) : (
                        <div class="new-session-page__menu-note new-session-page__empty">
                          {view().query
                            ? t("newSession.noLocalProjectMatches")
                            : t("newSession.noLocalProjects")}
                        </div>
                      )}
                    </Show>
                  }
                >
                  {(project, index) => {
                    const subtitle = () => {
                      const detail = checkoutDetail(project());
                      const suffix = checkoutSuffixes()[index()];
                      if (!detail || !suffix) {
                        return detail ?? suffix;
                      }
                      return detail === project().repoRoot
                        ? `${suffix} · ${detail}`
                        : `${detail} · ${suffix}`;
                    };
                    const icon = (
                      <ProjectRowIcon context={props.params.context} projectId={project().id} />
                    );
                    return (
                      <SessionMenuItem
                        item={{
                          value: `project:${project().id}`,
                          label: project().displayName,
                          icon,
                          sub: subtitle(),
                          checked: props.params.place.browser.projectId === project().id,
                          title: subtitle() ?? project().repoRoot,
                          onSelect: () => props.params.place.selectProjectId(project().id),
                        }}
                        submitting={props.params.submitting}
                      />
                    );
                  }}
                </For>
              </Loading>
              <Show when={props.params.place.isAdmin() ? props.params.context : undefined}>
                {(context) => (
                  <a
                    class="new-session-page__menu-note new-session-page__manage-projects"
                    href={pathForRoute("projects", context().basePath)}
                    onClick={(event) =>
                      handleNavigationClick(event, () => context().navigate("projects"))
                    }
                  >
                    {t("newSession.manageProjects")}
                  </a>
                )}
              </Show>
            </Show>
            {view().cloneInput && view().projectAddAvailable ? (
              <SessionMenuItem
                item={{
                  value: "project-clone-url",
                  label: view().cloneInput!,
                  icon: cloneIcon,
                  sub: t("newSession.cloneProject"),
                  checked: props.params.place.browser.remoteProject?.cloneUrl === view().cloneInput,
                  onSelect: () => selectClone(view().cloneInput!),
                }}
                submitting={props.params.submitting}
              />
            ) : undefined}
            {isRemoteProjectQuery(view().query) && view().projectSearchAvailable ? (
              <>
                <MenuHeading
                  class="new-session-page__menu-title"
                  label={t("newSession.githubProjects")}
                />
                <Errored
                  fallback={(error) => (
                    <div class="new-session-page__project-error" role="alert">
                      {formatUiError(error())}
                    </div>
                  )}
                >
                  <Loading on={projectSearchRead()} fallback={<PickerSkeleton />}>
                    {projectSearchResult()?.credential === "missing" ? (
                      <div class="new-session-page__menu-note">
                        {t("newSession.githubTokenHint")}
                      </div>
                    ) : undefined}
                    {
                      <For
                        each={remoteProjects()}
                        keyed={(project) => project.cloneUrl}
                        fallback={
                          <Show when={projectSearchResult()}>
                            <div class="new-session-page__menu-note new-session-page__empty">
                              {t("newSession.noAdditionalGithubProjects")}
                            </div>
                          </Show>
                        }
                      >
                        {(project) => {
                          const icon = <Icon name="github" />;
                          return (
                            <SessionMenuItem
                              item={{
                                value: `remote-project:${project().fullName}`,
                                label: project().fullName,
                                icon,
                                sub: project().description ?? t("newSession.cloneProject"),
                                checked:
                                  props.params.place.browser.remoteProject?.cloneUrl ===
                                  project().cloneUrl,
                                title: project().webUrl,
                                onSelect: () =>
                                  props.params.place.selectRemoteProject({
                                    identity: project().fullName,
                                    cloneUrl: project().cloneUrl,
                                    ...(project().defaultBranch
                                      ? { defaultBranch: project().defaultBranch }
                                      : {}),
                                  }),
                              }}
                              submitting={props.params.submitting || !view().projectAddAvailable}
                            />
                          );
                        }}
                      </For>
                    }
                  </Loading>
                </Errored>
              </>
            ) : undefined}
            {(props.nativeTerminal || props.params.place.browser.projects.length === 0) &&
            props.params.place.canWrite() &&
            !props.params.place.isAdmin() ? (
              <div class="new-session-page__menu-note">{t("newSession.projectsAdminHint")}</div>
            ) : undefined}
          </div>
          {}
          <Show when={props.params.place.canWrite()}>
            <div class="new-session-page__picker-foot">
              {view().browseNeedsAdmin ? (
                <openclaw-tooltip prop:content={t("newSession.browseRequiresAdminTooltip")}>
                  {browseButton()}
                </openclaw-tooltip>
              ) : (
                browseButton()
              )}
            </div>
          </Show>
        </div>
      )}
    </>
  );
}
