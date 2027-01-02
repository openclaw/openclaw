import type { TranslationMap } from "../lib/types.ts";
import { registerNewSessionRuntimeEnglish } from "./en-new-session-runtime.ts";
import { en } from "./en.ts";

const runtime = registerNewSessionRuntimeEnglish.catalog.newSession;

const enNewSessionSetup = {
  newSession: {
    incognitoPermissionDenied: "You need admin access to start an Incognito session.",
    fullAccessPermissionDenied: "Full access requires admin access.",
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
      "A session in an existing device folder can’t start with attachments. Remove them and start the session, then send images in the chat. Refer to other files by their path in the folder.",
    requiredWorkerHint: "Say what you’d like to work on.",
    requiredWorker: "Device",
    requiredWorkerUnavailable: runtime.requiredWorkerUnavailable,
    requiredWorkerChanged: runtime.requiredWorkerChanged,
    title: en.newSession.title,
    gateway: "This computer",
    cloudRuntimeUnsupported: "The {runtime} harness doesn’t support cloud devices.",
    cloudProfileRuntimeUnsupported:
      "The {runtime} runtime can’t use this cloud device. Choose a compatible cloud device or run on this computer.",
    cloudProfileWorkerInferenceUnsupported:
      "This cloud device runs models on the worker, which OpenClaw sessions no longer support. Ask an operator to switch it to Gateway inference, or choose another destination if one is available.",
    deviceRuntimeUnsupported: "This harness doesn’t support paired devices.",
    placementStartFailed: runtime.placementStartFailed,
    placementCreateFailed:
      "OpenClaw couldn’t prepare to start this session on a device. Your draft is still available.",
    placementStillStarting: runtime.placementStillStarting,
    placementCompletionUnconfirmed: runtime.placementCompletionUnconfirmed,
    placementStartOld: runtime.placementStartOld,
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
    hostModelRequired: "Choose a model that can run outside a hosted workspace to use this option.",
    permissionModeUnavailable:
      "{mode} isn’t available for {runtime}. Choose another model or permission mode.",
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
    starting: en.newSession.starting,
    tryAgain: "Try again",
    followUps: "Follow-up messages",
    followUpCommandsUnavailable: runtime.followUpCommandsUnavailable,
    followUpReloadBlocked: runtime.followUpReloadBlocked,
    followUpsPaused: en.newSession.followUpsPaused,
    followUpsAdmissionFailed: en.newSession.followUpsAdmissionFailed,
    retrySetup: runtime.retrySetup,
    createFailed: en.newSession.createFailed,
    checkoutCurrentNote: "Works in the selected folder on its current branch.",
    preferenceSaveUnconfirmed: en.newSession.preferenceSaveUnconfirmed,
    worktreeNameClearUnconfirmed: en.newSession.worktreeNameClearUnconfirmed,
    agent: "Agent",
    agents: "Agents",
    switchAgent: "Switch to {name}",
    where: "Where",
    gatewayNamed: "This computer · {name}",
    cloudWorker: "Cloud device · {profile}",
    cloudWorkerProvider: "Cloud provider: {provider}",
    cloudRecoveryUnavailable:
      "Cloud devices aren’t available on this connection because it doesn’t support session recovery.",
    placementSyncsFolder: "Syncs {folder} to the selected device",
    placementClonesRepository:
      "Clones {folder} on the selected device. No checkout is created on this computer.",
    folder: "Folder",
    autoDevice: "Auto",
    neverConnected: "Never connected",
    offlineFor: "Offline for {duration}",
    lastSeen: "Last seen {time}",
    nodeUpdateRequired:
      "Update this device: stop its node, run {updateCommand}, then start the node again.",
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
    browserLoadFailed: "Couldn’t show the folder’s contents. Enter the folder path again.",
    hiddenFolder: "Hidden folder",
    worktreeUnavailable: "A new worktree isn’t available for this workspace.",
    worktreeBaseRef: "From",
    worktreeBranchesUnavailable: "Branch suggestions are unavailable. Enter a branch or commit.",
    worktreeName: "Name",
    worktreeNamePlaceholder: "From session title",
    worktreeBranchNote: "Creates branch {branch} in a separate checkout.",
    worktreeNameInvalid:
      "Use 1–64 characters: a–z, 0–9, or hyphens. Start with a letter or number, or leave the name blank.",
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
      "No devices are listed for this CLI. Install it on the Gateway host or connect a device with CLI access, then reconnect to the Gateway.",
    nativeTerminalPrompt: "What should the CLI agent do first? (optional)",
    terminalAttachmentsUnsupported: "Remove any attached files to start in terminal.",
    createOutcomeUnknown:
      "The Gateway changed while this session was starting. Check recent sessions before starting this task again.",
    cliAgentsGroup: "CLI agents",
    cliAgentsUnavailable: "Couldn’t load CLI agents.",
    placementSetupInterrupted:
      "This session’s device setup was interrupted. Check recent sessions before starting this task again.",
    catalogUnavailable: "Couldn’t use this device or workspace. Refresh and try again.",
    placementNotReady: "The selected runner isn't ready yet. Try again in a moment.",
    nodeUnavailable: "Device unavailable. Choose where to start.",
    terminalCapabilityOverridesUnsupported:
      "You can’t start in a terminal with custom tool settings. Select Reset to clear them.",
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
    githubTokenHint:
      "No GitHub account is configured for the web app or Gateway. Only public GitHub results are shown.",
    cloneProject: "Clone",
    recentFolders: "Recent",
    what: "What",
    newWorkspace: "New workspace",
    newWorkspaceDescription: "Start without existing files. The agent uses its default workspace.",
    remoteSourceUnavailable:
      "OpenClaw can’t use this folder to start the session on a device. Choose New workspace to start without existing files, or pick a repository.",
    environmentSearchPlaceholder: "Search devices",
    environmentSearchEmpty: "No devices match your search.",
    gatewayHost: "This computer",
    device: "Device",
    environmentDetails: "Show details for {name}",
    concurrentSessionsValue: "{used} of {total} session slots in use",
    autoDeviceChoose: "Any available device",
    manageCloudWorkers: "Manage cloud workers",
    suggestedBackends: "Available to set up",
    persistentEnvironmentHint: "Reusable device",
    disposableEnvironmentHint: "Disposable device",
    sessionHostingAction: "Session hosting is disabled. Run these commands on the paired device:",
    updateAction:
      "This device needs an update. If its node runs as a service, run these in order, the last one even if the update fails:",
    updateNeeded: "This device needs an update.",
    updateOlder: "This device runs an older OpenClaw version than the Gateway.",
    updateDevice: "Update",
    updatePreparing: "Preparing the update…",
    updateWaiting: "Waiting for active work on this device to finish…",
    updateRestarting: "Restarting into {version}…",
    updateFailed: "Update failed: {reason}",
    updateInvestigate: "Investigate in a chat",
    updateInvestigatePrompt:
      "Updating {device} (node {nodeId}) to OpenClaw {version} failed. The device reported:\n\n> {reason}\n\nFind out why, fix it, and update the device. Check first that nothing is running on it, and tell me when it is connected again.",
    updateDone: "Updated to {version}",
    reconnectAction: "Installed with npx, running in a terminal, or using the OpenClaw app?",
    runsOnGateway: "Runs on this computer",
    autoDeviceHint: "Chooses the least-busy connected device",
    autoDeviceHintEligible: "Chooses the first eligible connected device",
    restoringPreferences: "Restoring your last session setup…",
    savedProjectLookupFailed: "Your saved project didn’t load. Choose a workspace.",
    checkingPlace: "Checking the selected device…",
    agentsUnavailable:
      "No agents are available on this Gateway. Ask an admin to add one before starting a session.",
    loadingAgentDefaults: "Refreshing agent defaults…",
    agentDefaultsUnavailable: "Couldn’t load the agent list. Reload this page to try again.",
    terminalHostUnavailable:
      "Native CLI unavailable on this device. Check that the CLI is installed and the device is connected with its fresh-start command approved, then try again.",
    terminalDisabled: "Enable CLI agents and terminals in Gateway settings to start a native CLI.",
    terminalPlacementUnsupported:
      "Native CLI sessions use a specific device. Reset this draft and choose a device for the native CLI.",
    terminalNeedsFolder: "Pick a folder before starting in a terminal.",
    noSessionHosts:
      "No devices have session hosting enabled. Connect a device with session hosting enabled, or enable it on a paired device.",
    deviceUnavailable: "This device isn’t connected. Reconnect it and try again.",
    environmentUnavailable: "Unavailable",
    sessionHostingDisabled:
      "Session hosting is disabled. On the paired device, run openclaw config set nodeHost.workerRuns.enabled true, then openclaw node install --force.",
    deviceCapacityUnavailable: "Session capacity unknown. Pick another device.",
    deviceNoSlots: "No session slots are available. Wait for a slot or pick another device.",
    connectMachineTitle: "Connect a device",
    connectMachineDescription: "Run this command on the device you want to connect.",
    connectMachineGenerating: "Creating a secure connection link…",
    connectMachineFailed: "Couldn’t create the device connection link. Try again.",
    connectMachineMissingUrl:
      "The Gateway didn’t return a connection link. Select Create new code to try again.",
    connectMachineUnavailable:
      "The Gateway is disconnected. Open Connect a device again once it reconnects.",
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
