import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBaseHints } from "../../src/config/schema.hints.js";
import { PUBLIC_SESSION_COPY } from "../../src/shared/public-session-copy.ts";
import { configHintTranslationKey } from "../../ui/src/i18n/lib/config-hint-translation.ts";
import { registerAboutEnglish } from "../../ui/src/i18n/locales/en-about.ts";
import { registerAccessEnglish } from "../../ui/src/i18n/locales/en-access.ts";
import { registerActivityEnglish } from "../../ui/src/i18n/locales/en-activity.ts";
import { registerAgentCreationEnglish } from "../../ui/src/i18n/locales/en-agent-creation.ts";
import { registerAgentsHomeEnglish } from "../../ui/src/i18n/locales/en-agents-home.ts";
import { registerApprovalsEnglish } from "../../ui/src/i18n/locales/en-approvals.ts";
import { registerAppsEnglish } from "../../ui/src/i18n/locales/en-apps.ts";
import { registerAssistantContextEnglish } from "../../ui/src/i18n/locales/en-assistant-context.ts";
import { registerBoardDocumentEnglish } from "../../ui/src/i18n/locales/en-board-document.ts";
import { registerBoardWebsiteEnglish } from "../../ui/src/i18n/locales/en-board-website.ts";
import { registerBoardEnglish } from "../../ui/src/i18n/locales/en-board.ts";
import { registerBrowserEnglish } from "../../ui/src/i18n/locales/en-browser.ts";
import { registerChatAttachmentPreviewEnglish } from "../../ui/src/i18n/locales/en-chat-attachment-preview.ts";
import { registerChatCameraEnglish } from "../../ui/src/i18n/locales/en-chat-camera.ts";
import { registerChatCiEnglish } from "../../ui/src/i18n/locales/en-chat-ci.ts";
import { registerChatCommandResultsEnglish } from "../../ui/src/i18n/locales/en-chat-command-results.ts";
import { registerChatComposerMenuEnglish } from "../../ui/src/i18n/locales/en-chat-composer-menu.ts";
import { registerChatComposerEnglish } from "../../ui/src/i18n/locales/en-chat-composer.ts";
import { registerChatDetailsEnglish } from "../../ui/src/i18n/locales/en-chat-details.ts";
import { registerChatDictationEnglish } from "../../ui/src/i18n/locales/en-chat-dictation.ts";
import { registerChatGoalsOptionalEnglish } from "../../ui/src/i18n/locales/en-chat-goals-optional.ts";
import { registerChatGoalsEnglish } from "../../ui/src/i18n/locales/en-chat-goals.ts";
import { registerChatMediaEnglish } from "../../ui/src/i18n/locales/en-chat-media.ts";
import { registerChatMentionInviteEnglish } from "../../ui/src/i18n/locales/en-chat-mention-invite.ts";
import { registerChatMessageMetadataEnglish } from "../../ui/src/i18n/locales/en-chat-message-metadata.ts";
import { registerChatMoveToProjectEnglish } from "../../ui/src/i18n/locales/en-chat-move-to-project.ts";
import { registerChatNoticeContentEnglish } from "../../ui/src/i18n/locales/en-chat-notice-content.ts";
import { registerChatOutboxRecoveryEnglish } from "../../ui/src/i18n/locales/en-chat-outbox-recovery.ts";
import { registerChatOutputsEnglish } from "../../ui/src/i18n/locales/en-chat-outputs.ts";
import { registerChatPermissionsEnglish } from "../../ui/src/i18n/locales/en-chat-permissions.ts";
import { registerChatPrivateDraftReviewEnglish } from "../../ui/src/i18n/locales/en-chat-private-draft-review.ts";
import { registerChatProviderReviewEnglish } from "../../ui/src/i18n/locales/en-chat-provider-review.ts";
import { registerChatPublicQrEnglish } from "../../ui/src/i18n/locales/en-chat-public-qr.ts";
import { registerChatQuestionPanelEnglish } from "../../ui/src/i18n/locales/en-chat-question-panel.ts";
import { registerChatQueueBlockedEnglish } from "../../ui/src/i18n/locales/en-chat-queue-blocked.ts";
import { registerChatRecallEnglish } from "../../ui/src/i18n/locales/en-chat-recall.ts";
import { registerChatSessionOptionalEnglish } from "../../ui/src/i18n/locales/en-chat-session-optional.ts";
import { registerChatSessionSharingEnglish } from "../../ui/src/i18n/locales/en-chat-session-sharing.ts";
import { registerChatSessionEnglish } from "../../ui/src/i18n/locales/en-chat-session.ts";
import { registerChatSystemNoticeEnglish } from "../../ui/src/i18n/locales/en-chat-system-notice.ts";
import { registerChatTalkRelayEnglish } from "../../ui/src/i18n/locales/en-chat-talk-relay.ts";
import { registerChatToolContentEnglish } from "../../ui/src/i18n/locales/en-chat-tool-content.ts";
import { registerChatToolLabelsEnglish } from "../../ui/src/i18n/locales/en-chat-tool-labels.ts";
import { registerChatToolOperationsEnglish } from "../../ui/src/i18n/locales/en-chat-tool-operations.ts";
import { registerChatToolWidgetsEnglish } from "../../ui/src/i18n/locales/en-chat-tool-widgets.ts";
import { registerChatVoiceApiKeyEnglish } from "../../ui/src/i18n/locales/en-chat-voice-api-key.ts";
import { registerCodeBlocksEnglish } from "../../ui/src/i18n/locales/en-code-blocks.ts";
import { registerCommandPaletteEnglish } from "../../ui/src/i18n/locales/en-command-palette.ts";
import { registerConnectionRecoveryEnglish } from "../../ui/src/i18n/locales/en-connection-recovery.ts";
import { registerCronScheduleEnglish } from "../../ui/src/i18n/locales/en-cron-schedule.ts";
import { registerCronEnglish } from "../../ui/src/i18n/locales/en-cron.ts";
import { registerDashboardsEnglish } from "../../ui/src/i18n/locales/en-dashboards.ts";
import { registerDebugEnglish } from "../../ui/src/i18n/locales/en-debug.ts";
import { registerDesktopEnglish } from "../../ui/src/i18n/locales/en-desktop.ts";
import { registerDevicePairSecureAccessEnglish } from "../../ui/src/i18n/locales/en-device-pair-secure-access.ts";
import { registerDevicesEnglish } from "../../ui/src/i18n/locales/en-devices.ts";
import { registerFilePreviewOptionalEnglish } from "../../ui/src/i18n/locales/en-file-preview-optional.ts";
import { registerGitHubConnectionsEnglish } from "../../ui/src/i18n/locales/en-github-connections.ts";
import { registerGitHubEnglish } from "../../ui/src/i18n/locales/en-github.ts";
import { registerLabsEnglish } from "../../ui/src/i18n/locales/en-labs.ts";
import { registerLinkReaderEnglish } from "../../ui/src/i18n/locales/en-link-reader.ts";
import { registerLocalErrorsEnglish } from "../../ui/src/i18n/locales/en-local-errors.ts";
import { registerLogbookEnglish } from "../../ui/src/i18n/locales/en-logbook.ts";
import { registerLoginEnglish } from "../../ui/src/i18n/locales/en-login.ts";
import { registerLogsEnglish } from "../../ui/src/i18n/locales/en-logs.ts";
import { registerMcpAppEnglish } from "../../ui/src/i18n/locales/en-mcp-app.ts";
import { registerMcpManagementEnglish } from "../../ui/src/i18n/locales/en-mcp-management.ts";
import { registerMeetingsEnglish } from "../../ui/src/i18n/locales/en-meetings.ts";
import { registerMemoryImportEnglish } from "../../ui/src/i18n/locales/en-memory-import.ts";
import { registerMemoryWikiPanelEnglish } from "../../ui/src/i18n/locales/en-memory-wiki-panel.ts";
import { registerModelAccountsEnglish } from "../../ui/src/i18n/locales/en-model-accounts.ts";
import { registerModelControlsEnglish } from "../../ui/src/i18n/locales/en-model-controls.ts";
import { registerModelFavoritesEnglish } from "../../ui/src/i18n/locales/en-model-favorites.ts";
import { registerModelPickerEnglish } from "../../ui/src/i18n/locales/en-model-picker.ts";
import { registerModelProviderAuthEnglish } from "../../ui/src/i18n/locales/en-model-provider-auth.ts";
import { registerModelRoutesEnglish } from "../../ui/src/i18n/locales/en-model-routes.ts";
import { registerModelSetupEnglish } from "../../ui/src/i18n/locales/en-model-setup.ts";
import { registerNativeGatewayEnglish } from "../../ui/src/i18n/locales/en-native-gateway.ts";
import { registerNativeLinkMenuEnglish } from "../../ui/src/i18n/locales/en-native-link-menu.ts";
import { registerNativeRuntimeRecoveryEnglish } from "../../ui/src/i18n/locales/en-native-runtime-recovery.ts";
import { registerNewSessionSetupEnglish } from "../../ui/src/i18n/locales/en-new-session-setup.ts";
import { registerOpenClawIdDialogsEnglish } from "../../ui/src/i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../ui/src/i18n/locales/en-openclaw-id.ts";
import { registerPermissionErrorsEnglish } from "../../ui/src/i18n/locales/en-permission-errors.ts";
import { registerPermissionPickerEnglish } from "../../ui/src/i18n/locales/en-permission-picker.ts";
import { registerPersonalInstructionsEnglish } from "../../ui/src/i18n/locales/en-personal-instructions.ts";
import { registerPluginConsentEnglish } from "../../ui/src/i18n/locales/en-plugin-consent.ts";
import { registerPluginManagementEnglish } from "../../ui/src/i18n/locales/en-plugin-management.ts";
import { registerPortalsEnglish } from "../../ui/src/i18n/locales/en-portals.ts";
import { registerPreferencesEnglish } from "../../ui/src/i18n/locales/en-preferences.ts";
import { registerProcessesEnglish } from "../../ui/src/i18n/locales/en-processes.ts";
import { registerProfileEnglish } from "../../ui/src/i18n/locales/en-profile.ts";
import { registerProviderUsageEnglish } from "../../ui/src/i18n/locales/en-provider-usage.ts";
import { registerRolesEnglish } from "../../ui/src/i18n/locales/en-roles.ts";
import { registerRouteSubtitlesEnglish } from "../../ui/src/i18n/locales/en-route-subtitles.ts";
import { registerSecretsStoreEnglish } from "../../ui/src/i18n/locales/en-secrets-store.ts";
import { registerSessionAutomationEnglish } from "../../ui/src/i18n/locales/en-session-automation.ts";
import { registerSessionDeletionEnglish } from "../../ui/src/i18n/locales/en-session-deletion.ts";
import { registerSessionMachineDetailsEnglish } from "../../ui/src/i18n/locales/en-session-machine-details.ts";
import { registerSessionMachineEnglish } from "../../ui/src/i18n/locales/en-session-machine.ts";
import { registerSessionMenuPermissionsEnglish } from "../../ui/src/i18n/locales/en-session-menu-permissions.ts";
import { registerSessionMenuEnglish } from "../../ui/src/i18n/locales/en-session-menu.ts";
import { registerSessionNavigationEnglish } from "../../ui/src/i18n/locales/en-session-navigation.ts";
import { registerSessionNotFoundEnglish } from "../../ui/src/i18n/locales/en-session-not-found.ts";
import { registerSessionOrganizationEnglish } from "../../ui/src/i18n/locales/en-session-organization.ts";
import { registerSessionPeopleEnglish } from "../../ui/src/i18n/locales/en-session-people.ts";
import { registerSessionPlacementEnglish } from "../../ui/src/i18n/locales/en-session-placement.ts";
import { registerSessionProgressEnglish } from "../../ui/src/i18n/locales/en-session-progress.ts";
import { registerSessionRecoveryEnglish } from "../../ui/src/i18n/locales/en-session-recovery.ts";
import { registerSettingsEnglish } from "../../ui/src/i18n/locales/en-settings.ts";
import { registerSidebarAttentionEnglish } from "../../ui/src/i18n/locales/en-sidebar-attention.ts";
import { registerSkillLibraryEnglish } from "../../ui/src/i18n/locales/en-skill-library.ts";
import { registerSkillWorkshopEnglish } from "../../ui/src/i18n/locales/en-skill-workshop.ts";
import { registerSkillsBrowserEnglish } from "../../ui/src/i18n/locales/en-skills-browser.ts";
import { registerSystemsEnglish } from "../../ui/src/i18n/locales/en-systems.ts";
import { registerTemplateCreatorEnglish } from "../../ui/src/i18n/locales/en-template-creator.ts";
import { registerTemplatesEnglish } from "../../ui/src/i18n/locales/en-templates.ts";
import { registerTerminalEnglish } from "../../ui/src/i18n/locales/en-terminal.ts";
import { registerToolDiagnosticsEnglish } from "../../ui/src/i18n/locales/en-tool-diagnostics.ts";
import { registerTranscriptsEnglish } from "../../ui/src/i18n/locales/en-transcripts.ts";
import { registerUpdateActionsEnglish } from "../../ui/src/i18n/locales/en-update-actions.ts";
import { registerUpdateHistoryEnglish } from "../../ui/src/i18n/locales/en-update-history.ts";
import { registerUsageEnglish } from "../../ui/src/i18n/locales/en-usage.ts";
import { registerWorkerCapacityEnglish } from "../../ui/src/i18n/locales/en-worker-capacity.ts";
import { en } from "../../ui/src/i18n/locales/en.ts";
import {
  mergeControlUiTranslationMaps,
  setControlUiCatalogValue,
} from "./control-ui-i18n-catalog-values.ts";
import type { TranslationMap } from "./control-ui-i18n-sync-plan.ts";

const localesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../ui/src/i18n/locales",
);
const sourceFiles = [
  "en-chat-permissions.ts",
  "en-chat-composer-menu.ts",
  "en-chat-session-optional.ts",
  "en-chat-session-sharing.ts",
  "en-session-progress.ts",
  "en-board-document.ts",
  "en-assistant-context.ts",
  "en-chat-outputs.ts",
  "en-native-link-menu.ts",
  "en-worker-capacity.ts",
  "en.ts",
  "en-native-gateway.ts",
  "en-local-errors.ts",
  "en-permission-errors.ts",
  "en-route-subtitles.ts",
  "en-agents.ts",
  "en-about.ts",
  "en-dashboards.ts",
  "en-terminal.ts",
  "en-preferences.ts",
  "en-agent-creation.ts",
  "en-activity.ts",
  "en-agents-home.ts",
  "en-template-creator.ts",
  "en-apps.ts",
  "en-logbook.ts",
  "en-logs.ts",
  "en-approvals.ts",
  "en-secrets-store.ts",
  "en-board-website.ts",
  "en-board.ts",
  "en-browser.ts",
  "en-chat-camera.ts",
  "en-chat-voice-api-key.ts",
  "en-chat-dictation.ts",
  "en-chat-talk-relay.ts",
  "en-chat-ci.ts",
  "en-chat-command-results.ts",
  "en-chat-commands.ts",
  "en-chat-composer.ts",
  "en-chat-attachment-preview.ts",
  "en-chat-outbox-recovery.ts",
  "en-chat-private-draft-review.ts",
  "en-chat-queue-blocked.ts",
  "en-chat-recall.ts",
  "en-chat-details.ts",
  "en-chat-goals.ts",
  "en-chat-goals-optional.ts",
  "en-chat-mention-invite.ts",
  "en-chat-message-metadata.ts",
  "en-chat-notice-content.ts",
  "en-chat-move-to-project.ts",
  "en-chat-media.ts",
  "en-chat-provider-review.ts",
  "en-chat-public-qr.ts",
  "en-chat-question-panel.ts",
  "en-chat-questions.ts",
  "en-chat-session.ts",
  "en-chat-system-notice.ts",
  "en-chat-tool-content.ts",
  "en-chat-tool-labels.ts",
  "en-chat-tool-operations.ts",
  "en-chat-tool-widgets.ts",
  "en-chat-welcome.ts",
  "en-templates.ts",
  "en-code-blocks.ts",
  "en-command-palette.ts",
  "en-connection-recovery.ts",
  "en-cron.ts",
  "en-cron-schedule.ts",
  "en-debug.ts",
  "en-desktop.ts",
  "en-devices.ts",
  "en-device-pair-secure-access.ts",
  "en-memory-wiki-panel.ts",
  "en-file-preview.ts",
  "en-file-preview-optional.ts",
  "en-processes.ts",
  "en-labs.ts",
  "en-login.ts",
  "en-link-reader.ts",
  "en-github.ts",
  "en-github-connections.ts",
  "en-mcp.ts",
  "en-mcp-management.ts",
  "en-mcp-app.ts",
  "en-meetings.ts",
  "en-memory-import.ts",
  "en-model-account-list.ts",
  "en-model-accounts.ts",
  "en-model-controls.ts",
  "en-native-runtime-recovery.ts",
  "en-permission-picker.ts",
  "en-model-favorites.ts",
  "en-model-picker.ts",
  "en-model-provider-auth.ts",
  "en-model-routes.ts",
  "en-model-setup.ts",
  "en-personal-instructions.ts",
  "en-provider-usage.ts",
  "en-session-machine-details.ts",
  "en-session-machine.ts",
  "en-session-menu.ts",
  "en-session-menu-permissions.ts",
  "en-session-navigation.ts",
  "en-session-not-found.ts",
  "en-session-organization-shared.ts",
  "en-session-organization.ts",
  "en-session-automation.ts",
  "en-session-deletion.ts",
  "en-session-recovery.ts",
  "en-session-people.ts",
  "en-session-placement.ts",
  "en-new-session-runtime.ts",
  "en-new-session-setup.ts",
  "en-openclaw-id.ts",
  "en-openclaw-id-dialogs.ts",
  "en-access.ts",
  "en-plugin-consent.ts",
  "en-plugin-management.ts",
  "en-portals.ts",
  "en-profile.ts",
  "en-roles.ts",
  "en-settings.ts",
  "en-settings-sidebar.ts",
  "en-sidebar-attention.ts",
  "en-skill-library.ts",
  "en-session-skill-library.ts",
  "en-skill-workshop.ts",
  "en-skills-browser.ts",
  "en-systems.ts",
  "en-update-actions.ts",
  "en-update-history.ts",
  "en-update-toast.ts",
  "en-tool-diagnostics.ts",
  "en-transcripts.ts",
  "en-usage.ts",
];

export function loadControlUiStartupCatalog(): TranslationMap {
  return en;
}

export function loadControlUiSourceCatalog(): TranslationMap {
  const { automationNoChecks, ...pullRequests } = registerGitHubEnglish.catalog.chat.pullRequests;
  const { automationRetry, ...ciPullRequests } = registerChatCiEnglish.catalog.chat.pullRequests;
  const agentChip: TranslationMap = {};
  for (const [key, value] of Object.entries(en.agentChip)) {
    agentChip[key] = value;
    if (key === "creatingAgent") {
      Object.assign(agentChip, registerAgentCreationEnglish.catalog.agentChip);
    }
  }
  const newSession: TranslationMap = {};
  for (const [key, value] of Object.entries(registerNewSessionSetupEnglish.catalog.newSession)) {
    newSession[key] = value;
    if (key === "browse") {
      for (const workspaceKey of [
        "newWorkspace",
        "newWorkspaceDescription",
        "remoteSourceUnavailable",
      ] as const) {
        newSession[workspaceKey] = registerNewSessionSetupEnglish.catalog.newSession[workspaceKey];
      }
    }
  }
  const sessionsView: TranslationMap = {};
  const menuCopy = registerSessionMenuEnglish.catalog.sessionsView;
  const menuBefore = new Map<string, keyof typeof menuCopy>([
    ["subagentPrefix", "communication"],
    ["actionRequiresScope", "actionUnavailable"],
    ["withParticipant", "ownerYou"],
    ["filterControls", "assignTo"],
    ["snoozeWakes", "snoozed"],
    ["deleteAllArchived", "archiving"],
    ["updated", "session"],
    ["statusLive", "status"],
    ["pinned", "archived"],
    ["sessionColor", "setIconColorMenu"],
    ["removeIcon", "customIconHintNoShortcut"],
    ["pinRootSessionsOnly", "pinSession"],
    ["forkedSession", "forkFromLastCompleted"],
    ["copySessionLink", "copySessionId"],
    ["copyTranscriptChanged", "resetAppearance"],
    ["groupDefaultsTitle", "archiveSession"],
    ["archiveTreeRootRequired", "moveToTopLevel"],
    ["moveSessionTitle", "moveSession"],
    ["deleteSessionStale", "deleteSessionCount"],
    ["hideEmptyGroupsSelected", "hideEmptyGroups"],
    ["groupByChannel", "showSystemSessions"],
    ["newGroupPrompt", "newGroup"],
    ["groupOptions", "groupMenu"],
    ["groupDefaultsFailed", "groupDefaultsMenu"],
    ["renameGroupTitle", "renameGroupMenu"],
    ["deleteGroupTitle", "deleteGroupMenu"],
  ]);
  const menuEntries = Object.entries(menuCopy);
  let menuIndex = 0;
  const appendSessionCopy = (key: string, value: TranslationMap[string]) => {
    sessionsView[key] = value;
    if (key === "assignToMe") {
      Object.assign(sessionsView, registerSessionPeopleEnglish.catalog.sessionsView);
    }
  };
  for (const [key, value] of Object.entries(
    registerSessionOrganizationEnglish.catalog.sessionsView,
  )) {
    if (key === "archiveSessionTitle") {
      Object.assign(sessionsView, registerSessionDeletionEnglish.catalog.sessionsView);
    }
    const lastMenuKey = menuBefore.get(key);
    if (lastMenuKey) {
      while (menuIndex < menuEntries.length) {
        const [menuKey, menuValue] = menuEntries[menuIndex++]!;
        appendSessionCopy(menuKey, menuValue);
        if (menuKey === lastMenuKey) {
          break;
        }
      }
    }
    appendSessionCopy(key, value);
    if (key === "actionRequiresConnection") {
      const { assignPermissionDenied, ...permissionCopy } =
        registerSessionMenuPermissionsEnglish.catalog.sessionsView;
      Object.assign(sessionsView, {
        actionPermissionDenied: en.sessionsView.actionPermissionDenied,
        ...permissionCopy,
        movePermissionDenied: en.sessionsView.movePermissionDenied,
        assignPermissionDenied,
        createPermissionDenied: en.sessionsView.createPermissionDenied,
      });
    }
  }
  Object.assign(sessionsView, registerSessionAutomationEnglish.catalog.sessionsView);
  const sessionDetails: TranslationMap = {};
  const optionalSessionDetails = registerChatSessionOptionalEnglish.catalog.chat.sessionDetails;
  for (const [key, value] of Object.entries(
    registerChatSessionEnglish.catalog.chat.sessionDetails,
  )) {
    sessionDetails[key] = value;
    if (key === "automationError") {
      sessionDetails.automationUpdateError = optionalSessionDetails.automationUpdateError;
    } else if (key === "automationUnavailable") {
      sessionDetails.automationOffline = optionalSessionDetails.automationOffline;
    }
    if (key === "close") {
      for (const [name, copy] of Object.entries(
        registerChatDetailsEnglish.catalog.chat.sessionDetails,
      )) {
        sessionDetails[name] = copy;
        const inspectorKeys: Array<keyof typeof optionalSessionDetails> =
          name === "contextTools"
            ? [
                "contextAgentWorkspace",
                "contextProject",
                "contextPersonal",
                "contextOtherFiles",
                "contextSystemTools",
                "contextMcpTools",
                "contextClientTools",
                "contextLatestSteps",
                "contextEarlierSteps",
                "contextStepMore",
                "contextAvailableOnDemand",
                "contextDeferredEstimate",
              ]
            : name === "contextOffline"
              ? ["contextUnavailable", "contextReserve"]
              : name === "contextExactCount"
                ? [
                    "contextFreeShort",
                    "contextReserveShort",
                    "contextInputShort",
                    "contextOutputShort",
                    "contextSearch",
                    "contextSearchCount",
                    "contextSearchSkills",
                    "contextSearchFiles",
                    "contextSearchTools",
                    "contextShowAll",
                  ]
                : [];
        for (const inspectorKey of inspectorKeys) {
          sessionDetails[inspectorKey] = optionalSessionDetails[inspectorKey];
        }
      }
    }
  }
  const composer = registerChatComposerEnglish.catalog.chat;
  const { chooseLinkedFile, textPreviewUnavailable, htmlPreviewUnavailable, ...compression } =
    registerChatAttachmentPreviewEnglish.catalog.chat.attachments;
  const attachments: TranslationMap = {};
  for (const [key, value] of Object.entries(composer.attachments)) {
    attachments[key] = value;
    if (key === "open") {
      attachments.chooseLinkedFile = chooseLinkedFile;
    } else if (key === "previewUnavailable") {
      Object.assign(attachments, { textPreviewUnavailable, htmlPreviewUnavailable });
    } else if (key === "compressingVideo") {
      Object.assign(attachments, compression);
    }
  }
  const recovery = registerChatPrivateDraftReviewEnglish.catalog.chat;
  const { resumeAfterReview, resumeUnavailable, states, ...queueActions } =
    registerChatQueueBlockedEnglish.catalog.chat.queue;
  const queue: TranslationMap = {};
  for (const [key, value] of Object.entries(composer.queue)) {
    queue[key] = key === "states" ? { ...states, ...composer.queue.states } : value;
    if (key === "memoryOnlyReview") {
      Object.assign(queue, recovery.queue);
    }
    if (key === "steerQueuedMessage") {
      Object.assign(queue, queueActions);
    }
  }
  Object.assign(queue, { resumeAfterReview, resumeUnavailable });
  const { blocked, review, changed, unavailable } = composer.privateDraftReload;
  const privateDraftReload: TranslationMap = { blocked, review };
  for (const [key, value] of Object.entries(recovery.privateDraftReload)) {
    if (key === "copyFailed") {
      privateDraftReload.changed = changed;
    }
    privateDraftReload[key] = value;
  }
  privateDraftReload.unavailable = unavailable;
  const mentions: TranslationMap = {};
  for (const [key, value] of Object.entries(registerChatComposerEnglish.catalog.chat.mentions)) {
    mentions[key] = value;
    if (key === "inviteNew") {
      Object.assign(mentions, registerChatMentionInviteEnglish.catalog.chat.mentions);
    }
  }
  const workspaceConflict: TranslationMap = {};
  for (const [key, value] of Object.entries(
    registerChatSessionOptionalEnglish.catalog.chat.workspaceConflict,
  )) {
    workspaceConflict[key] = value;
    if (key === "showCommands") {
      workspaceConflict.morePaths =
        registerChatSessionEnglish.catalog.chat.workspaceConflict.morePaths;
      workspaceConflict.stagedResult =
        registerChatSessionEnglish.catalog.chat.workspaceConflict.stagedResult;
    }
  }
  Object.assign(workspaceConflict, registerChatSessionEnglish.catalog.chat.workspaceConflict);
  const sessionSharing: TranslationMap = {};
  const sharingCopy = registerChatSessionSharingEnglish.catalog.chat.sessionSharing;
  for (const [key, value] of Object.entries(
    Object.assign(
      {
        sessionAccess: registerChatSessionEnglish.catalog.chat.sessionSharing.sessionAccess,
        sharedDescription: sharingCopy.sharedDescription,
        readOnlyDescription: sharingCopy.readOnlyDescription,
        suggestDescription: sharingCopy.suggestDescription,
        draftDescription: sharingCopy.draftDescription,
        linkSharing: sharingCopy.linkSharing,
        anyoneWithLink: sharingCopy.anyoneWithLink,
        publicLinkDescription: sharingCopy.publicLinkDescription,
        linkUnavailable: sharingCopy.linkUnavailable,
        permissions: sharingCopy.permissions,
        canRead: sharingCopy.canRead,
        canSuggest: sharingCopy.canSuggest,
        canSend: sharingCopy.canSend,
        searchPeople: sharingCopy.searchPeople,
        closeSearch: sharingCopy.closeSearch,
      },
      registerChatSessionEnglish.catalog.chat.sessionSharing,
    ),
  )) {
    sessionSharing[key] = value;
    const coldKeys: Array<keyof typeof sharingCopy> =
      key === "closeSearch"
        ? ["noPeopleFound"]
        : key === "current"
          ? ["visibility"]
          : key === "draft"
            ? ["publishDraft"]
            : key === "owner"
              ? ["noPeople"]
              : key === "guestWelcomeRetry"
                ? ["publicAccess"]
                : key === "worldReadable"
                  ? [
                      "notPublic",
                      "enablePublicAccess",
                      "disablePublicAccess",
                      "copyPublicLink",
                      "publicConfirmTitle",
                      "publicConfirmMessage",
                      "publicConfirmEnable",
                      "publicEnabled",
                      "publicDisabled",
                      "workStopUnconfirmed",
                      "toolGrantsHeading",
                      "toolGrantBy",
                      "revokeToolGrant",
                      "revokeToolGrantLabel",
                      "makeToolGrantsPermanent",
                      "makeToolGrantsPermanentLabel",
                    ]
                  : [];
    for (const name of coldKeys) {
      sessionSharing[name] = sharingCopy[name];
    }
  }
  const subagentsPanel: TranslationMap = {};
  const panelCopy = registerChatSessionEnglish.catalog.chat.subagentsPanel;
  for (const [key, value] of Object.entries(
    registerChatSessionOptionalEnglish.catalog.chat.subagentsPanel,
  )) {
    subagentsPanel[key] = value;
    const hotKeys: Array<keyof typeof panelCopy> =
      key === "nativeStatus"
        ? ["title"]
        : key === "desktopFilter"
          ? ["desktopWorking"]
          : key === "mobileFinished"
            ? ["stopConfirmTitle", "stopConfirmMessage", "stopConfirmAction", "back"]
            : key === "noRunning"
              ? ["stop", "stopping"]
              : [];
    for (const name of hotKeys) {
      subagentsPanel[name] = panelCopy[name];
    }
  }
  const sessionHeader: TranslationMap = {};
  const hotHeader = registerChatSessionEnglish.catalog.chat.sessionHeader;
  const coldHeader = registerChatSessionOptionalEnglish.catalog.chat.sessionHeader;
  for (const [key, value] of Object.entries(hotHeader)) {
    sessionHeader[key] = value;
    if (key === "continueInTerminal") {
      sessionHeader[key] = { ...hotHeader.continueInTerminal, ...coldHeader.continueInTerminal };
    } else if (key === "branches") {
      sessionHeader.versionsHelp = coldHeader.versionsHelp;
      sessionHeader.versionsEmptyTitle = coldHeader.versionsEmptyTitle;
      sessionHeader.versionsEmptyDescription = coldHeader.versionsEmptyDescription;
    } else if (key === "branchSwitchUnavailable") {
      sessionHeader.untitledBranch = coldHeader.untitledBranch;
      sessionHeader.oneMessage = coldHeader.oneMessage;
      sessionHeader.messages = coldHeader.messages;
      sessionHeader.activeBranch = coldHeader.activeBranch;
    }
  }
  const modelControls: TranslationMap = {};
  const picker = registerModelPickerEnglish.catalog.chat.modelControls;
  const pickerAfter: Record<string, (keyof typeof picker)[]> = {
    searchModels: ["noMatchingModels", "runsOn", "cooldown", "cooldownStatus", "configureModels"],
    contextWindowAria: ["contextActiveAndMax"],
    chatOnly: ["audioInput", "chatOnlyHelp"],
    runtimeUnavailable: ["modelsRefreshFailed"],
    noModelsAvailable: ["claudeCliNotReady"],
    restrictedModelsHelp: ["emptyModelsAction", "providerModels", "allModels"],
  };
  for (const [key, value] of Object.entries(
    registerModelControlsEnglish.catalog.chat.modelControls,
  )) {
    modelControls[key] = value;
    for (const name of pickerAfter[key] ?? []) {
      modelControls[name] = picker[name];
    }
    if (key === "defaultModel") {
      Object.assign(modelControls, registerModelRoutesEnglish.catalog.chat.modelControls);
      Object.assign(modelControls, registerSettingsEnglish.catalog.chat.modelControls);
    }
  }
  const toolCards: TranslationMap = {};
  const toolContent = registerChatToolContentEnglish.catalog.chat.toolCards;
  const { canvas, showRawDetails, hideRawDetails, widgetActions, ...widgetExports } =
    registerChatToolWidgetsEnglish.catalog.chat.toolCards;
  for (const [key, value] of Object.entries(registerChatToolLabelsEnglish.catalog.chat.toolCards)) {
    toolCards[key] = value;
    if (key === "patch") {
      Object.assign(toolCards, { tool: en.chat.toolCards.tool, canvas });
    }
    if (key === "activity") {
      Object.assign(toolCards, { showRawDetails, hideRawDetails });
    }
    const contentKeys: Array<keyof typeof toolContent> =
      key === "toolOutput"
        ? [
            "providerResponse",
            "executionOutput",
            "showFullOutput",
            "fullOutputUnavailable",
            "copyOutput",
            "downloadOutput",
            "outputLoadFailed",
            "outputDownloadFailed",
            "toolError",
            "previewMore",
            "previewCaptured",
            "previewTruncated",
          ]
        : key === "activity"
          ? ["viewMode", "diff", "raw"]
          : key === "openFile"
            ? ["openDetails", "openDetailsTooltip"]
            : key === "exitCode"
              ? ["noOutputFailed", "contextAdded", "contextAddedShared"]
              : [];
    for (const contentKey of contentKeys) {
      toolCards[contentKey] = toolContent[contentKey];
    }
    if (key === "openFile") {
      toolCards.widgetActions = widgetActions;
    }
    if (key === "downloadFile") {
      Object.assign(toolCards, widgetExports);
    }
  }
  Object.assign(toolCards, registerChatToolOperationsEnglish.catalog.chat.toolCards);
  const boardWidget: TranslationMap = {};
  for (const [key, value] of Object.entries(registerBoardDocumentEnglish.catalog.board.widget)) {
    boardWidget[key] = value;
    if (key === "remove") {
      Object.assign(boardWidget, registerBoardEnglish.catalog.board.widget);
    }
    if (key === "kindWebsite") {
      Object.assign(boardWidget, registerBoardWebsiteEnglish.catalog.board.widget);
    }
  }
  const chat: TranslationMap = {};
  for (const [key, value] of Object.entries(en.chat)) {
    const sourceKeys: Array<Exclude<keyof typeof registerSettingsEnglish.catalog.chat, "sidebar">> =
      key === "sendShortcutModifierEnter"
        ? ["sendShortcut", "sendShortcutHint", "sendShortcutEnter"]
        : key === "followUpModeSteer"
          ? ["followUpMode", "followUpModeQueue", "followUpModeServer", "followUpModeLoading"]
          : key === "catalogOutputTruncated"
            ? [
                "followUpModeOverriding",
                "followUpModeReset",
                "catalogOpenTarget",
                "catalogOpenTargetViewer",
                "catalogOpenTargetTerminal",
              ]
            : [];
    for (const sourceKey of sourceKeys) {
      chat[sourceKey] = registerSettingsEnglish.catalog.chat[sourceKey];
    }
    if (key === "actions") {
      chat.updating = registerUpdateActionsEnglish.catalog.chat.updating;
    }
    chat[key] = value;
  }
  const commandResults: TranslationMap = {};
  for (const [key, value] of Object.entries(en.chat.commandResults)) {
    if (key === "help") {
      for (const name of ["unknownCommand", "options", "sessionUnavailable"] as const) {
        commandResults[name] = registerChatCommandResultsEnglish.catalog.chat.commandResults[name];
      }
    }
    commandResults[key] = value;
  }
  const sidebar: TranslationMap = {};
  for (const [key, value] of Object.entries(en.chat.sidebar)) {
    if (key === "threads") {
      Object.assign(sidebar, registerUpdateActionsEnglish.catalog.chat.sidebar);
    }
    if (key === "catalogGroupByProject") {
      Object.assign(sidebar, registerSettingsEnglish.catalog.chat.sidebar);
    }
    sidebar[key] = value;
  }
  return mergeControlUiTranslationMaps(
    {
      skillDiscovery: registerSkillLibraryEnglish.catalog.skillDiscovery,
      skillLibrary: registerSkillLibraryEnglish.catalog.skillLibrary,
    },
    {
      ...en,
      subtitles: registerRouteSubtitlesEnglish.catalog.subtitles,
      languages: registerSettingsEnglish.catalog.languages,
      execApproval: registerApprovalsEnglish.catalog.execApproval,
      browser: mergeControlUiTranslationMaps(en.browser, registerBrowserEnglish.catalog.browser),
      sessionProgressCard: registerSessionProgressEnglish.catalog.sessionProgressCard,
      assistantPanel: registerAssistantContextEnglish.catalog.assistantPanel,
      outputs: registerChatOutputsEnglish.catalog.outputs,
      nativeLinkMenu: registerNativeLinkMenuEnglish.catalog.nativeLinkMenu,
      capacityMeter: registerWorkerCapacityEnglish.catalog.capacityMeter,
      skillGroups: registerSkillLibraryEnglish.catalog.skillGroups,
      skillStatus: registerSkillLibraryEnglish.catalog.skillStatus,
      pluginUi: registerPluginManagementEnglish.catalog.pluginUi,
      aboutPage: registerAboutEnglish.catalog.aboutPage,
      dashboardsPage: registerDashboardsEnglish.catalog.dashboardsPage,
      worktrees: registerSessionOrganizationEnglish.catalog.worktrees,
      projectsPage: registerSessionOrganizationEnglish.catalog.projectsPage,
      configForm: registerSettingsEnglish.catalog.configForm,
      configView: registerSettingsEnglish.catalog.configView,
      quickSettings: registerPreferencesEnglish.catalog.quickSettings,
      activityFeed: registerActivityEnglish.catalog.activityFeed,
      terminal: registerTerminalEnglish.catalog.terminal,
      updates: {
        ...registerUpdateActionsEnglish.catalog.updates,
        ...registerUpdateHistoryEnglish.catalog.updates,
      },
      agentChip,
      secretsStore: registerSecretsStoreEnglish.catalog.secretsStore,
      custodian: {
        ...registerPluginManagementEnglish.catalog.custodian,
        ...en.custodian,
        autoSetup: registerPluginManagementEnglish.catalog.custodian.autoSetup,
      },
      chat: {
        ...chat,
        sidebar,
        clawhub: registerPluginManagementEnglish.catalog.chat.clawhub,
        ...registerChatSessionEnglish.catalog.chat,
        ...registerChatSessionOptionalEnglish.catalog.chat,
        ...registerSessionNavigationEnglish.catalog.chat,
        sidePanel: mergeControlUiTranslationMaps(
          en.chat.sidePanel,
          registerChatDetailsEnglish.catalog.chat.sidePanel,
        ),
        sessionRoute: {
          ...registerSessionNavigationEnglish.catalog.chat.sessionRoute,
          ...registerSessionNotFoundEnglish.catalog.chat.sessionRoute,
        },
        workspaceConflict,
        sessionDetails,
        sessionSharing,
        subagentsPanel,
        recovery: { ...en.chat.recovery, ...registerChatSystemNoticeEnglish.catalog.chat.recovery },
        pendingInputs: {
          ...registerChatSessionEnglish.catalog.chat.pendingInputs,
          ...registerChatSystemNoticeEnglish.catalog.chat.pendingInputs,
        },
        sessionHeader: {
          ...sessionHeader,
          moveToProject: registerChatMoveToProjectEnglish.catalog.chat.sessionHeader.moveToProject,
        },
        sessionSuggestions: {
          ...registerSessionNavigationEnglish.catalog.chat.sessionSuggestions,
          ...registerChatSessionEnglish.catalog.chat.sessionSuggestions,
          ...registerChatSessionSharingEnglish.catalog.chat.sessionSuggestions,
        },
        commandResults,
        commands: registerCommandPaletteEnglish.catalog.chat.commands,
        welcome: registerCommandPaletteEnglish.catalog.chat.welcome,
        messages: registerChatMessageMetadataEnglish.catalog.chat.messages,
        toolCards,
        systemNotice: {
          ...registerChatMessageMetadataEnglish.catalog.chat.systemNotice,
          ...registerChatNoticeContentEnglish.catalog.chat.systemNotice,
        },
        questions: registerChatQuestionPanelEnglish.catalog.chat.questions,
        imageLightbox: registerChatMediaEnglish.catalog.chat.imageLightbox,
        mediaPlayer: registerChatMediaEnglish.catalog.chat.mediaPlayer,
        attachments,
        privateDraftReload,
        pullRequests,
      },
      sessionHovercard: registerGitHubEnglish.catalog.sessionHovercard,
      githubPublication: registerGitHubEnglish.catalog.githubPublication,
      githubConnections: registerGitHubConnectionsEnglish.catalog.githubConnections,
      agentTools: {
        ...registerGitHubConnectionsEnglish.catalog.agentTools,
        ...en.agentTools,
        ...registerToolDiagnosticsEnglish.catalog.agentTools,
      },
      board: { ...registerBoardDocumentEnglish.catalog.board, widget: boardWidget },
      newSession,
      sessionsView,
      shortcutsOverlay: registerCommandPaletteEnglish.catalog.shortcutsOverlay,
      commandPalette: registerCommandPaletteEnglish.catalog.commandPalette,
      palette: registerCommandPaletteEnglish.catalog.palette,
      debug: registerDebugEnglish.catalog.debug,
      desktop: registerDesktopEnglish.catalog.desktop,
      pluginsPage: registerPluginManagementEnglish.catalog.pluginsPage,
      attention: registerSidebarAttentionEnglish.catalog.attention,
      profilePage: {
        ...en.profilePage,
        identity: registerProfileEnglish.catalog.profilePage.identity,
      },
    },
    registerActivityEnglish.catalog,
    registerAgentsHomeEnglish.catalog,
    registerTemplateCreatorEnglish.catalog,
    registerTemplatesEnglish.catalog,
    registerAppsEnglish.catalog,
    registerLogbookEnglish.catalog,
    registerPermissionErrorsEnglish.catalog,
    registerNativeGatewayEnglish.catalog,
    registerLocalErrorsEnglish.catalog,
    registerLogsEnglish.catalog,
    registerApprovalsEnglish.catalog,
    registerSecretsStoreEnglish.catalog,
    registerBrowserEnglish.catalog,
    registerChatCameraEnglish.catalog,
    registerChatVoiceApiKeyEnglish.catalog,
    registerChatDictationEnglish.catalog,
    { chat: { pullRequests: { ...ciPullRequests, automationNoChecks, automationRetry } } },
    registerChatCommandResultsEnglish.catalog,
    {
      chat: {
        ...registerChatComposerEnglish.catalog.chat,
        attachments,
        queue,
        mentions,
        composer: {
          ...registerChatSessionSharingEnglish.catalog.chat.composer,
          ...registerChatComposerEnglish.catalog.chat.composer,
          ...registerChatRecallEnglish.catalog.chat.composer,
          ...registerChatTalkRelayEnglish.catalog.chat.composer,
          menu: registerChatComposerMenuEnglish.catalog.chat.composer.menu,
        },
        permissions: registerChatPermissionsEnglish.catalog.chat.permissions,
      },
    },
    registerChatOutboxRecoveryEnglish.catalog,
    registerChatQueueBlockedEnglish.catalog,
    registerChatGoalsEnglish.catalog,
    registerChatGoalsOptionalEnglish.catalog,
    registerChatProviderReviewEnglish.catalog,
    registerChatPublicQrEnglish.catalog,
    registerCodeBlocksEnglish.catalog,
    registerConnectionRecoveryEnglish.catalog,
    registerSessionRecoveryEnglish.catalog,
    registerCronEnglish.catalog,
    registerDevicesEnglish.catalog,
    registerDevicePairSecureAccessEnglish.catalog,
    registerMemoryWikiPanelEnglish.catalog,
    registerFilePreviewOptionalEnglish.catalog,
    registerProcessesEnglish.catalog,
    registerPreferencesEnglish.catalog,
    registerLabsEnglish.catalog,
    registerLoginEnglish.catalog,
    registerLinkReaderEnglish.catalog,
    registerMcpManagementEnglish.catalog,
    registerMcpAppEnglish.catalog,
    registerMeetingsEnglish.catalog,
    registerMemoryImportEnglish.catalog,
    registerModelAccountsEnglish.catalog,
    registerCronScheduleEnglish.catalog,
    {
      chat: {
        ...registerModelControlsEnglish.catalog.chat,
        modelControls,
        nativeRuntimeRecovery: mergeControlUiTranslationMaps(
          registerModelControlsEnglish.catalog.chat.nativeRuntimeRecovery,
          registerNativeRuntimeRecoveryEnglish.catalog.chat.nativeRuntimeRecovery,
        ),
        permissionControls: {
          label: registerModelControlsEnglish.catalog.chat.permissionControls.label,
          help: registerModelControlsEnglish.catalog.chat.permissionControls.help,
          default: registerModelControlsEnglish.catalog.chat.permissionControls.default,
          agentDefault:
            registerPermissionPickerEnglish.catalog.chat.permissionControls.agentDefault,
          agentDefaultWithMode:
            registerPermissionPickerEnglish.catalog.chat.permissionControls.agentDefaultWithMode,
          defaultDescription:
            registerPermissionPickerEnglish.catalog.chat.permissionControls.defaultDescription,
          defaultWithMode:
            registerModelControlsEnglish.catalog.chat.permissionControls.defaultWithMode,
          fullRequiresAdmin:
            registerPermissionPickerEnglish.catalog.chat.permissionControls.fullRequiresAdmin,
          requiresAdmin:
            registerPermissionPickerEnglish.catalog.chat.permissionControls.requiresAdmin,
          updateFailed: registerModelControlsEnglish.catalog.chat.permissionControls.updateFailed,
          refreshFailed: registerModelControlsEnglish.catalog.chat.permissionControls.refreshFailed,
          appliesNextTurn:
            registerModelControlsEnglish.catalog.chat.permissionControls.appliesNextTurn,
          modes: Object.fromEntries(
            (["read-only", "guarded", "workspace", "full"] as const).map((mode) => [
              mode,
              {
                ...registerModelControlsEnglish.catalog.chat.permissionControls.modes[mode],
                ...registerPermissionPickerEnglish.catalog.chat.permissionControls.modes[mode],
              },
            ]),
          ),
        },
      },
    },
    registerModelFavoritesEnglish.catalog,
    registerModelSetupEnglish.catalog,
    registerPersonalInstructionsEnglish.catalog,
    registerSessionMachineDetailsEnglish.catalog,
    registerSessionMachineEnglish.catalog,
    registerSessionPlacementEnglish.catalog,
    registerNewSessionSetupEnglish.catalog,
    registerOpenClawIdEnglish.catalog,
    registerOpenClawIdDialogsEnglish.catalog,
    registerAccessEnglish.catalog,
    registerPluginConsentEnglish.catalog,
    registerPluginManagementEnglish.catalog,
    registerPortalsEnglish.catalog,
    registerProfileEnglish.catalog,
    registerRolesEnglish.catalog,
    registerSettingsEnglish.catalog,
    registerSidebarAttentionEnglish.catalog,
    registerModelProviderAuthEnglish.catalog,
    registerSkillWorkshopEnglish.catalog,
    registerSkillsBrowserEnglish.catalog,
    registerSystemsEnglish.catalog,
    registerTerminalEnglish.catalog,
    registerUpdateActionsEnglish.catalog,
    registerUpdateHistoryEnglish.catalog,
    registerTranscriptsEnglish.catalog,
    registerProviderUsageEnglish.catalog,
    registerUsageEnglish.catalog,
    { publicReader: PUBLIC_SESSION_COPY },
    loadControlUiCoreHintCatalog(),
  );
}

export async function readControlUiSourceCatalog(): Promise<string> {
  const sources = await Promise.all(
    [
      ...sourceFiles.map((fileName) => path.join(localesDir, fileName)),
      path.resolve(localesDir, "../../../../src/shared/public-session-copy.ts"),
      path.resolve(localesDir, "../../../../extensions/active-memory/control-ui.presentation.json"),
      path.resolve(localesDir, "../../../../extensions/memory-wiki/control-ui.presentation.json"),
    ].map((filePath) => readFile(filePath, "utf8")),
  );
  return [...sources, JSON.stringify(loadControlUiCoreHintCatalog())].join("\n");
}

function loadControlUiCoreHintCatalog(): TranslationMap {
  const catalog: TranslationMap = {};
  for (const [hintPath, hint] of Object.entries(buildBaseHints()).toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    for (const field of ["label", "help"] as const) {
      const text = hint[field];
      if (text) {
        setControlUiCatalogValue(catalog, configHintTranslationKey(hintPath, field, text), text);
      }
    }
  }
  return catalog;
}
