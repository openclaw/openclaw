import type { TranslationMap } from "../lib/types.ts";
import { registerNewSessionRuntimeEnglish } from "./en-new-session-runtime.ts";
import { en } from "./en.ts";

const runtime = registerNewSessionRuntimeEnglish.catalog.newSession;

// Session setup messages load with their consumers instead of every UI startup.
const enNewSessionSetup = {
  newSession: {
    incognitoPermissionDenied: "You don’t have permission to start an Incognito session.",
    fullAccessPermissionDenied: "You don’t have permission to turn on Full access.",
    openClawWorker: "Cloud device",
    deviceFolder: "Existing folder",
    deviceFolderOn: "Existing folder on {device}",
    deviceFolderModelUnsupported: "Not available with this model",
    deviceFolderDescription:
      "Work in place on the selected device. Files aren’t copied to this computer.",
    deviceFolderPath: "Absolute path on device",
    deviceFolderPathPlaceholder: "/path/to/existing/folder",
    deviceFolderUnavailable:
      "This device can’t use an existing folder right now. Check its connection and session hosting, or choose another workspace.",
    deviceFolderRuntimeUnsupported:
      "This model can’t work in an existing device folder. Choose an OpenClaw model or another workspace; your folder path is kept.",
    deviceFolderPathRequired:
      "Enter an absolute path to an existing folder on the selected device.",
    deviceFolderAttachmentsUnsupported:
      "Existing device folders can’t receive attachments. Remove them, or choose another workspace.",
    requiredWorkerHint: "Say what you’d like to work on.",
    requiredWorker: "Device",
    requiredWorkerUnavailable: runtime.requiredWorkerUnavailable,
    requiredWorkerChanged: runtime.requiredWorkerChanged,
    title: en.newSession.title,
    gateway: "This computer",
    cloudRuntimeUnsupported: "The {runtime} runtime doesn’t support cloud devices.",
    cloudProfileRuntimeUnsupported:
      "The {runtime} runtime can’t use this cloud device. Choose a compatible cloud device or run on this computer.",
    deviceRuntimeUnsupported: "This runtime doesn’t support paired devices",
    placementStartFailed: runtime.placementStartFailed,
    placementCreateFailed: "Couldn’t prepare session recovery. Your draft has been kept.",
    placementStillStarting: runtime.placementStillStarting,
    placementCompletionUnconfirmed: runtime.placementCompletionUnconfirmed,
    placementReloadBlocked: en.newSession.placementReloadBlocked,
    placementCancelled: runtime.placementCancelled,
    discardUnsavedAndReload: en.newSession.discardUnsavedAndReload,
    yourDevices: "Your devices",
    cloud: runtime.cloud,
    hosted: "Hosted workspaces",
    hostedWorkspace: "Hosted workspace",
    hostedHint: "Runs in the provider’s workspace. Files aren’t copied to this computer.",
    hostedUnavailable:
      "This hosted workspace isn’t available. Check its setup or choose another workspace.",
    hostModelRequired:
      "Choose a model with an available local runtime before selecting a device or cloud worker.",
    hostedSetup: "Agents API setup",
    hostedSetupHint:
      "Requires the enabled Agents API plugin, a compatible API-key model, and a hosted environment. ChatGPT subscriptions are not supported.",
    machine: "Device size",
    operatingSystem: "Operating system",
    browse: "Browse folders",
    checkingGit: "Checking Git availability…",
    folderRequiresScope:
      "You need admin access to check Git for this folder. Ask an admin for access.",
    folderRequiresWrite:
      "You need write access to check Git for this folder. Ask an admin for access.",
    folderRequiresRead:
      "You need read access to check Git for this folder. Ask an admin for access.",
    gitCheckAccessDenied:
      "You don’t have permission to check Git for this folder. Ask an admin for access.",
    gitCheckUnavailable: "Couldn’t verify Git for this folder. Try again.",
    starting: runtime.starting,
    tryAgain: "Try again",
    followUps: "Follow-up messages",
    followUpCommandsUnavailable: runtime.followUpCommandsUnavailable,
    followUpReloadBlocked: runtime.followUpReloadBlocked,
    followUpsPaused: runtime.followUpsPaused,
    followUpsAdmissionFailed: runtime.followUpsAdmissionFailed,
    retrySetup: runtime.retrySetup,
    createFailed: runtime.createFailed,
    checkoutCurrentNote: "Works in the selected folder on its current branch.",
    preferenceSaveUnconfirmed: runtime.preferenceSaveUnconfirmed,
    worktreeNameClearUnconfirmed: runtime.worktreeNameClearUnconfirmed,
    agent: "Agent",
    agents: "Agents",
    where: "Where",
    gatewayNamed: "This computer · {name}",
    cloudWorker: "Cloud device · {profile}",
    cloudWorkerProvider: "Cloud provider: {provider}",
    cloudRecoveryUnavailable:
      "Cloud devices are unavailable because this connection doesn’t support session recovery. Reconnect or update the Gateway.",
    placementSyncsFolder: "Syncs {folder} to the selected device",
    placementClonesRepository:
      "Clones {folder} on the selected device. No checkout is created on this computer.",
    folder: "Folder",
    autoDevice: "Auto",
    neverConnected: "Never connected",
    offlineFor: "Offline for {duration}",
    lastSeen: "Last seen {time}",
    nodeUpdateRequired:
      "Update this device: run {updateCommand}, then reconnect. For a headless device, run {restartCommand}.",
    nodeCommandPendingApproval:
      "Ask an admin to approve the pending command request, or pick another device.",
    nodeCommandUndeclared:
      "Make the required command available on this device, then reconnect, or pick another device.",
    nodeCommandUnauthorized:
      "Ask an admin to allow the required command on this device, or pick another device.",
    capabilityCamera: "Camera",
    capabilityLocation: "Location",
    capabilityTalk: "Talk",
    capabilityScreenCapture: "Screen capture",
    capabilityCanvas: "Canvas",
    capabilityVoice: "Voice",
    environmentDisposable: "Disposable",
    environmentPersistent: "Persistent",
    registerProject: "Register as project",
    machineShape: "{cpu} vCPU · {memory} GB",
    machineCpu: "{cpu} vCPU",
    machineMemory: "{memory} GB",
    machineDefault: "Default",
    browseRequiresRead: "You need read access to browse folders. Ask an admin for access.",
    browseRequiresWrite:
      "You need write access to browse folders on this device. Ask an admin for access.",
    browseAccessDenied: "You don’t have permission to browse this folder. Ask an admin for access.",
    browseRequiresAdmin:
      "You need admin access to browse outside agent workspaces. Ask an admin for access.",
    browseRequiresAdminTooltip: "Only admins can browse outside agent workspaces.",
    connectMachine: "Connect a device",
    browserUp: "Parent folder",
    browserUse: "Use this folder",
    browserEmpty: "No subfolders yet.",
    browserNoMatches: "No folders match your search.",
    browserLoadFailed: "Couldn’t list that folder. Try again.",
    hiddenFolder: "Hidden folder",
    worktreeUnavailable: "The selected folder isn’t a Git checkout",
    worktreeBaseRef: "From",
    worktreeBranchesUnavailable: "Branch suggestions are unavailable. Enter a branch or commit.",
    worktreeName: "Name",
    worktreeNamePlaceholder: "From session title",
    worktreeBranchNote: "Creates branch {branch} in a separate checkout.",
    worktreeNameInvalid: "Use lowercase letters, digits, and dashes.",
    draft: "Draft",
    draftDescription: "Keep this session to yourself until you publish it",
    draftUnavailable:
      "Draft creation is disabled. Your message and attachments have been kept. Turn off Draft to create a Shared session, or ask an administrator to enable Draft creation.",
    messagePlaceholder: "Ask me anything, or hand me something to do",
    dictate: "Dictate",
    readingAttachment: "Reading attachment",
    start: "Start session",
    backgroundSend: "Background",
    created: "Session created",
    startInTerminal: "Start in terminal",
    nativeTerminalHint:
      "Starts the native CLI on the selected device using its own account and configuration. This doesn’t create an OpenClaw session.",
    nativeTerminalHintTooltip:
      "Opens the native CLI on the selected device with its own account and settings—not an OpenClaw session.",
    chooseNativeHost: "Choose a device for the native CLI",
    nativeHostsUnavailable:
      "No native CLI is available. Install it on this computer or connect a device with CLI access, then reconnect to the Gateway.",
    nativeTerminalPrompt: "What should the CLI agent do first? (optional)",
    terminalNodeFolder: "Existing absolute folder on this device",
    terminalAttachmentsUnsupported:
      "Remove attachments before starting a native CLI. Add files from the terminal after it opens.",
    createOutcomeUnknown:
      "The Gateway changed while this session was starting. Check recent sessions before starting this task again.",
    cliAgentsGroup: "CLI agents",
    cliAgentsUnavailable: "CLI agents unavailable",
    placementSetupInterrupted:
      "This session’s device setup was interrupted. Check recent sessions before starting this task again.",
    catalogUnavailable: "Couldn’t use this device or workspace. Refresh and try again.",
    placementNotReady: "The selected runner isn't ready yet. Try again in a moment.",
    nodeUnavailable: "The selected device is unavailable. Pick another place.",
    terminalCapabilityOverridesUnsupported:
      "Clear session capability overrides before starting in a terminal.",
    checkout: "Checkout",
    checkoutCurrent: "Current checkout",
    checkoutWorktree: "New worktree",
    checkoutWorktreeNamed: "Worktree · {name}",
    checkoutWorktreeFrom: "New worktree from {branch}",
    checkoutCloud: "Starting branch",
    checkoutCloudFrom: "From {branch}",
    checkoutRepository: "Remote checkout",
    checkoutRepositoryFrom: "Remote checkout from {branch}",
    checkoutRequiresWorktree: "Use an isolated worktree for this project and agent",
    checkoutCheckUnavailable: "Couldn’t check the checkout. Select the project again to retry.",
    checkoutProjectUnavailable: "This session can’t use this project.",
    checkoutProjectUnavailableAction:
      "This session can’t use this project. Choose another project or workspace.",
    checkoutRemoteLocked: "Paired and cloud devices use a worktree",
    local: "This computer",
    folderPlaceholder: "Agent workspace",
    localProjects: "Local projects",
    noLocalProjects: "No local projects registered",
    noLocalProjectMatches: "No local projects match",
    noSharedProjects: "No projects are shared with your role. Ask an admin to share one.",
    manageProjects: "Manage projects",
    noAdditionalGithubProjects: "No additional GitHub repositories",
    projectsAdminHint: "Admins can register projects from Browse folders",
    projectSearchPlaceholder: "Search projects or paste a Git URL",
    searchProjects: "Search projects",
    githubProjects: "GitHub",
    remoteCredentialHint: "Connect {source} in Settings to search repositories.",
    repositorySourceUnavailable:
      "This repository source is no longer available. Choose another repository.",
    repositorySourceLocalOnly:
      "This repository source runs on the Gateway only. Choose a local placement or another repository.",
    githubTokenHint:
      "No GitHub account is configured for the web app or Gateway. Only public GitHub results are shown.",
    cloneProject: "Clone",
    recentFolders: "Recent",
    what: "What",
    newWorkspace: "New workspace",
    newWorkspaceDescription: "Start without existing files. The agent uses its default workspace.",
    remoteSourceUnavailable:
      "This folder cannot provide a Git checkout. Select New workspace to start empty, or choose a repository.",
    environmentSearchPlaceholder: "Search devices",
    environmentSearchEmpty: "No devices match your search.",
    gatewayHost: "This computer",
    device: "Device",
    environmentDetails: "Show details for {name}",
    concurrentSessionsValue: "{used} of {total} session slots in use",
    autoDeviceChoose: "Any available device",
    manageCloudWorkers: "Manage cloud workers",
    persistentEnvironmentHint: "Reusable device",
    disposableEnvironmentHint: "Disposable device",
    sessionHostingAction: "Session hosting is disabled. Run these commands on the paired device:",
    updateAction: "This device needs an update. Run the following command:",
    reconnectAction: "Then reconnect the device. For a headless device, run:",
    runsOnGateway: "Runs on this computer",
    autoDeviceHint: "Chooses the least-busy connected device",
    autoDeviceHintEligible: "Chooses the first eligible connected device",
    restoringPreferences: "Restoring your last session setup…",
    savedProjectLookupFailed: "Your saved project didn’t load. Choose a workspace.",
    checkingPlace: "Checking the selected device…",
    agentsUnavailable:
      "No agents are available on this Gateway. Ask an admin to add one before starting a session.",
    loadingAgentDefaults: "Refreshing agent defaults…",
    agentDefaultsUnavailable: "Couldn’t refresh agent defaults. Reload to try again.",
    terminalHostUnavailable:
      "Native CLI unavailable on this device. Check that the CLI is installed and the device is connected with its fresh-start command approved, then try again.",
    terminalDisabled: "Enable CLI agents and terminals in Gateway settings to start a native CLI.",
    terminalPlacementUnsupported:
      "Native CLI sessions use a specific device. Reset this draft and choose a device for the native CLI.",
    terminalNeedsFolder: "Pick a folder before starting in a terminal.",
    noSessionHosts:
      "No devices have session hosting enabled. Connect a device with session hosting enabled, or enable it on a paired device.",
    deviceUnavailable: "Device unavailable. Reconnect it and try again.",
    environmentUnavailable: "Unavailable",
    sessionHostingDisabled:
      "Session hosting is disabled. On the paired device, run openclaw config set nodeHost.workerRuns.enabled true, then openclaw node install --force.",
    deviceCapacityUnavailable:
      "Device capacity is unavailable. Restart its session hosting and try again.",
    deviceNoSlots: "No session slots are available. Wait for a slot or pick another device.",
    connectMachineTitle: "Connect a device",
    connectMachineDescription: "Run this command on the device you want to connect.",
    connectMachineGenerating: "Creating a secure connection link…",
    connectMachineFailed: "Couldn’t create the device connection link. Try again.",
    connectMachineMissingUrl:
      "The Gateway didn’t return a connection link. Update it and try again.",
    connectMachineUnavailable: "Reconnect to create a connection link.",
    connectMachineTeamHint:
      "Installs a background service that connects this device to your team and can run agent sessions.",
    connectMachineCommandOnly: "Command access only (no agent sessions)",
    connectMachineInstalled: "Already have OpenClaw installed? Run this command:",
    connectMachineSingleUse: "This link is single-use and expires soon.",
    connectMachineSingleUseExpires: "This link is single-use and expires at {time}.",
    connectMachineFreshCode: "Create new code",
    connectMachineRefreshing: "Creating code…",
    connectMachineManageDevices: "Manage devices",
  },
} satisfies TranslationMap;

export const registerNewSessionSetupEnglish = Object.assign(
  () => {
    Object.assign(en.newSession, enNewSessionSetup.newSession);
  },
  { catalog: enNewSessionSetup },
);
