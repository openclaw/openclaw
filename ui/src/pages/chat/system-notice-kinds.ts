import type { IconName } from "../../components/icon-data.ts";
import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";

registerChatMessageMetadataEnglish();

export type PendingInputStatus =
  | "queued"
  | "waitingForWorkerSetup"
  | "waitingForWorkspaceSync"
  | "cancelled";

type SystemNoticeKind = {
  labelKey?: string;
  icon?: IconName;
  summaryKey?: string;
  collapsedBody?: true;
  showTimestamp?: true;
  startsTurn?: false;
};

const systemNoticeKinds: Readonly<Record<string, SystemNoticeKind>> = {
  cron: {
    labelKey: "chat.messages.forwardedAutomation",
    collapsedBody: true,
  },
  cron_failure_repair: {
    labelKey: "chat.systemNotice.automationRecovery.label",
    summaryKey: "chat.systemNotice.automationRecovery.summary",
  },
  "restart-sentinel": {
    labelKey: "chat.systemNotice.gatewayRestarted.label",
  },
  claude_cli_task_notification: {
    labelKey: "chat.systemNotice.claudeCliTaskNotification.label",
    collapsedBody: true,
    startsTurn: false,
  },
};

const pluginSteeringNotice: SystemNoticeKind = {
  icon: "compass",
  collapsedBody: true,
  showTimestamp: true,
  startsTurn: false,
};

export function resolveSystemNoticeKind(
  sourceTool: string | undefined,
): SystemNoticeKind | undefined {
  if (sourceTool?.startsWith("plugin:") && sourceTool.length > "plugin:".length) {
    return pluginSteeringNotice;
  }
  return sourceTool === undefined ? undefined : systemNoticeKinds[sourceTool];
}

export function projectSystemNoticeSummary(params: {
  label: string;
  text: string;
  detailed: boolean;
  statusOnly?: boolean;
}) {
  let { label, text, detailed: collapsedBody } = params;
  if (params.statusOnly) {
    const summary = label + ": " + text;
    const short = summary.length <= 64 && !/[\r\n\u2028\u2029]/u.test(summary);
    label = short ? summary : t("common.system");
    text = short ? "" : text;
    collapsedBody = !short;
  }
  return { label, text, collapsedBody };
}
