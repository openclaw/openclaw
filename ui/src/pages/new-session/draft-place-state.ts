import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { FsListDirResult } from "../../../../packages/gateway-protocol/src/index.js";
import { hasOperatorAdminAccess, hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { findSelectableAgent, listSelectableAgents } from "../../lib/agents/display.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import * as catalog from "./catalog-target.ts";
import {
  canUseDeviceFolder,
  projectDevicePlacements,
  resolveSelectedDevicePlacement,
} from "./device-placement.ts";
import { DraftCloudMachineState } from "./draft-cloud-machine-state.ts";
import { DraftGatewayState } from "./draft-gateway-state.ts";
import type { DraftPlaceBrowser } from "./draft-place-browser.ts";
import type { DraftPlaceCallbacks, DraftPlaceSnapshot } from "./draft-place-contract.ts";
import {
  adoptDraftPlaceRestorePreference,
  canAdoptDraftPlaceDefaults,
  createDraftPlaceRestoreState,
  draftPlacePreferenceReady,
  markDraftPlaceProjectChoice,
  reconcileDraftPlacePreferredWhere,
  restoreDraftPlacePreferences,
  resolveDraftPlacePreferenceSelection,
} from "./draft-place-restore.ts";
import { DraftRepositoryStateOwner } from "./draft-repository-state.ts";
import type { PendingPlacementPlace } from "./draft-session-placement.ts";
import { DraftSuggestedCloudProfile } from "./draft-suggested-cloud-profile.ts";
import {
  selectDraftDevice,
  selectDraftDeviceFolder,
  selectDraftCloudProfile,
  selectDraftWorktree,
} from "./draft-target-actions.ts";
import { DraftRestoredFolderValidation } from "./folder-validation.ts";
import { newSessionSearch } from "./location.ts";
import { NewSessionModelControl } from "./model-control.ts";
import { isAbsolutePath } from "./path.ts";
import {
  resolveNewSessionFolderPreference,
  resolveNewSessionWhere,
  type NewSessionPreference,
} from "./preferences.ts";
import type { DraftRemoteProject } from "./project-chip.ts";

registerNewSessionSetupEnglish();

export class DraftPlaceState {
  private terminalHostIdValue = "gateway:local";
  private terminalHostInitialized = false;

  get terminalHostId(): string {
    return this.terminalHostIdValue;
  }

  get terminalOnNode(): boolean {
    return this.terminalHostIdValue.startsWith("node:");
  }

  selectTerminalHost(hostId: string) {
    if (this.read().submitting) {
      return;
    }
    this.terminalHostInitialized = true;
    if (hostId === this.terminalHostIdValue) {
      return;
    }
    this.terminalHostIdValue = hostId;
    this.folderValidation.cancel();
    this.browser.clearProjectSelection();
    this.repositoryState.reset();
    this.folderValue = this.terminalOnNode ? "" : this.workspacePath();
    this.selection.folderSelectedByUser = true;
    if (!this.terminalOnNode) {
      this.repositoryState.load();
    }
    this.callbacks.changed();
  }

  synchronizeTerminalHosts() {
    const hosts = this.read().data?.terminalHosts;
    if (this.terminalHostInitialized || !hosts?.length) {
      return;
    }
    this.selectTerminalHost(
      hosts.find((host) => host.hostId === this.terminalHostIdValue)?.hostId ?? hosts[0]!.hostId,
    );
  }
  readonly suggestedCloudProfile: DraftSuggestedCloudProfile;
  private agentIdValue = "";
  private folderValue = "";
  private deviceFolderValue: string | null = null;

  get deviceFolder(): SessionCreateParams["deviceFolder"] {
    return this.deviceFolderValue !== null && this.deviceId
      ? { deviceId: this.deviceId, path: this.deviceFolderValue }
      : undefined;
  }

  get deviceFolderAvailable(): boolean {
    return this.deviceFolderOffered && !this.deviceFolderRuntimeUnsupportedReason;
  }

  get deviceFolderRuntimeUnsupportedReason(): string | undefined {
    return this.devicePlacementRuntime()?.cloudPlacementExecutionMode !== "worker-turn"
      ? t("newSession.deviceFolderRuntimeUnsupported")
      : undefined;
  }

  get deviceFolderOffered(): boolean {
    return canUseDeviceFolder(this.deviceId, this.devices());
  }

  selectDeviceFolder(path: string) {
    selectDraftDeviceFolder(this.targetActions(), () => {
      this.deviceFolderValue = path;
    });
  }

  readonly cloudMachines = new DraftCloudMachineState();
  agentsHydrated = false;
  private agentSelectedByUser = false;
  private routeModelIntentActive = true;

  private readonly selection = createDraftPlaceRestoreState();
  readonly modelControl: NewSessionModelControl;
  readonly repositoryState: DraftRepositoryStateOwner;
  private readonly folderValidation: DraftRestoredFolderValidation;

  constructor(
    private readonly gateway: DraftGatewayState,
    readonly browser: DraftPlaceBrowser,
    private readonly read: () => DraftPlaceSnapshot,
    private readonly callbacks: DraftPlaceCallbacks,
  ) {
    this.suggestedCloudProfile = new DraftSuggestedCloudProfile(gateway, this, read, callbacks);
    this.folderValidation = new DraftRestoredFolderValidation(
      () => ({
        gateway: this.read().context?.gateway.snapshot,
        folder: this.folderValue,
        selectedByUser: this.selection.folderSelectedByUser,
        isAdmin: this.isAdmin(),
      }),
      {
        onApprovedRootsChange: callbacks.changed,
        onVerified: () => {
          this.callbacks.onClearError(t("newSession.browserLoadFailed"));
          this.repositoryState.load();
        },
        onMissing: () => {
          this.callbacks.onClearError(t("newSession.browserLoadFailed"));
          this.folderValue = this.workspacePath();
          this.repositoryState.rejectPreferredWorktree();
          this.persistPreference({ folder: this.folderValue, worktree: false });
          this.repositoryState.load();
        },
        onFailed: () => this.callbacks.onError(t("newSession.browserLoadFailed")),
      },
    );
    this.repositoryState = new DraftRepositoryStateOwner(
      () => ({
        agentId: this.agentIdValue,
        agents: this.agents(),
        remotePlacement: this.remotePlacement,
        selectedProject: this.browser.selectedProject(),
        remoteProject: this.browser.remoteProject,
        folder: this.folderValue,
        workspace: this.workspacePath(),
        workspaceGit: this.selectedAgent()?.workspaceGit === true,
        gateway: this.read().context?.gateway,
      }),
      {
        changed: callbacks.changed,
        persistPreference: (patch) => this.persistPreference(patch),
        capturePreferenceConsumption: (owner, expected) =>
          this.gateway.capturePreferenceConsumption(owner.agentId, owner.workspace, expected),
      },
    );
    this.modelControl = new NewSessionModelControl(
      callbacks.changed,
      (selection) => void this.gateway.persistModelPreference(this.agentIdValue, selection),
      (catalogId) =>
        this.read().context?.navigate("new-session", {
          search: newSessionSearch(this.agentIdValue, { catalogId }),
        }),
    );
  }

  get agentId(): string {
    return this.agentIdValue;
  }

  get folder(): string {
    return this.folderValue;
  }

  get hostedEnvironment() {
    return this.requiredPlacement || catalog.isTarget(this.read().data)
      ? undefined
      : this.modelControl.resolveAgentRuntime()?.workspaceEnvironment;
  }

  selectHostedEnvironment(runtimeId: string) {
    const snapshot = this.read();
    if (
      snapshot.submitting ||
      snapshot.pendingPlacementSessionKey ||
      !this.canWrite() ||
      this.requiredPlacement ||
      catalog.isTarget(snapshot.data)
    ) {
      return;
    }
    if (this.modelControl.selectHostedEnvironment(runtimeId)) {
      this.deviceFolderValue = null;
      this.suggestedCloudProfile.cancel();
      this.browser.close();
      this.callbacks.onError(null);
      this.callbacks.changed();
    }
  }

  get worktree(): boolean {
    return (
      !this.deviceFolder &&
      !this.hostedEnvironment &&
      (this.remotePlacement || this.repositoryState.worktree) &&
      !this.remoteRepository
    );
  }

  get currentCheckoutUnavailableReason(): string | undefined {
    return this.repositoryState.currentCheckoutUnavailableReason;
  }

  get checkoutVisible(): boolean {
    return (
      !this.deviceFolder &&
      !this.hostedEnvironment &&
      !this.freshWorkspace &&
      this.repositoryState.checkoutVisible(Boolean(this.browser.projectId))
    );
  }

  get freshWorkspace(): boolean {
    return (
      !this.deviceFolder &&
      (this.requiredPlacement || (this.remotePlacement && this.selection.freshWorkspace))
    );
  }

  get remoteRepository(): SessionCreateParams["repository"] {
    return this.requiredPlacement || this.deviceFolder
      ? undefined
      : this.repositoryState.remoteRepository;
  }

  get worktreeName(): string {
    return this.freshWorkspace ? "" : this.repositoryState.worktreeName;
  }

  get baseRef(): string {
    return this.freshWorkspace ? "" : this.repositoryState.baseRef;
  }

  get repository() {
    return this.repositoryState.repository;
  }

  get deviceId(): string {
    return this.requiredPlacement || this.hostedEnvironment ? "" : this.selection.deviceId;
  }

  get autoDevice(): boolean {
    return !this.requiredPlacement && !this.hostedEnvironment && this.selection.autoDevice;
  }

  get remotePlacement(): boolean {
    return Boolean(
      this.requiredPlacement ||
      (!this.hostedEnvironment &&
        (this.selection.deviceId || this.selection.autoDevice || this.selection.cloudProfileId)),
    );
  }

  get requiredPlacement(): boolean {
    return DraftGatewayState.requiredPlacement(this.gateway, this.read().data);
  }

  get cloudProfileId(): string {
    return this.requiredPlacement
      ? this.gateway.requiredProfile!
      : this.hostedEnvironment
        ? ""
        : this.selection.cloudProfileId;
  }

  get cloudSelection() {
    return this.requiredPlacement
      ? { os: "", machineClass: "" }
      : this.cloudMachines.selection(this.selection.cloudProfileId, this.gateway.cloudProfiles);
  }

  preferenceSelection(): NewSessionPreference {
    return resolveDraftPlacePreferenceSelection(
      this.selection,
      this.browser,
      this.repositoryState,
      this.workspacePath(),
      this.folderValue,
    );
  }

  get savedProjectLookupFailed(): boolean {
    const { preferredProjectRestore, preferredRemoteProjectRestore } = this.selection;
    return (
      Boolean(preferredProjectRestore || preferredRemoteProjectRestore) &&
      !this.browser.projectsReady &&
      !this.browser.projectsLoading &&
      this.browser.projectCatalogError != null
    );
  }

  get placementPreferenceReady(): boolean {
    return (
      Boolean(this.deviceFolder) ||
      Boolean(this.hostedEnvironment) ||
      draftPlacePreferenceReady(
        this.selection,
        this.freshWorkspace || this.repositoryState.preferenceReady,
        this.browser.projectsLoading || this.browser.projectsReady,
        this.requiredPlacement,
      )
    );
  }

  adoptGroupDefaults() {
    if (
      this.read().data?.groupStatus !== "resolved" ||
      !canAdoptDraftPlaceDefaults(this.selection, this.repositoryState)
    ) {
      return;
    }
    this.adoptAgentDefaults({ preserveSelectedAgent: true });
  }

  agents() {
    return listSelectableAgents(this.read().context?.agents.state.agentsList?.agents ?? []);
  }

  selectedAgent() {
    const agents = this.read().context?.agents.state.agentsList?.agents ?? [];
    return findSelectableAgent(agents, this.agentIdValue);
  }

  devicePlacementRuntime() {
    return this.modelControl.resolveAgentRuntime({
      agent: this.selectedAgent(),
      context: this.read().context,
    });
  }

  devices() {
    return projectDevicePlacements(
      this.gateway.environments,
      this.devicePlacementRuntime()?.devicePlacement,
      this.gateway.deviceCatalogDisabledReason,
    );
  }

  devicePlacement() {
    return resolveSelectedDevicePlacement(this.devices(), this.gateway.environments, this);
  }

  isAdmin(): boolean {
    return hasOperatorAdminAccess(this.read().context?.gateway.snapshot.hello?.auth ?? null);
  }

  canWrite(): boolean {
    return hasOperatorWriteAccess(this.read().context?.gateway.snapshot.hello?.auth ?? null);
  }

  workspacePath(): string {
    return normalizeOptionalString(this.selectedAgent()?.workspace) ?? "";
  }

  knownWorkspaceRoots(): string[] {
    return this.folderValidation.knownWorkspaceRoots(this.workspacePath());
  }

  recordGatewayApprovedListing(listing: FsListDirResult) {
    this.folderValidation.recordApprovedListing(listing);
  }

  folderSubmissionBlocked(): boolean {
    if (this.deviceFolder) {
      return !this.deviceFolderAvailable || !isAbsolutePath(this.deviceFolder.path.trim());
    }
    if (this.hostedEnvironment || this.freshWorkspace) {
      return false;
    }
    if (this.browser.projectId || this.browser.remoteProject) {
      return (
        !this.browser.remoteProject &&
        (!this.browser.selectedProject() || this.repositoryState.checkoutSubmissionBlocked)
      );
    }
    return this.folderValidation.blocked;
  }

  adoptAgentDefaults(
    options: { preserveSelectedAgent?: boolean; preserveSelectedFolder?: boolean } = {},
  ) {
    const snapshot = this.read();
    const agents = this.agents();
    const configuredDefault = snapshot.context?.agents.state.agentsList?.defaultId;
    const fallback = agents.some((agent) => agent.id === configuredDefault)
      ? (configuredDefault ?? "")
      : (agents[0]?.id ?? "");
    const keepSelectedAgent =
      options.preserveSelectedAgent && this.agentSelectedByUser && Boolean(this.selectedAgent());
    if (!keepSelectedAgent) {
      this.agentIdValue = catalog.resolveAgentId(snapshot.data, agents, fallback);
      this.agentSelectedByUser = false;
    }
    if (catalog.isTarget(snapshot.data) && this.terminalOnNode) {
      this.callbacks.changed();
      return;
    }
    const preference = this.agentIdValue ? this.gateway.readPreference(this.agentIdValue) : null;
    const keepSelectedFolder =
      options.preserveSelectedFolder && this.selection.folderSelectedByUser;
    if (!keepSelectedFolder && !snapshot.pendingPlacementSessionKey) {
      const workspace = this.workspacePath();
      const savedFolder = resolveNewSessionFolderPreference(preference, workspace);
      const groupTarget = Boolean(snapshot.data?.group);
      const groupFolder = snapshot.data?.groupCwd ?? "";
      const groupWorktree = snapshot.data?.groupWorktree === true;
      this.folderValue = groupTarget ? groupFolder || workspace : savedFolder.folder;
      if (!this.selection.projectSelectedByUser) {
        this.selection.freshWorkspace = !groupTarget && savedFolder.freshWorkspace;
      }
      this.selection.folderSelectedByUser = false;
      this.repositoryState.adoptPreference(groupTarget ? { worktree: groupWorktree } : preference);
      adoptDraftPlaceRestorePreference(
        this.selection,
        preference,
        groupTarget,
        catalog.isTarget(snapshot.data),
      );
      if (savedFolder.workspaceMoved && !groupTarget) {
        this.persistPreference({ folder: workspace });
      }
    }
    if (keepSelectedFolder && !snapshot.pendingPlacementSessionKey && this.agentIdValue) {
      this.persistPreference({ folder: this.folderValue, worktree: this.worktree });
    }
    this.modelControl.load(snapshot.context, this.agentIdValue, !catalog.isTarget(snapshot.data), {
      agent: this.selectedAgent(),
      preference,
      configuredDefaults: this.requiredPlacement,
      initialModel: this.routeModelIntentActive
        ? catalog.requestedModelForAgent(snapshot.data, this.agentIdValue)
        : undefined,
    });
    if (this.selection.preferredProjectRestore) {
      this.folderValidation.cancel();
    } else if (
      !this.selection.folderSelectedByUser &&
      this.folderValue !== this.workspacePath() &&
      !snapshot.pendingPlacementSessionKey
    ) {
      this.folderValidation.validate(this.folderValue);
    } else {
      this.folderValidation.cancel();
      this.repositoryState.synchronize();
    }
    this.callbacks.changed();
  }

  private resetPlaceSelection() {
    this.deviceFolderValue = null;
    this.suggestedCloudProfile.cancel();
    this.folderValidation.reset();
    Object.assign(this.selection, createDraftPlaceRestoreState());
    this.repositoryState.reset();
  }

  resetDraft() {
    this.routeModelIntentActive = true;
    this.terminalHostIdValue = "gateway:local";
    this.terminalHostInitialized = false;
    this.agentSelectedByUser = false;
    this.folderValue = "";
    this.browser.clearProjectSelection();
    this.resetPlaceSelection();
    this.browser.resetProjectSearch();
    this.modelControl.reset();
    this.cloudMachines.clear();
    this.callbacks.changed();
  }

  invalidateGatewayDiscovery(resetHostSelection: boolean) {
    this.suggestedCloudProfile.cancel();
    this.repositoryState.invalidate();
    this.agentsHydrated = false;
    this.modelControl.invalidate(resetHostSelection);
    this.browser.close();
    this.folderValidation.reset();
    this.browser.resetProjectSearch();
    this.browser.resetProjects(resetHostSelection);
    if (resetHostSelection) {
      this.agentIdValue = "";
      this.agentSelectedByUser = false;
      this.folderValue = "";
      this.resetPlaceSelection();
      this.cloudMachines.clear();
    }
    this.callbacks.changed();
  }

  applyPendingPlacement(params: PendingPlacementPlace) {
    this.agentIdValue = params.agentId;
    this.selection.deviceId = params.deviceId ?? "";
    this.selection.autoDevice = params.autoDevice === true;
    this.selection.cloudProfileId = params.profileId;
    this.cloudMachines.applyPending(params.profileId, params.machineClass, params.os);
    this.folderValue = params.cwd ?? "";
    this.deviceFolderValue = params.deviceFolder?.path ?? null;
    this.selection.freshWorkspace = params.worktreeSource === "empty";
    if (this.selection.freshWorkspace) {
      this.browser.clearProjectSelection();
    }
    if (params.repository) {
      this.browser.selectProject({
        kind: "remote",
        project: { identity: params.repository.url, cloneUrl: params.repository.url },
      });
      this.repositoryState.setDetail("baseRef", params.repository.ref ?? "", false);
      this.repositoryState.load();
    }
    this.callbacks.changed();
  }

  clearCloudProfile() {
    this.selection.cloudProfileId = "";
    this.browser.close();
    this.callbacks.changed();
  }

  clearProjectSelection() {
    if (this.browser.projectId || this.browser.remoteProject) {
      this.repositoryState.clearDetails(true);
    }
    this.browser.clearProjectSelection();
    markDraftPlaceProjectChoice(this.selection, true);
    this.persistPreference({
      projectId: "",
      remoteProject: null,
      defaultRepositoryOptOut: true,
    });
    this.repositoryState.load();
    this.callbacks.changed();
  }

  selectAgentId(agentId: string) {
    const snapshot = this.read();
    if (
      snapshot.submitting ||
      snapshot.pendingPlacementSessionKey ||
      catalog.isTarget(snapshot.data)
    ) {
      return;
    }
    if (normalizeAgentId(agentId) === normalizeAgentId(this.agentIdValue)) {
      return;
    }
    this.agentIdValue = normalizeAgentId(agentId);
    this.routeModelIntentActive = false;
    this.modelControl.reset();
    this.callbacks.onError(null);
    this.agentSelectedByUser = true;
    this.browser.clearProjectSelection();
    this.resetPlaceSelection();
    this.browser.close();
    this.adoptAgentDefaults({ preserveSelectedAgent: true });
  }

  applyFolder(folder: string) {
    const snapshot = this.read();
    if (snapshot.submitting || snapshot.pendingPlacementSessionKey) {
      return;
    }
    this.deviceFolderValue = null;
    this.browser.clearProjectSelection();
    this.folderValidation.cancel();
    this.callbacks.onError(null);
    this.folderValue = folder.trim();
    this.selection.freshWorkspace = false;
    this.selection.folderSelectedByUser = true;
    markDraftPlaceProjectChoice(this.selection, true);
    if (catalog.isTarget(snapshot.data) && this.terminalOnNode) {
      this.callbacks.changed();
      return;
    }
    this.repositoryState.selectWorktree(false);
    if (this.agentsHydrated) {
      this.persistPreference({
        folder: this.folderValue,
        projectId: "",
        remoteProject: null,
        defaultRepositoryOptOut: true,
        worktree: this.worktree,
        freshWorkspace: false,
      });
    }
    this.repositoryState.load();
  }

  selectNewWorkspace() {
    const snapshot = this.read();
    if (snapshot.submitting || snapshot.pendingPlacementSessionKey || !this.remotePlacement) {
      return;
    }
    this.folderValidation.cancel();
    this.browser.clearProjectSelection();
    this.browser.resetProjectSearch();
    this.callbacks.onError(null);
    this.deviceFolderValue = null;
    this.folderValue = this.workspacePath();
    this.selection.folderSelectedByUser = true;
    markDraftPlaceProjectChoice(this.selection, true);
    this.selection.freshWorkspace = true;
    this.repositoryState.selectWorktree(false);
    this.persistPreference({
      folder: this.folderValue,
      projectId: "",
      remoteProject: null,
      defaultRepositoryOptOut: true,
      worktree: true,
      freshWorkspace: true,
    });
    this.browser.close();
    this.callbacks.changed();
  }

  selectProjectId(projectId: string) {
    const project = this.browser.projects.find((candidate) => candidate.id === projectId);
    if (!project) {
      return;
    }
    this.selectProject({ kind: "local", project });
  }

  selectRemoteProject(project: DraftRemoteProject) {
    this.selectProject({ kind: "remote", project });
  }

  private selectProject(selection: Parameters<DraftPlaceBrowser["selectProject"]>[0]) {
    const snapshot = this.read();
    if (snapshot.submitting || snapshot.pendingPlacementSessionKey) {
      return;
    }
    this.deviceFolderValue = null;
    this.browser.selectProject(selection);
    this.selection.freshWorkspace = false;
    this.folderValidation.cancel();
    this.browser.resetProjectSearch();
    this.callbacks.onError(null);
    this.selection.folderSelectedByUser = false;
    markDraftPlaceProjectChoice(this.selection, false);
    this.repositoryState.clearDetails(true);
    this.persistPreference({
      projectId: selection.kind === "local" ? selection.project.id : "",
      remoteProject: selection.kind === "remote" ? selection.project : null,
      defaultRepositoryOptOut: false,
      ...(selection.kind === "local" ? { where: resolveNewSessionWhere(this) } : {}),
      worktree: this.worktree,
      ...(selection.kind === "local" ? { worktreeName: "" } : {}),
      freshWorkspace: false,
    });
    if (selection.kind === "remote" && selection.project.defaultBranch) {
      this.repositoryState.setDetail("baseRef", selection.project.defaultBranch, false);
    }
    this.repositoryState.load();
    this.browser.close();
  }

  private targetActions() {
    return {
      place: this,
      read: this.read,
      selection: this.selection,
      callbacks: this.callbacks,
      folderValidation: this.folderValidation,
      repositoryState: this.repositoryState,
      browser: this.browser,
      modelControl: this.modelControl,
      persistPreference: (patch: Parameters<DraftGatewayState["persistPreference"]>[2]) =>
        this.persistPreference(patch),
      clearDeviceFolder: () => {
        this.deviceFolderValue = null;
      },
    };
  }

  selectDevice(deviceId: string, autoDevice = false) {
    selectDraftDevice(this.targetActions(), deviceId, autoDevice);
  }

  selectCloudProfile(profileId: string) {
    selectDraftCloudProfile(this.targetActions(), profileId);
  }

  selectWorktree(value: boolean) {
    selectDraftWorktree(this.targetActions(), value);
  }

  setBaseRef(baseRef: string) {
    this.repositoryState.setDetail("baseRef", baseRef, this.read().submitting);
  }

  setWorktreeName(worktreeName: string) {
    this.repositoryState.setDetail("worktreeName", worktreeName, this.read().submitting);
  }

  captureSubmittedWorktreeName(
    params: Parameters<DraftRepositoryStateOwner["captureSubmittedName"]>[0],
    agentId: string,
    recovered = false,
  ) {
    return this.repositoryState.captureSubmittedName(params, { agentId, recovered });
  }

  finishMissingDeviceRecovery() {
    this.selection.recoveredMissingDevice = false;
  }

  synchronizeDraftDestination(hasContent: boolean) {
    if (!hasContent || (this.agentsHydrated && !this.gateway.preferenceLoading)) {
      this.selection.keepDraftDestination = hasContent;
    }
  }

  reconcileExternalPreferences(hasPrompt = false, paletteSelection?: NewSessionPreference) {
    const snapshot = this.read();
    if (
      snapshot.submitting ||
      snapshot.pendingPlacementSessionKey ||
      this.selection.whereSelectedByUser ||
      !this.agentIdValue ||
      catalog.isTarget(snapshot.data) ||
      snapshot.data?.group
    ) {
      return false;
    }
    const where = (paletteSelection ?? this.gateway.readPreference(this.agentIdValue))?.where;
    const previousDeviceId = this.selection.deviceId;
    const restoringDevice = this.selection.preferredWhereRestore?.kind === "device";
    if (hasPrompt && where?.kind === "local" && (previousDeviceId || restoringDevice)) {
      void this.gateway.inventory.refresh();
      return false;
    }
    if (hasPrompt && !(where?.kind === "device" && restoringDevice)) {
      return false;
    }
    if (
      !previousDeviceId &&
      !restoringDevice &&
      !this.selection.recoveredMissingDevice &&
      where?.kind !== "device"
    ) {
      return false;
    }
    if (!reconcileDraftPlacePreferredWhere(this.selection, where)) {
      return false;
    }
    if (this.selection.deviceId !== previousDeviceId) {
      this.deviceFolderValue = null;
    }
    this.repositoryState.synchronize();
    this.restorePreferenceSelections();
    this.callbacks.changed();
    return true;
  }

  restorePreferenceSelections() {
    if (this.hostedEnvironment) {
      return;
    }
    const { deviceId, whereSelectedByUser, preferredWhereRestore } = this.selection;
    if (deviceId && !whereSelectedByUser && !preferredWhereRestore) {
      const snapshot = this.read();
      if (
        !snapshot.submitting &&
        !snapshot.pendingPlacementSessionKey &&
        this.gateway.inventory.verifyMissingDevice(deviceId) === "deleted"
      ) {
        this.selection.preferredWhereRestore = { kind: "device", id: deviceId };
      }
    }
    restoreDraftPlacePreferences({
      state: this.selection,
      browser: this.browser,
      gateway: this.gateway,
      where: resolveNewSessionWhere(this),
      modelControl: this.modelControl,
      repositoryState: this.repositoryState,
      isAdmin: () => this.isAdmin(),
      persistPreference: (patch) => this.persistPreference(patch),
      onDeviceChanged: () => {
        this.deviceFolderValue = null;
      },
      changed: this.callbacks.changed,
      requiredPlacement: this.requiredPlacement,
      loadConfiguredDefaults: (configuredDefaults) => {
        this.modelControl.load(
          this.read().context,
          this.agentId,
          !catalog.isTarget(this.read().data),
          {
            agent: this.selectedAgent(),
            preference: this.gateway.readPreference(this.agentId),
            configuredDefaults,
          },
        );
      },
    });
    this.repositoryState.synchronizeProjectCheckout();
  }

  browseAvailable(): boolean {
    return (
      this.gateway.connected &&
      (this.isAdmin() || (this.canWrite() && Boolean(this.workspacePath())))
    );
  }

  worktreeAvailable(): boolean {
    return !this.hostedEnvironment && this.repositoryState.available();
  }

  private persistPreference(patch: Parameters<DraftGatewayState["persistPreference"]>[2]) {
    void this.gateway.persistPreference(this.agentIdValue, this.workspacePath(), patch);
  }
}
