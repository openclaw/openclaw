import type { Static } from "typebox";
import type * as AgentSchema from "./schema/agent.js";
import type { AgentsAvatarGenerateParams } from "./schema/agents-models-skills.js";
import type { BackupRecordOutcomeParams, BackupStatusParams } from "./schema/backup.js";
import type * as BoardSchema from "./schema/board.js";
import type { CanvasDocumentPreviewParams, CanvasDocumentViewParams } from "./schema/canvas.js";
import type { CatalogBrowseParams, CatalogSearchKeywordsParams } from "./schema/catalog.js";
import type { CommandsListParams } from "./schema/commands.js";
import type { CronHistoryParams } from "./schema/cron.js";
import type {
  EnvironmentsSessionCreateParams,
  EnvironmentsSessionStatusParams,
  EnvironmentsSessionDestroyParams,
  EnvironmentsSessionExecParams,
  EnvironmentsAdoptSuggestedProfileParams,
} from "./schema/environments.js";
import type * as HumanMentionsSchema from "./schema/human-mentions.js";
import type { LogsTailParams } from "./schema/logs-chat.js";
import type * as PluginNotificationsSchema from "./schema/plugin-notifications.js";
import type * as PortalSchema from "./schema/portals.js";
import type { PresenceActivityParams, PresenceQueryParams } from "./schema/presence.js";
import type * as GitHubSchema from "./schema/session-github-publication.js";
import type {
  SessionMemberSetAccessParams,
  SessionMemberToolGrantRevokeParams,
} from "./schema/sessions-sharing.js";
import type { StorageLocationsListParams, StorageLocationsProbeParams } from "./schema/storage.js";
import type * as TemplateDraftSchema from "./schema/template-drafts.js";
import type { TemplatesAddStatusParams } from "./schema/templates.js";
import type {
  ThemesListParams,
  ThemesGetParams,
  ThemesSetParams,
  ThemesImportParams,
} from "./schema/themes.js";
import type * as ToolUsageSchema from "./schema/tools-catalog.js";
import type { UiCommandParams, UiCommandReportParams } from "./schema/ui-command.js";
import type { UpdateRunsGetParams, UpdateRunsListParams } from "./schema/update-runs.js";
import type * as UsersSchema from "./schema/users.js";

export type GatewayCoreRequestParams = {
  "toolUsage.status": ToolUsageSchema.ToolUsageStatusParams;
  "toolUsage.import": ToolUsageSchema.ToolUsageImportParams;
  "toolUsage.reset": ToolUsageSchema.ToolUsageResetParams;
  "agents.avatar.generate": AgentsAvatarGenerateParams;
  "templates.add.status": TemplatesAddStatusParams;
  "templates.drafts.create": TemplateDraftSchema.TemplatesDraftsCreateParams;
  "templates.drafts.read": TemplateDraftSchema.TemplatesDraftsReadParams;
  "templates.drafts.save": TemplateDraftSchema.TemplatesDraftsSaveParams;
  "templates.drafts.review": TemplateDraftSchema.TemplatesDraftsReviewParams;
  "templates.drafts.signIn": TemplateDraftSchema.TemplatesDraftsSignInParams;
  "templates.drafts.publish": TemplateDraftSchema.TemplatesDraftsPublishParams;
  "catalog.browse": CatalogBrowseParams;
  "catalog.searchKeywords": CatalogSearchKeywordsParams;
  "backup.status": BackupStatusParams;
  "backup.recordOutcome": BackupRecordOutcomeParams;
  "storage.locations.list": StorageLocationsListParams;
  "storage.locations.probe": StorageLocationsProbeParams;
  "presence.activity": PresenceActivityParams;
  "cron.history": CronHistoryParams;
  "users.personalFile.get": UsersSchema.UsersPersonalFileGetParams;
  "users.personalFile.set": UsersSchema.UsersPersonalFileSetParams;
  "canvas.document.preview": CanvasDocumentPreviewParams;
  "canvas.document.view": CanvasDocumentViewParams;
  "board.action": BoardSchema.BoardActionParams;
  "board.data.read": BoardSchema.BoardDataReadParams;
  "board.event": BoardSchema.BoardEventParams;
  "board.get": BoardSchema.BoardGetParams;
  "board.prompt.authorize": BoardSchema.BoardPromptAuthorizeParams;
  "board.update": BoardSchema.BoardUpdateParams;
  "board.widget.appView": BoardSchema.BoardWidgetAppViewParams;
  "board.widget.grant": BoardSchema.BoardWidgetGrantParams;
  "board.widget.put": BoardSchema.BoardWidgetPutParams;
  "commands.list": CommandsListParams;
  "environments.session.create": EnvironmentsSessionCreateParams;
  "environments.session.status": EnvironmentsSessionStatusParams;
  "environments.session.destroy": EnvironmentsSessionDestroyParams;
  "environments.session.exec": EnvironmentsSessionExecParams;
  "environments.adoptSuggestedProfile": EnvironmentsAdoptSuggestedProfileParams;
  "conversations.list": AgentSchema.ConversationListParams;
  "conversations.send": AgentSchema.ConversationSendParams;
  "conversations.turn": AgentSchema.ConversationTurnParams;
  "conversations.turn.cancel": AgentSchema.ConversationTurnCancelParams;
  "logs.tail": LogsTailParams;
  "mentions.list": HumanMentionsSchema.MentionsListParams;
  "mentions.dismiss": HumanMentionsSchema.MentionsDismissParams;
  "pluginNotifications.list": PluginNotificationsSchema.PluginNotificationsListParams;
  "pluginNotifications.dismiss": PluginNotificationsSchema.PluginNotificationsDismissParams;
  "pluginNotifications.mute": PluginNotificationsSchema.PluginNotificationsMuteParams;
  "portal.close": PortalSchema.PortalCloseParams;
  "portal.list": PortalSchema.PortalListParams;
  "portal.open": PortalSchema.PortalOpenParams;
  "presence.query": PresenceQueryParams;
  "portal.session.close": Static<typeof PortalSchema.SessionPortalCloseParamsSchema>;
  "portal.session.list": Static<typeof PortalSchema.SessionPortalListParamsSchema>;
  "portal.session.open": Static<typeof PortalSchema.SessionPortalOpenParamsSchema>;
  "session.members.setAccess": SessionMemberSetAccessParams;
  "session.members.revokeToolGrant": SessionMemberToolGrantRevokeParams;
  "sessions.github.publish": GitHubSchema.SessionGitHubPublishParams;
  "sessions.github.action": GitHubSchema.SessionGitHubActionParams;
  "sessions.github.readiness": Static<typeof GitHubSchema.SessionGitHubReadinessParamsSchema>;
  "sessions.github.options": Static<typeof GitHubSchema.SessionGitHubOptionsParamsSchema>;
  "sessions.github.status": Static<typeof GitHubSchema.SessionGitHubStatusParamsSchema>;
  "sessions.github.confirm": GitHubSchema.SessionGitHubConfirmParams;
  "update.runs.get": UpdateRunsGetParams;
  "update.runs.list": UpdateRunsListParams;
  "users.authConnect.catalog": UsersSchema.UsersAuthConnectCatalogParams;
  "users.authConnect.start": UsersSchema.UsersAuthConnectStartParams;
  "users.authConnect.answer": UsersSchema.UsersAuthConnectAnswerParams;
  "users.authConnect.status": UsersSchema.UsersAuthConnectStatusParams;
  "users.authConnect.cancel": UsersSchema.UsersAuthConnectCancelParams;
  "users.listAuthLinks": UsersSchema.UsersListAuthLinksParams;
  "users.listModelAccounts": UsersSchema.UsersListModelAccountsParams;
  "users.selectModelAccount": UsersSchema.UsersSelectModelAccountParams;
  "users.linkAuthProfile": UsersSchema.UsersLinkAuthProfileParams;
  "users.linkChannelIdentity": UsersSchema.UsersLinkChannelIdentityParams;
  "users.create": UsersSchema.UsersCreateParams;
  "users.merge": UsersSchema.UsersMergeParams;
  "users.unlinkChannelIdentity": UsersSchema.UsersUnlinkChannelIdentityParams;
  "users.listChannelIdentities": UsersSchema.UsersListChannelIdentitiesParams;
  "users.unlinkAuthProfile": UsersSchema.UsersUnlinkAuthProfileParams;
  "users.channelIdentity": Static<typeof UsersSchema.UsersChannelIdentityParamsSchema>;
  "users.github.status": Static<typeof UsersSchema.UsersGitHubStatusParamsSchema>;
  "users.github.authorize.start": Static<typeof UsersSchema.UsersGitHubAuthorizeStartParamsSchema>;
  "users.github.authorize.poll": Static<typeof UsersSchema.UsersGitHubAuthorizePollParamsSchema>;
  "users.github.authorize.cancel": Static<
    typeof UsersSchema.UsersGitHubAuthorizeCancelParamsSchema
  >;
  "users.github.disconnect": Static<typeof UsersSchema.UsersGitHubDisconnectParamsSchema>;
  "users.github.publishingPreference": Static<
    typeof UsersSchema.UsersGitHubPublishingPreferenceParamsSchema
  >;
  "users.mentionable": HumanMentionsSchema.UsersMentionableParams;
  "ui.command": UiCommandParams;
  "ui.command.result": UiCommandReportParams;
  "themes.list": ThemesListParams;
  "themes.get": ThemesGetParams;
  "themes.set": ThemesSetParams;
  "themes.import": ThemesImportParams;
};
