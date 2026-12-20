import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enPluginManagement = {
  pluginUi: {
    actionSessionUnavailable: "This session is no longer available. Reopen the session menu.",
    actionInactiveSession: "This plugin action is no longer active. Reopen the session menu.",
    actionInactiveView: "This plugin action is no longer active. Try again from the current view.",
    actionUnavailableSession:
      "This plugin action is currently unavailable. Reopen the session menu.",
    actionUnavailableView:
      "This plugin action is currently unavailable. Try again from the current view.",
    activationTimedOut:
      "The plugin’s interface took too long to load. Check the plugin and select Retry.",
    settingsTimedOut:
      "This part of the plugin took too long to load. Reload the page to try again.",
    settingsLoadFailed: "Couldn’t show this part of the plugin. Reload the page to try again.",
    sessionRecentMessages: "Recent messages",
    sessionHistoryUnavailable: "Couldn’t load session history. Try again.",
    sessionHistoryEmpty: "No recent messages yet.",
    customize: "Customize UI",
    selectionScope: "Choose views for this browser window. Built-in views are always available.",
    builtin: "Built-in view",
    keepView: "Keep on reload",
    keepViewFor: "Keep on reload for {surface}",
    viewKept: "Your choice takes priority over plugin defaults on reload.",
    retryView: en.pluginUi.retryView,
    inlineLoading: en.pluginUi.inlineLoading,
    inlineUnavailable: en.pluginUi.inlineUnavailable,
    reload: "Reload plugin UI",
    dashboardTitle: en.pluginUi.dashboardTitle,
    dashboardEmpty: "This session has no dashboard widgets yet.",
    customPluginsDisabled: en.pluginUi.customPluginsDisabled,
    customPluginsEnableHint: en.pluginUi.customPluginsEnableHint,
    surface: {
      "session-list": "Session list",
      composer: "Composer",
      workspace: "Workspace",
      transcript: "Chat",
      "tool-result": "Tool results",
    },
  },
  chat: {
    clawhub: {
      details: "Details",
      manage: "Manage",
      signIn: "Sign in",
      checking: "Checking installation",
      readyToInstall: "Ready to install",
      installing: "Installing",
      installFailed: "Installation failed",
      connectionCancelled: "Connection canceled",
      connectionExpired: "Sign-in session ended",
      connectionFailed: "Couldn’t finish sign-in",
      reopenAuthorization: "Reopen authorization",
      statusUnavailable: "Status unavailable",
      connecting: "Waiting for authorization",
      connected: "Signed in",
      disabled: "Disabled",
      permissionRequired: "Permission required",
      unavailable: "Not available to install",
    },
  },
  custodian: {
    pluginPromptSetup: "How do I set up {plugin}?",
    pluginHelpQuestion: "Explain {setting}",
    pluginHelpFailed: "Couldn’t prepare your question. Try Ask OpenClaw again.",
    pluginHelpUnset: "Not set",
    pluginHelpValue: "Current value: {value}",
    history: {
      button: "History",
      title: "Recent changes",
      description: "What changed on this system, newest first.",
      loading: "Loading recent changes…",
      empty: "No recorded changes yet.",
      requestFailed: "Couldn’t load recent changes. Try again.",
      loadMore: "Load more",
      loadingMore: "Loading more…",
      changedPaths: "Changed paths ({count})",
      invalidEdit: "OpenClaw couldn’t validate the settings at the time.",
      opaqueChange: "Formatting or comments changed without visible configuration path changes.",
      sources: {
        systemAgent: "system-agent",
        doctor: "doctor",
        settings: "settings",
        cli: "CLI",
        pluginInstall: "plugin install",
        manualEdit: "manual edit",
        unknown: "unknown",
      },
    },
  },
  pluginsPage: {
    auditClean: "Clean",
    auditReview: "Review",
    recommendedPrompts: {
      label: "Recommended prompts",
      enableTitle: "Enable {name} before opening chat?",
      installTitle: "Install {name} before opening chat?",
      activationWarning:
        "Activating a plugin can start background services, including screen capture or mail watchers, and replace your active memory provider. Review its settings first if needed. The prompt will open as an unsent draft.",
      enableContinue: "Enable and continue",
      installContinue: "Install and continue",
      lookupFailed:
        "Couldn’t load the published example. Reopen the example in ClawHub to try again.",
    },
    compatibilityDeprecatedDated:
      "Uses older OpenClaw APIs. Migration date: {date}. Check for a plugin update.",
    compatibilityDeprecatedUndated: "Uses older OpenClaw APIs. Check for a plugin update.",
    compatibilityDetails: "Details",
    compatibilityApis: "APIs to update",
    installProgress: {
      title: "Installation progress",
      stopped: "Installation stopped",
      rejected: {
        title: "Plugin not installed",
        recovery:
          "This attempt didn’t install the plugin. Check the reported problem before trying again.",
      },
      saved: {
        title: "Installation saved",
        recovery:
          "The installation was saved. Resolve the reported issue before reloading the plugin; do not install it again.",
      },
      unknown: {
        title: "Installation status unknown",
        recovery:
          "The Gateway did not confirm the installation outcome. Reconnect and check installed plugins before trying again.",
      },
      retry: {
        title: "Couldn’t install the plugin",
        recovery: "Another plugin or settings change is in progress. Try again when it finishes.",
      },
      details: "Failure details",
      viewStatus: "View status",
      failure: "Couldn’t install the plugin",
      resolve: {
        started: "Finding package…",
        completed: "Package resolved",
        failed: "Couldn’t find the package. Check its name and try again.",
      },
      download: {
        started: "Downloading plugin…",
        completed: "Plugin downloaded",
        failed: "Couldn’t download the plugin. Try again.",
      },
      extract: {
        started: "Extracting archive…",
        completed: "Archive extracted",
        failed: "Couldn’t extract the archive. Check the package and try again.",
      },
      files: {
        started: "Preparing plugin files…",
        completed: "Plugin files prepared",
        failed: "Couldn’t prepare the plugin files. Check the installation details.",
      },
      dependencies: {
        started: "Installing plugin dependencies…",
        completed: "Plugin dependencies installed",
        failed: "Couldn’t install the packages this plugin needs.",
      },
      runtime: {
        started: "Applying plugin…",
        completed: "Plugin applied to Gateway",
        failed: "Couldn’t apply the plugin. Check the installation details.",
      },
    },
    editor: {
      search: "Search settings",
      navigation: "Settings sections",
      other: "Other",
      noMatches: "No settings match your search.",
      empty: "This plugin has no configurable settings.",
      permissions: "Permissions",
      actions: "Actions for {name}",
      reset: "Reset value",
      ask: "Ask OpenClaw",
    },
    credentials: {
      stored: "••••••••",
      replace: "Enter a new key to replace the stored credential.",
      reveal: "Show API key",
      hide: "Hide API key",
      signup: "Get an API key",
      useReference: "Use a secret reference",
      editReference: "Edit reference",
      viewSource: "View source",
      fromSource: "From {source}",
      environment: "From environment · {name}",
      referenceTitle: "Secret reference",
      referenceHelp:
        "Choose where this credential is stored. Saving changes the reference only; it does not rotate or test the secret.",
      environmentHelp:
        "This credential comes from {name} in the Gateway environment. Change that environment variable at its source. Its value is never shown here.",
      source: "Source",
      provider: "Provider",
      defaultProvider: "Default for this source",
      enterProvider: "Enter another provider…",
      customProvider: "Custom provider alias",
      identifier: "Identifier",
      sources: {
        env: "Environment",
        file: "File",
        exec: "Command provider",
        store: "Secret store",
      },
      help: {
        env: "Use the environment variable name, for example SEARCH_API_KEY.",
        file: "Use a JSON pointer such as /search/apiKey, or value for a single-value file provider.",
        exec: "Use the identifier accepted by the configured command provider, such as team/search-key.",
        store: "Use the stored secret name, for example SEARCH_API_KEY.",
      },
      errors: {
        stale: { title: "Secret reference changed" },
        inspect: {
          title: "Secret reference unavailable",
          description: "OpenClaw couldn’t read the reference for this credential.",
        },
      },
      unresolved:
        "This reference is currently unresolved. The configured source must provide the secret before the plugin can use it.",
      invalidStored:
        "OpenClaw can’t use the saved value. Enter a new value or use a secret reference.",
      stale: "Configuration changed. Reload this reference before editing it.",
      saveFailed: "OpenClaw couldn’t confirm the save. Your draft is still here.",
      referenceSaveRejected: {
        title: "The Gateway rejected the save.",
        description: "Your draft is still here. Check the reference settings or cancel.",
      },
      referenceSaveDeferred: {
        title: "The reference was saved.",
        description: "The Gateway will apply it after the plugin’s current work finishes.",
      },
      referenceRecoveryBlocked: {
        title: "Settings recovery is required before you can save or discard this reference.",
        description: "Close this dialog to review the recovery instructions in Settings.",
      },
      referenceDiscardReadFailed: {
        title: "OpenClaw couldn’t reload the configuration.",
        description: "Your draft is still here. Try Cancel again.",
      },
    },
    detailCapabilities: "Capabilities",
    detailExtensions: "Extensions",
    uiCapabilities: {
      page: { name: "Pages", description: "Adds dedicated plugin pages." },
      navigation: { name: "Navigation", description: "Adds destinations to the app sidebar." },
      panel: { name: "Panels", description: "Adds panels you can open beside a conversation." },
      action: {
        name: "Actions",
        description: "Adds buttons or menu items in the composer, session header, or session menu.",
      },
      accessory: {
        name: "Session accessories",
        description: "Shows information or controls in the session header.",
      },
      widget: {
        name: "Dashboard widgets",
        description: "Adds widgets you can place on session dashboards.",
      },
      inline: {
        name: "Inline views",
        description: "Shows interactive plugin content within chat messages.",
      },
      replacement: {
        name: "Interface replacements",
        description:
          "Offers alternate app views. Choose them in Plugins → Advanced → Customize UI.",
      },
      "link-reader": {
        name: "Link previews",
        description: "Opens supported links in a plugin-provided reader.",
      },
    },
    capabilityFamilies: {
      speechProviders: { name: "Text to speech", description: "Turn text into spoken audio." },
      realtimeTranscriptionProviders: {
        name: "Live transcription",
        description: "Transcribe audio as it arrives.",
      },
      realtimeVoiceProviders: {
        name: "Realtime voice",
        description: "Support live voice conversations.",
      },
      mediaUnderstandingProviders: {
        name: "Media understanding",
        description: "Analyze supported media inputs.",
      },
      imageGenerationProviders: {
        name: "Image generation",
        description: "Create images from prompts and supported references.",
      },
      videoGenerationProviders: {
        name: "Video generation",
        description: "Create video with supported generation models.",
      },
      musicGenerationProviders: {
        name: "Music generation",
        description: "Create music with supported generation models.",
      },
      embeddingProviders: {
        name: "Embeddings",
        description: "Represent content for semantic search and retrieval.",
      },
      webSearchProviders: { name: "Web search", description: "Find information on the web." },
      webFetchProviders: { name: "Web fetching", description: "Read content from web pages." },
      webContentExtractors: {
        name: "Web content extraction",
        description: "Extract readable content from web pages.",
      },
      documentExtractors: {
        name: "Document extraction",
        description: "Extract content from supported documents.",
      },
      transcriptSourceProviders: {
        name: "Transcripts",
        description: "Capture or import transcripts from supported sources.",
      },
      migrationProviders: { name: "Migration", description: "Bring supported data into OpenClaw." },
    },
    breadcrumb: "Breadcrumb",
    settingsDescription: "Manage plugin settings and access.",
    settingsTabs: "Plugin settings sections",
    settingsInstalled: "Installed",
    advanced: "Advanced",
    advancedDescription:
      "Global plugin loading, allow and deny lists, and capability slot ownership.",
    searchInstalled: "Search installed plugins",
    noSettingsMatches: "No installed plugins match your search.",
    noInstalled: "No plugins installed yet.",
    connectToManage: "Reconnect to inspect plugins.",
    settingsUnavailableTitle: "Plugin settings unavailable",
    auth: {
      accounts: "Accounts",
      credentials: "Credentials",
      edit: "Edit",
      connected: "Connected",
      configured: "Configured",
      editCredential: "Edit {name}",
      connectAccount: "Sign in to {name}",
      signOut: "Sign out",
      signOutAccount: "Sign out of {name}",
      signOutConfirmTitle: "Sign out of {name}?",
      signOutUnavailable: "Couldn’t open sign-out. Your account is still signed in. Try again.",
      signOutConfirmMessage:
        "OpenClaw removes the saved sign-in for {name}. Its tools stop working until you sign in again.",
      configure: "Configure",
      configureCredential: "Configure {name}",
      connect: "Sign in",
      requestFailed: "Sign-in did not finish. Try signing in again.",
      sessionExpired:
        "This sign-in session is no longer available. Check the plugin’s connection status before signing in again.",
    },
    schemaUnavailable:
      "OpenClaw can’t show advanced plugin settings because it doesn’t know which fields to display.",
    pluginNotFound:
      "OpenClaw couldn’t find this plugin. Check the installed list in Settings → Plugins.",
    promptContextAccess: "Modify prompts",
    promptContextAccessDescription:
      "Allows this plugin to add or change the context and instructions sent to the model, which can influence its responses. Only allow this for plugins you trust.",
    conversationAccess: "Read conversation context",
    conversationAccessDescription: "Allows hooks to inspect conversation content.",
    version: "Version",
    uninstall: "Uninstall",
    hubTablistLabel: "Plugins sections",
    workshopTab: "Workshop",
    featuredTitle: "Featured",
    exploreTitle: "Explore plugins",
    loadingDiscovery: "Loading plugins…",
    discoveryOffline: "Reconnect to browse plugins from ClawHub.",
    discoveryDisconnectedTitle: "Plugin catalog unavailable",
    discoveryDisconnectedHint: "Results load when the Gateway reconnects.",
    noDiscoveryResults: "No plugins found.",
    noDiscoveryResultsHint: "Try a different search or choose another filter.",
    allDiscoveryInstalled: "Everything here is already installed.",
    allDiscoveryInstalledHint: "Installed plugins are listed under Installed.",
    searchPlugins: "Search plugins",
    intentAll: "All",
    intentTrending: "Trending",
    loadingCategories: "Loading plugin categories…",
    categoriesLabel: "Plugin categories",
    catalogDownloadsColumn: "Downloads",
    detailLoading: "Loading plugin details…",
    detailUpdated: "Updated",
    detailPublished: "Published",
    detailRepository: "Repository",
    detailDocumentation: "Documentation",
    detailCategories: "Categories",
    detailInstalledVersion: "Installed version",
    detailSettings: "Settings",
    detailTools: "Tools",
    toolBlockUnavailable:
      "OpenClaw couldn’t change this tool setting because it couldn’t read the list of blocked tools.",
    toolBlockHint:
      "Turn off a tool to block it for all agents. Turning it on does not override other tool rules.",
    allowTool: "Allow {name}",
    toolBlockedByRule: "Blocked by a global rule",
    toolDetails: "Details",
    toolDetailsFor: "Details for {name}",
    detailToolInputs: "Inputs",
    detailSecurity: "Security audit",
    detailSecurityAudit: "View security audit",
    detailSecurityAuditLink: "Audit",
    detailSecurityInfo: "ClawHub checks each release for vulnerabilities and agentic risk.",
    detailNoReadme: "This plugin does not include a README.",
    detailRequired: "Required",
    detailOptional: "Optional",
    detailApps: "Apps",
    mcpDetails: {
      transports: {
        "streamable-http": "Streamable HTTP",
        sse: "Server-sent events",
        stdio: "Standard I/O",
      },
      endpoint: "Endpoint",
      endpointRedacted: "Withheld because the endpoint may contain private connection details.",
      transport: "Transport",
      authentication: "Authentication",
      scope: "Requested permissions",
      appId: "App ID",
      unavailable: "Connection details are not included in this plugin’s catalog metadata.",
      auth: { oauth: "OAuth", "api-key": "API key", none: "Not specified" },
    },
    detailTabs: {
      readme: "Readme",
      skills: "Skills",
    },
    skillPreview: {
      unavailable: "Couldn’t read SKILL.md.",
      tooLarge: "SKILL.md is too large to preview.",
    },
    installed: en.pluginsPage.installed,
    pluginSettings: "Plugin settings",
    setupRequiredNotice: "Fill in the plugin’s required settings before turning it on.",
    viewAllInstalledPlugins: "View all",
    tryAgain: "Try again",
    loading: "Loading plugins…",
    categoryChannels: "Channels",
    categoryProviders: "Model providers",
    categoryTools: "Tools",
    remove: "Remove",
    removeConfirmTitle: "Remove {name}?",
    removeConfirmMessage:
      "This removes the plugin package and all of its entries. Active work using this plugin finishes before removal.",
    removeDefaultModelWarning:
      "Your default model, {model}, will stay selected but won’t be available after removal. Choose another model in Models first.",
    removeModelCheckUnavailable:
      "OpenClaw couldn’t check if your default model will still work after removal. Your saved selection won’t change. Select Choose another model to review it in Models.",
    chooseAnotherModel: "Choose another model",
    cancel: "Cancel",
    installSaved: "Installation of {name} was saved. {error}",
    installSavedNotApplied:
      "Installation of {name} was saved, but the Gateway has not applied it. {error} Fix the reported problem, then run openclaw plugins reload {name}.",
    runtimeFailurePhase: "Runtime phase: {phase}.",
    working: "Working…",
    optionalCapability: "Optional OpenClaw capability.",
    enabled: "Enabled",
    disabled: "Disabled",
    enabling: "Enabling",
    disabling: "Disabling",
    needsAttention: en.pluginsPage.needsAttention,
    needsSetup: "Needs setup",
    included: "Included",
    global: "Global",
    workspace: "Workspace",
    config: "Config",
    official: en.pluginsPage.official,
    community: "Community",
    install: en.pluginsPage.install,
    retryInstall: "Retry install",
    retryInstallNamed: "Retry install of {name}",
    viewInstallStatusNamed: "View status of {name} installation",
    installing: "Installing…",
    installNamed: "Install {name}",
    installDictation:
      "Install switches chat dictation to {provider}, replacing your current choice.",
    installDictationDownload:
      "Install downloads the model and runtime, activates them, and switches chat dictation to {provider}, replacing your current choice.",
    connectToChange: "Reconnect to change plugins.",
    adminRequired:
      "This browser doesn’t have admin access. Reconnect with admin access to change plugins.",
    adminAccessRequired: "You need admin access to change plugins.",
    changesDisabled: "Plugin changes are disabled.",
    configRefreshFailed: "Couldn’t refresh settings. Try again. {error}",
    continueInstall: "Continue installation",
    installAvailabilityChanged:
      "Plugin availability changed. Refresh the catalog to see its current state.",
    installDestinationChanged:
      "The connection or admin changed. Install the plugin again to request a new review.",
    installPausedByUpdate: "Paused while OpenClaw updates",
    installBlockedByUpdate:
      "OpenClaw is updating. Try installing the plugin when the update finishes.",
  },
} satisfies TranslationMap;

export const registerPluginManagementEnglish = Object.assign(
  () => {
    Object.assign(en.custodian, enPluginManagement.custodian);
    en.pluginsPage = enPluginManagement.pluginsPage;
    const { surface, ...labels } = enPluginManagement.pluginUi;
    Object.assign(en.pluginUi, labels);
    Object.assign(en.pluginUi.surface, surface);
    Object.assign(en.chat.clawhub, enPluginManagement.chat.clawhub);
  },
  { catalog: enPluginManagement },
);
